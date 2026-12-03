// Issue 3098: no agent definition or skill instructs a command that OPS-NO-INLINE-INTERPRETER
// or OPS-EDITOR-TOOL-WRITES refuses, so a worker that copies the role text is not denied.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { flatDir, walkByExt } from "./_walk-helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// A backticked span that starts an inline interpreter or in-place edit with a quoted script.
const REFUSED_SPAN_RE = /`(?:node (?:-e|--eval)|bun -e|python3 -c|sed -i|perl -pi -e) ['"]/u;

test("the refused-pattern scan matches the old package-root probe and skips a prohibition sentence", () => {
  assert.match("Probe: `node -e 'const fs=require(\"node:fs\")'` prints the root.", REFUSED_SPAN_RE);
  for (const form of ["node -e", "node --eval", "bun -e", "python3 -c", "sed -i", "perl -pi -e"]) {
    for (const quote of ["'", "\""]) assert.match(`Run \`${form} ${quote}script${quote}\` now.`, REFUSED_SPAN_RE, `${form} with ${quote}`);
  }
  assert.doesNotMatch("Never run `node -e`, `python3 -c` or `sed -i`.", REFUSED_SPAN_RE);
});

test("no agent definition or SKILL.md holds a backticked inline-interpreter or in-place-edit command with a quoted script", () => {
  const files = [
    ...flatDir(path.join(REPO_ROOT, "agents"), ".agent.md", []),
    ...walkByExt(path.join(REPO_ROOT, "skills"), ["SKILL.md"], []),
  ];
  assert.ok(files.length > 0);
  const hits = [];
  for (const file of files) {
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (REFUSED_SPAN_RE.test(line)) hits.push(`${path.relative(REPO_ROOT, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});
