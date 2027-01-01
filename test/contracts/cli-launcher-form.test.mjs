// Emitted CLI calls use the launcher form under Claude Code (ADR 0118), and
// Pi and Codex text stays byte-identical (cross-harness regression contract).
import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BARE_DEV_LOOPS_NS_SOURCE } from "../../packages/core/src/claude/asset-generation.mts";
import { cliError, renderCliText } from "../../packages/core/src/loop/cli-command.mts";
import { isCommentLine } from "../../scripts/lib/comment-line.mts";
import { isSourceModule, withFiles } from "../_helpers.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const REMEDY = "run `dev-loops pr restore-ready --repo o/r --pr 7` then `dev-loops gate upsert-verdict --gate x`; see `dev-loops queue` and dev-loops gate.";
const CLAUDE = { CLAUDECODE: "1" };

test("Claude harness renders the launcher form with --repo-root", () => {
  const out = renderCliText(REMEDY, { env: CLAUDE });
  assert.ok(out.includes("`dev-loops-run --repo-root <checkout> cli/index.mjs pr restore-ready --repo o/r --pr 7`"));
  assert.ok(out.includes("dev-loops-run --repo-root <checkout> cli/index.mjs gate upsert-verdict --gate x"));
  assert.ok(out.includes("see `dev-loops queue` and dev-loops gate."), "prose stays untouched");
  assert.equal(renderCliText("dev-loops pr x", { env: CLAUDE }), "dev-loops-run --repo-root <checkout> cli/index.mjs pr x");
});

test("the package-local node token is rewritten under Claude only", () => {
  const text = "run node <dev-loops-package-root>/cli/index.mjs pr create --head x";
  assert.equal(renderCliText(text, { env: CLAUDE }), "run dev-loops-run --repo-root <checkout> cli/index.mjs pr create --head x");
  assert.equal(renderCliText(text, { env: {} }), text);
});

test("Pi and Codex text stays byte-identical", () => {
  for (const env of [{}, { CODEX_THREAD_ID: "t-1" }, { CLAUDECODE: "0" }]) {
    assert.equal(renderCliText(REMEDY, { env }), REMEDY);
  }
});

test("cliError renders the message per harness", () => {
  const saved = process.env.CLAUDECODE;
  try {
    process.env.CLAUDECODE = "1";
    assert.match(cliError("run dev-loops pr restore-ready now").message, /dev-loops-run --repo-root <checkout> cli\/index\.mjs pr restore-ready/);
    delete process.env.CLAUDECODE;
    assert.equal(cliError("run dev-loops pr restore-ready now").message, "run dev-loops pr restore-ready now");
  } finally {
    if (saved === undefined) delete process.env.CLAUDECODE; else process.env.CLAUDECODE = saved;
  }
});

const listFiles = (dirs, keep, root = repoRoot) => {
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) walk(rel);
      else if (keep(e.name)) files.push(rel);
    }
  };
  for (const dir of dirs) if (fs.existsSync(path.join(root, dir))) walk(dir);
  return files;
};
const DOC_FILES = ["AGENTS.md", ...listFiles(["skills", "agents", ".claude"], (name) => name.endsWith(".md"))];
const hitsOf = (files, re, root = repoRoot) => files.filter((f) => re.test(fs.readFileSync(path.join(root, f), "utf8")));
const CD_RE = /\bcd\s+\S+\s+&&\s+dev-loops-run\b/;
const cdHits = (root) => hitsOf(listFiles(["scripts", "packages/core/src"], isSourceModule, root), CD_RE, root);

test("Claude-rendered text names no bare `dev-loops <ns>` call", () => {
  assert.doesNotMatch(renderCliText(REMEDY, { env: CLAUDE }), new RegExp(BARE_DEV_LOOPS_NS_SOURCE));
});

test("no agent-facing doc or emitter names a `cd <checkout> &&` prefix before dev-loops-run", () => {
  assert.deepEqual([...hitsOf(DOC_FILES, CD_RE), ...cdHits()], []);
});

test("the launcher scan reports a .mts file with a `cd <checkout> &&` prefix", () =>
  withFiles({ "scripts/a.mts": "// cd /x && dev-loops-run cli/index.mjs\n", "scripts/README.md": "cd /x && dev-loops-run a\n" }, (root) => {
    assert.deepEqual(cdHits(root), [path.join("scripts", "a.mts")]);
  }));

test("AGENTS.md names no launcher without --repo-root", () => {
  assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8"), /dev-loops-run cli\/index\.mjs/);
});

