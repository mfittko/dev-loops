import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";

import { SUBCOMMAND_ROUTES } from "../../scripts/lib/command-routes.mjs";
import { listHelpScripts, run } from "../../scripts/docs/lint-command-usage.mjs";
import { commandName, initGitFixture, runGitFixture } from "../_helpers.mjs";

const GOOD = 'process.stdout.write("Usage: ok.mjs\\n");\n';
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Builds a git-backed fixture root; `files` maps a repo-relative path to its source. */
function fixture(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "lint-command-usage-"));
  roots.push(root);
  mkdirSync(path.join(root, "scripts/github"), { recursive: true });
  mkdirSync(path.join(root, "scripts/loop"), { recursive: true });
  for (const [rel, source] of Object.entries(files)) writeFileSync(path.join(root, rel), source);
  initGitFixture(root, { commit: null });
  runGitFixture(root, ["add", "-A"]);
  runGitFixture(root, ["commit", "-q", "--allow-empty", "-m", "fixture"]);
  return root;
}

function lint(root, options = {}) {
  let output = "";
  const code = run({ root, out: { write: (text) => { output += text; } }, libraries: [], timeoutMs: 3000, ...options });
  return { code, output };
}

test("runs every non-underscore, non-library script and skips the others", () => {
  const marker = (name) => `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(path.join(os.tmpdir(), name))}, "x");\n${GOOD}`;
  const names = ["run-a", "run-lib", "run-underscore"].map((n) => `${n}-${process.pid}`);
  const root = fixture({
    "scripts/github/a.mjs": marker(names[0]),
    "scripts/loop/lib.mjs": marker(names[1]),
    "scripts/loop/_helper.mjs": marker(names[2]),
  });
  const { code, output } = lint(root, { libraries: ["scripts/loop/lib.mjs"] });
  const ran = (n) => existsSync(path.join(os.tmpdir(), n));
  try {
    assert.equal(code, 0, output);
    assert.equal(ran(names[0]), true);
    assert.equal(ran(names[1]), false);
    assert.equal(ran(names[2]), false);
  } finally {
    for (const n of names) rmSync(path.join(os.tmpdir(), n), { force: true });
  }
});

const FAILING = [
  ["help-exit", "process.exitCode = 3;\n"],
  ["usage-line", 'process.stdout.write("hello\\n");\n'],
  ["gh-call", `import { spawnSync } from "node:child_process";\nspawnSync("gh", ["pr", "list"]);\n${GOOD}`],
  ["git-status", `import { writeFileSync } from "node:fs";\nwriteFileSync("tracked.txt", "x");\n${GOOD}`],
  ["timeout", "setTimeout(() => {}, 60_000);\n"],
];

for (const [check, source] of FAILING) {
  test(`exits 1 naming the script, the ${check} check and the recovery`, () => {
    const root = fixture({ [`scripts/github/${check}.mjs`]: source });
    const { code, output } = lint(root);
    assert.equal(code, 1);
    assert.match(output, new RegExp(`scripts/github/${check}\\.mjs: ${check}:`));
    assert.match(output, /Recovery: add an early `--help` branch that prints `USAGE` and exits 0, or add a library module to LIBRARY_MODULES/);
  });
}

test("exits 1 naming the gh-call check when --help calls gh with no arguments", () => {
  const root = fixture({ "scripts/github/gh-noargs.mjs": `import { spawnSync } from "node:child_process";\nspawnSync("gh", []);\n${GOOD}` });
  const { code, output } = lint(root);
  assert.equal(code, 1);
  assert.match(output, /scripts\/github\/gh-noargs\.mjs: gh-call:/);
});

test("exits 1 naming the git-status check when GIT_DIR points at an unrelated repository", () => {
  const root = fixture({ "scripts/github/git-status.mjs": FAILING.find(([check]) => check === "git-status")[1] });
  const other = fixture({});
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = path.join(other, ".git");
  process.env.GIT_WORK_TREE = other;
  try {
    const { code, output } = lint(root);
    assert.equal(code, 1);
    assert.match(output, /scripts\/github\/git-status\.mjs: git-status:/);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("exits 1 naming a stale library entry and its recovery", () => {
  const root = fixture({ "scripts/github/a.mjs": GOOD });
  const { code, output } = lint(root, { libraries: ["scripts/loop/gone.mjs"] });
  assert.equal(code, 1);
  assert.match(output, /scripts\/loop\/gone\.mjs: stale library entry/);
  assert.match(output, /Recovery: remove the entry from LIBRARY_MODULES/);
});

test("exits 1 on a parser flag that --help does not name, and passes when it does", () => {
  const source = (usage) => `import { parseArgs } from "node:util";\nparseArgs({ options: { help: { type: "boolean" }, pr: { type: "string" }, project: { type: "string" } }, strict: false });\nprocess.stdout.write(${JSON.stringify(`${usage}\n`)});\n`;
  const bad = lint(fixture({ "scripts/github/a.mjs": source("Usage: a.mjs --project <p>") }));
  assert.equal(bad.code, 1, bad.output);
  assert.match(bad.output, /scripts\/github\/a\.mjs: undocumented-flag: the parser declares --pr and --help does not name it\. Recovery: name the flag in the usage text, or remove it from the parser\./);
  assert.doesNotMatch(bad.output, /declares --project/);
  const good = lint(fixture({ "scripts/github/a.mjs": source("Usage: a.mjs --project <p> --pr <n>") }));
  assert.equal(good.code, 0, good.output);
});

test("reports no undocumented flag for a script that calls parseArgs and then fails", () => {
  const source = 'import { parseArgs } from "node:util";\nparseArgs({ options: { pr: { type: "string" } }, strict: false });\nprocess.exitCode = 3;\n';
  const { output } = lint(fixture({ "scripts/github/a.mjs": source }));
  assert.match(output, /scripts\/github\/a\.mjs: help-exit:/);
  assert.doesNotMatch(output, /undocumented-flag/);
});

test("the sweep runs every routed script", () => {
  const swept = new Set(listHelpScripts({ root: fileURLToPath(new URL("../../", import.meta.url)) }).map(commandName));
  const routed = Object.values(SUBCOMMAND_ROUTES).flatMap((subs) => Object.values(subs));
  assert.ok(routed.length > 0);
  assert.deepEqual(routed.filter((script) => !swept.has(script)), []);
});

test("passes on a root whose scripts all answer --help", () => {
  const { code, output } = lint(fixture({ "scripts/github/a.mjs": GOOD, "scripts/loop/b.mjs": GOOD }));
  assert.equal(code, 0);
  assert.match(output, /passed: 2 scripts/);
});
