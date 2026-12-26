// A checkout loads @dev-loops/gh-wire from its TypeScript source: no build, no dist folder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { WRITE_RESULTS } from "@dev-loops/gh-wire";
import { parseBunLock } from "../scripts/release/assert-core-dependency-version.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE = path.join(ROOT, "packages", "gh-wire", "src", "index.ts");
const RESULTS = ["confirmed", "already satisfied", "rejected", "partial", "unknown"];

test("Bun imports the gh-wire source", () => {
  assert.equal(Bun.resolveSync("@dev-loops/gh-wire", ROOT), SOURCE);
  assert.deepEqual(WRITE_RESULTS, RESULTS);
});

test("Node imports the gh-wire source", () => {
  const script = 'import { WRITE_RESULTS } from "@dev-loops/gh-wire"; console.log(JSON.stringify([import.meta.resolve("@dev-loops/gh-wire"), WRITE_RESULTS]));';
  const stdout = execFileSync("node", ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", timeout: 30_000 });
  const [resolved, results] = JSON.parse(stdout);
  assert.ok(resolved.endsWith("/packages/gh-wire/src/index.ts"), resolved);
  assert.deepEqual(results, RESULTS);
});

test("the root manifest and bun.lock name @dev-loops/gh-wire", async () => {
  const pkg = JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8"));
  const lock = parseBunLock(await readFile(path.join(ROOT, "bun.lock"), "utf8"));
  assert.equal(pkg.devDependencies["@dev-loops/gh-wire"], "^0.1.0-pre.1");
  assert.equal(lock.workspaces[""].devDependencies["@dev-loops/gh-wire"], "^0.1.0-pre.1");
  assert.equal(lock.packages["@dev-loops/gh-wire"][0], "@dev-loops/gh-wire@workspace:packages/gh-wire");
});