test("no AGENTS.md, skill, agent or Claude asset doc names the bare `dev-loops <ns>` form", () => {
  assert.deepEqual(hitsOf(DOC_FILES, new RegExp(BARE_DEV_LOOPS_NS_SOURCE)), []);
});

// A maintenance command (scripts/claude, scripts/docs, scripts/pages, scripts/release,
// scripts/generate-config-schema.mts) prints `node scripts/<path>` because contributors and CI
// run it in the source checkout, where `dev-loops-run` can be missing from PATH. Outside those
// files, an agent-facing text must print the launcher form instead. Either way, the named file
// MUST exist in the source tree.
const MAINTENANCE_DIRS = ["scripts/claude/", "scripts/docs/", "scripts/pages/", "scripts/release/"];
const MAINTENANCE_FILES = new Set(["scripts/generate-config-schema.mts"]);
const isMaintenanceFile = (file) => MAINTENANCE_FILES.has(file) || MAINTENANCE_DIRS.some((dir) => file.startsWith(dir));
const BARE_NODE_SCRIPTS_RE = /\bnode\s+(scripts\/(?:[a-z0-9-]+\/)*[A-Za-z0-9._-]+\.m[tj]s)\b/g;
function bareNodeScriptsHits(files, root = repoRoot) {
  const hits = [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
    lines.forEach((line, idx) => {
      if (isCommentLine(line, file)) return;
      for (const match of line.matchAll(BARE_NODE_SCRIPTS_RE)) hits.push({ file, line: idx + 1, named: match[1] });
    });
  }
  return hits;
}
function bareNodeScriptsViolation(files, root = repoRoot) {
  for (const hit of bareNodeScriptsHits(files, root)) {
    if (!isMaintenanceFile(hit.file)) return `${hit.file}:${hit.line}: \`node ${hit.named}\` is not a maintenance command — print the launcher form instead`;
    if (!fs.existsSync(path.join(root, hit.named))) return `${hit.file}:${hit.line}: \`node ${hit.named}\` names a file that does not exist in the source tree`;
  }
  return null;
}

test("every printed `node scripts/<path>` is a maintenance command naming a file that exists in the source tree", () => {
  const files = listFiles(["scripts", "packages/core/src"], isSourceModule);
  assert.equal(bareNodeScriptsViolation(files), null);
  assert.ok(bareNodeScriptsHits(files).length > 0, "the scan finds the maintenance commands' usage lines");
});

test("the scan refuses a new `node scripts/<path>` text outside the maintenance files, naming the file and the line", () =>
  withFiles({ "scripts/github/new-wrapper.mts": "const USAGE = \"Usage: node scripts/github/new-wrapper.mjs\";\n" }, (root) => {
    const violation = bareNodeScriptsViolation(["scripts/github/new-wrapper.mts"], root);
    assert.match(violation, /scripts\/github\/new-wrapper\.mts:1:/);
    assert.match(violation, /not a maintenance command/);
  }));

test("the scan reports a bare `node scripts/<path>` text after a glob string, not a block comment", () =>
  withFiles(
    {
      "scripts/github/new-wrapper.mts":
        'const G = "src/*";\nconst USAGE = "Usage: node scripts/github/new-wrapper.mjs";\n/** doc */\n',
    },
    (root) => {
      const violation = bareNodeScriptsViolation(["scripts/github/new-wrapper.mts"], root);
      assert.match(violation, /scripts\/github\/new-wrapper\.mts:2:/);
      assert.match(violation, /not a maintenance command/);
    }
  ));

test("the scan refuses a maintenance command's `node scripts/<path>` text when the named file is missing, naming the file and the line", () =>
  withFiles({ "scripts/release/new-tool.mts": "const USAGE = \"Usage: node scripts/release/missing-tool.mjs\";\n" }, (root) => {
    const violation = bareNodeScriptsViolation(["scripts/release/new-tool.mts"], root);
    assert.match(violation, /scripts\/release\/new-tool\.mts:1:/);
    assert.match(violation, /does not exist in the source tree/);
  }));

test("the scan refuses a top-level maintenance file's `node scripts/<path>` text when the named file is missing, naming the file and the line", () =>
  withFiles({ "scripts/generate-config-schema.mts": "const USAGE = \"Usage: node scripts/missing.mjs\";\n" }, (root) => {
    const violation = bareNodeScriptsViolation(["scripts/generate-config-schema.mts"], root);
    assert.match(violation, /scripts\/generate-config-schema\.mts:1:/);
    assert.match(violation, /does not exist in the source tree/);
  }));
