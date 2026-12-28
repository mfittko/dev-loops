import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

const root = path.resolve(import.meta.dir, "../..");
// The folders whose source is `.mts`.
const MOVED = ["packages/core/src", "packages/core/bin", "lib", "scripts", ":(exclude)scripts/github", ":(exclude)scripts/loop"];

test("a moved folder has no .mjs production file except the listed exceptions", () => {
  // Git hooks set these, and they override cwd.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...MOVED], { cwd: root, env, encoding: "utf8", timeout: 30_000 }).split("\0");
  const javascript = tracked.filter((file) => file.endsWith(".mjs") && !file.endsWith(".test.mjs") && !/(?:^|\/)(?:test|vendor)\//u.test(file));
  const exceptions = JSON.parse(readFileSync(path.join(root, "scripts/rename-to-ts-exceptions.json"), "utf8"))
    .filter((file) => !/^scripts\/(?:github|loop)\//u.test(file));
  assert.deepEqual(javascript.sort(), exceptions.sort(), "rename each new .mjs file with: node scripts/rename-to-ts.mjs <folder>");
});
