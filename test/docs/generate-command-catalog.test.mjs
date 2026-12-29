import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";

import { CATALOG_PATH, run } from "../../scripts/docs/generate-command-catalog.mts";
import { JQ_OUTPUT_USAGE } from "../../scripts/lib/jq-output.mts";
import { initGitFixture, runGitFixture } from "../_helpers.mjs";

const usage = (line) => `process.stdout.write(${JSON.stringify(`${line}\n`)});\n`;
const roots = [];
const CATALOG_FILE = fileURLToPath(new URL(`../../${CATALOG_PATH}`, import.meta.url));

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Builds a git-backed fixture root; `files` maps a repo-relative path to its source. */
function fixture(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), "generate-command-catalog-"));
  roots.push(root);
  for (const dir of ["scripts/github", "scripts/loop", "skills/docs"]) mkdirSync(path.join(root, dir), { recursive: true });
  for (const [rel, source] of Object.entries(files)) writeFileSync(path.join(root, rel), source);
  initGitFixture(root, { commit: null });
  runGitFixture(root, ["add", "-A"]);
  runGitFixture(root, ["commit", "-q", "--allow-empty", "-m", "fixture"]);
  return root;
}

const OPTIONS = {
  libraries: [],
  timeoutMs: 3000,
  routes: { gate: { go: "scripts/loop/b.mjs" } },
  descriptions: { gate: { go: "Do the thing" } },
};

function generate(root, options = {}) {
  let output = "";
  const code = run({ root, out: { write: (text) => { output += text; } }, ...OPTIONS, ...options });
  return { code, output };
}

const FILES = {
  "scripts/loop/b.mjs": usage("Usage: b.mjs --x <n>"),
  "scripts/github/a.mjs": `${usage("Usage: a.mjs")}process.stdout.write("\\nmore help text\\n");\n`,
};

test("writes one list item per script sorted by path, with the routed name and the verbatim Usage line", () => {
  const root = fixture(FILES);
  assert.equal(generate(root).code, 0);
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  const a = text.indexOf("- `scripts/github/a.mjs`");
  const b = text.indexOf("- `scripts/loop/b.mjs`");
  assert.ok(a > 0 && b > a);
  assert.match(text.slice(a, b), /^- `scripts\/github\/a\.mjs`: ` Usage: a\.mjs `\n/);
  assert.doesNotMatch(text.slice(a, b), /\(`|more help text/);
  assert.match(text.slice(b), /^- `scripts\/loop\/b\.mjs` \(`gate go`: Do the thing\): ` Usage: b\.mjs --x <n> `\n/);
});

test("wraps a synopsis with a backtick in a longer fence, so placeholders stay visible", () => {
  const root = fixture({ ...FILES, "scripts/github/d.mjs": usage("Usage: d.mjs `<n>`") });
  generate(root);
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /^- `scripts\/github\/d\.mjs`: `` Usage: d\.mjs `<n>` ``$/m);
});

test("states the Usage normalizations and the launcher in the header", () => {
  const root = fixture(FILES);
  generate(root);
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /prefix of a `<ns> <sub>` form is dropped.*joined with ` \| `.*node <dev-loops-package-root>\/cli\/index\.mjs <ns> <sub>/);
});

test("refuses an unknown argument with exit 2, leaving the catalog unchanged", () => {
  const script = fileURLToPath(new URL("../../scripts/docs/generate-command-catalog.mts", import.meta.url));
  const before = readFileSync(CATALOG_FILE);
  const result = spawnSync(process.execPath, [script, "--bogus"], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown argument: --bogus/);
  assert.deepEqual(readFileSync(CATALOG_FILE), before);
});

test("joins the indented synopsis lines under a bare Usage: and drops the description", () => {
  const root = fixture({ ...FILES, "scripts/github/c.mjs": 'process.stdout.write("Usage:\\n  x.mjs --a\\n  x.mjs --b\\nDescription\\n");\n' });
  assert.equal(generate(root).code, 0);
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /^- `scripts\/github\/c\.mjs`: ` Usage: x\.mjs --a \| x\.mjs --b `$/m);
  assert.doesNotMatch(text, /Description/);
});

test("a routed script without a description renders its name with no trailing colon", () => {
  const root = fixture(FILES);
  generate(root, { routes: { x: { y: "scripts/loop/b.mjs" } }, descriptions: {} });
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /\(`x y`\): ` Usage: b\.mjs/);
});

test("a script routed under queue and then project keeps the queue name", () => {
  const root = fixture(FILES);
  generate(root, { routes: { queue: { add: "scripts/loop/b.mjs" }, project: { add: "scripts/loop/b.mjs" } }, descriptions: {} });
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /^- `scripts\/loop\/b\.mjs` \(`queue add`\): /m);
});

