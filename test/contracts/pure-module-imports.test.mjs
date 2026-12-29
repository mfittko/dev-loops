// The finding and verdict text modules have no effects: they import no file, process or GitHub module.
// The @dev-loops/core entries are trusted; this test does not follow their imports.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import ts from "typescript";

const REPO = path.resolve(import.meta.dirname, "../..");

/** The pure modules and every import each one may hold; a relative import must be in this list itself. */
const PURE = {
  "scripts/github/_verdict-body.mts": [
    "@dev-loops/core/github/comment-id-guard",
    "@dev-loops/core/github/copilot-helpers",
    "@dev-loops/core/github/operator-owned-lines",
    "@dev-loops/core/loop/gate-fanin",
    "../lib/head-sha.mts",
    "./_gate-finding-text.mts",
  ],
  "scripts/github/_gate-finding-text.mts": [
    "node:crypto",
    "@dev-loops/core/github/comment-id-guard",
    "@dev-loops/core/github/operator-owned-lines",
    "@dev-loops/core/loop/gate-fanin",
  ],
  "scripts/github/_finding-rendering.mts": [
    "@dev-loops/core/github/copilot-helpers",
    "@dev-loops/core/github/operator-owned-lines",
    "@dev-loops/core/loop/gate-fanin",
    "./_gate-finding-text.mts",
  ],
  "scripts/lib/head-sha.mts": [],
  "packages/core/src/loop/finding.mts": [],
};

test("the finding and verdict text modules import no file, process or GitHub module", () => {
  for (const [file, allowed] of Object.entries(PURE)) {
    const found = ts.preProcessFile(readFileSync(path.join(REPO, file), "utf8")).importedFiles.map((entry) => entry.fileName);
    assert.deepEqual([...new Set(found)].sort(), [...allowed].sort(), file);
    for (const specifier of allowed.filter((entry) => entry.startsWith("."))) {
      assert.ok(Object.hasOwn(PURE, path.posix.join(path.posix.dirname(file), specifier)), `${file}: ${specifier} is not a listed pure module`);
    }
  }
});
