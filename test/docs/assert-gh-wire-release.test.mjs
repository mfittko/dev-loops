// The gh-wire tag check: the CLI runs in a throwaway repository whose origin/* refs are set by hand.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, test } from "bun:test";

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "scripts", "release", "assert-gh-wire-release.mjs");
const tmp = mkdtempSync(path.join(tmpdir(), "gh-wire-release-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

// HEAD is one commit ahead of `base`; `onHead` names the origin branches that hold HEAD.
function makeRepo(version, onHead) {
  const dir = mkdtempSync(path.join(tmp, "repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, env: gitEnv, encoding: "utf8", timeout: 30_000 });
  git("init", "-q");
  mkdirSync(path.join(dir, "packages", "gh-wire"), { recursive: true });
  writeFileSync(path.join(dir, "packages", "gh-wire", "package.json"), JSON.stringify({ version }));
  git("commit", "-q", "--allow-empty", "-m", "base");
  for (const branch of ["main", "integration/v2"]) git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "release");
  for (const branch of onHead) git("update-ref", `refs/remotes/origin/${branch}`, "HEAD");
  return dir;
}

const run = (dir, ...args) => spawnSync("node", [SCRIPT, ...args], { cwd: dir, env: gitEnv, encoding: "utf8", timeout: 30_000 });

for (const [name, version, onHead] of [
  ["a stable tag on main passes", "1.0.0", ["main"]],
  ["a prerelease tag on main passes", "1.0.0-pre.1", ["main"]],
  ["a prerelease tag on integration/v2 passes", "1.0.0-pre.1", ["integration/v2"]],
]) {
  test(name, () => {
    const result = run(makeRepo(version, onHead), "--tag", `gh-wire-v${version}`);
    assert.equal(result.status, 0, result.stderr);
  });
}

for (const [name, version, onHead, tag, expected] of [
  ["a tag version that differs from the manifest is refused", "1.0.0", ["main"], "gh-wire-v1.0.1", /differs from the version 1\.0\.0/],
  ["a stable commit that is only on integration/v2 is refused", "1.0.0", ["integration/v2"], "gh-wire-v1.0.0", /stable .* not on main/],
  ["a prerelease commit on neither branch is refused", "1.0.0-pre.1", [], "gh-wire-v1.0.0-pre.1", /neither main nor integration\/v2/],
  ["a tag without the gh-wire-v prefix is refused", "1.0.0", ["main"], "v1.0.0", /not a gh-wire-v<version> tag/],
]) {
  test(`${name}, and the refusal names the recovery`, () => {
    const result = run(makeRepo(version, onHead), "--tag", tag);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.match(result.stderr, /Recovery: /);
  });
}

test("a git failure fails closed with its own message", () => {
  const dir = makeRepo("1.0.0", []);
  execFileSync("git", ["update-ref", "-d", "refs/remotes/origin/main"], { cwd: dir, env: gitEnv, timeout: 30_000 });
  const result = run(dir, "--tag", "gh-wire-v1.0.0");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot check .*origin\/main.*Recovery: /s);
});

test("a missing --tag, a missing value and an unknown argument are usage errors", () => {
  const dir = makeRepo("1.0.0", ["main"]);
  for (const args of [[], ["--tag"], ["--nope"]]) assert.equal(run(dir, ...args).status, 2, args.join(" "));
});