test("a routed description escapes an angle-bracket placeholder", () => {
  const root = fixture(FILES);
  generate(root, { descriptions: { gate: { go: "requires --after <file>" } } });
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /requires --after &lt;file>\)/);
});

test("a routed script that exists as .mts only keeps its .mjs entry", () => {
  const entries = (files) => {
    const root = fixture(files);
    assert.equal(generate(root).code, 0);
    return readFileSync(path.join(root, CATALOG_PATH), "utf8");
  };
  const { "scripts/loop/b.mjs": source, ...rest } = FILES;
  assert.equal(entries({ ...rest, "scripts/loop/b.mts": source }), entries(FILES));
});

test("lists the library modules", () => {
  const root = fixture({ ...FILES, "scripts/loop/lib.mjs": "export const x = 1;\n" });
  generate(root, { libraries: ["scripts/loop/lib.mjs"] });
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.match(text, /## Library modules \(no CLI\)\n\n- `scripts\/loop\/lib\.mjs`\n/);
});

test("two runs produce byte-identical output", () => {
  const root = fixture(FILES);
  generate(root);
  const first = readFileSync(path.join(root, CATALOG_PATH));
  generate(root);
  assert.deepEqual(readFileSync(path.join(root, CATALOG_PATH)), first);
});

test("states the --jq subset once, equal to JQ_OUTPUT_USAGE", () => {
  const root = fixture(FILES);
  generate(root);
  const text = readFileSync(path.join(root, CATALOG_PATH), "utf8");
  assert.ok(text.includes(`\`\`\`text\n${JQ_OUTPUT_USAGE}\n\`\`\``));
  assert.equal(text.split("Output filtering:").length, 2);
});

test("exits 1 naming a script whose --help fails the lint and writes no catalog", () => {
  const root = fixture({ ...FILES, "scripts/github/bad.mjs": 'process.stdout.write("hello\\n");\n' });
  const { code, output } = generate(root);
  assert.equal(code, 1);
  assert.match(output, /scripts\/github\/bad\.mjs: usage-line:/);
  assert.throws(() => readFileSync(path.join(root, CATALOG_PATH)));
});

test("--check passes on a current catalog", () => {
  const root = fixture(FILES);
  generate(root);
  assert.equal(generate(root, { check: true }).code, 0);
});

test("--check exits 1 naming the script whose Usage line changed without a regeneration", () => {
  const root = fixture(FILES);
  generate(root);
  writeFileSync(path.join(root, "scripts/github/a.mjs"), usage("Usage: a.mjs --new"));
  const { code, output } = generate(root, { check: true });
  assert.equal(code, 1);
  assert.match(output, /scripts\/github\/a\.mjs: entry changed/);
  assert.doesNotMatch(output, /scripts\/loop\/b\.mjs/);
  assert.match(output, /Recovery: run `node scripts\/docs\/generate-command-catalog\.mts`.*generate-claude-assets\.mts/);
});

test("--check exits 1 when the catalog file is missing", () => {
  const root = fixture(FILES);
  const { code, output } = generate(root, { check: true });
  assert.equal(code, 1);
  assert.match(output, /scripts\/github\/a\.mjs: entry changed/);
});

test("--check exits 1 when only the header or output filtering section drifted", () => {
  const root = fixture(FILES);
  generate(root);
  const file = path.join(root, CATALOG_PATH);
  writeFileSync(file, readFileSync(file, "utf8").replace("## Output filtering", "## Output filter"));
  const { code, output } = generate(root, { check: true });
  assert.equal(code, 1);
  assert.match(output, /header or output filtering section changed/);
});
