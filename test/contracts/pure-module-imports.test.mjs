// The verdict text modules have no effects: they import no file, process or GitHub module.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

const REPO = path.resolve(import.meta.dirname, "../..");

/** The pure modules and every import each one may hold; a relative import must be in this list itself. */
const PURE = {
  "scripts/github/_verdict-body.mts": [
    "@dev-loops/core/github/comment-id-guard",
    "@dev-loops/core/github/copilot-helpers",
    "@dev-loops/core/github/operator-owned-lines",
    "@dev-loops/core/loop/gate-fanin",
    "../lib/head-sha.mjs",
    "./_gate-finding-text.mjs",
  ],
  "scripts/github/_gate-finding-text.mjs": [
    "node:crypto",
    "@dev-loops/core/github/comment-id-guard",
    "@dev-loops/core/github/operator-owned-lines",
    "@dev-loops/core/loop/gate-fanin",
  ],
  "scripts/lib/head-sha.mjs": [],
};

test("the verdict text modules import no file, process or GitHub module", () => {
  for (const [file, allowed] of Object.entries(PURE)) {
    const source = readFileSync(path.join(REPO, file), "utf8").replace(/^\s*\/\/.*$/gmu, "");
    const found = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)["']([^"']+)["']/gmu)].map(([, specifier]) => specifier);
    assert.deepEqual(found.filter((specifier) => !allowed.includes(specifier)), [], file);
    for (const specifier of allowed.filter((entry) => entry.startsWith("."))) {
      assert.ok(Object.hasOwn(PURE, path.posix.join(path.posix.dirname(file), specifier)), `${file}: ${specifier} is not a listed pure module`);
    }
  }
});
