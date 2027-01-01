// The results of the startup, tracker and grill commands for a readable, an unreadable and a refused read.
// The answers come from a `gh` stub that routes by its arguments, so the table is transport neutral.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { SECONDARY_RATE_LIMIT_BACKOFF_MS } from "@dev-loops/gh-wire";
import { GH_READ_TIMEOUT_MS, inspectNewerMergeSinceCheckpoint } from "../../scripts/loop/_retrospective-checkpoint.mts";
import { buildAutoResolvedInput } from "../../scripts/loop/resolve-dev-loop-startup.mts";
import { resolvePrConflicts } from "../../scripts/loop/resolve-pr-conflicts.mts";
import { githubPreloadEnv } from "../_github-fake-preload.mjs";
import { runIdFreeEnv, runNode, withTempDir } from "../_helpers.mjs";

const script = (file) => path.resolve("scripts", file);
const ok = (value) => ({ stdout: JSON.stringify(value) });
const garbage = { stdout: "not json" };
const refused = { code: 1, stderr: "HTTP 403: Resource not accessible by integration\n" };

// `routes` is a list of [substring of the joined arguments, answer]; an unrouted call exits 99.
async function run(dir, routes, file, args, extraEnv = {}, execPath) {
  const gh = path.join(dir, "gh");
  await writeFile(gh, `#!/usr/bin/env node
const fs = require("node:fs");
const joined = process.argv.slice(2).join(" ");
const hit = ${JSON.stringify(routes)}.find(([needle]) => joined.includes(needle));
if (!hit) { process.stderr.write("unrouted: " + joined + "\\n"); process.exit(99); }
const answer = hit[1];
process.stdout.write(answer.stdout ?? "");
process.stderr.write(answer.stderr ?? "");
process.exitCode = answer.code ?? 0;
`);
  await chmod(gh, 0o755);
  const env = { ...githubPreloadEnv(gh, runIdFreeEnv()), PATH: `${dir}${path.delimiter}${process.env.PATH}`, DEV_LOOPS_GH_STUB: "1", GH_TOKEN: "stub-token", ...extraEnv };
  return runNode(script(file), args, { env, cwd: dir, execPath });
}

const secondaryLimit = { code: 1, stderr: "HTTP 403: You have exceeded a secondary rate limit\n" };

const repoAt = (dir) => execFileSync("git", ["init", "-q", dir], { timeout: 30_000 });

const TRACKER = ["loop/detect-tracker-first-loop-state.mts", ["--repo", "o/r", "--issue", "7"]];
const issueOpen = ["issue view 7", ok({ state: "OPEN" })];
const trackerCases = [
  ["readable", [issueOpen, ["pr list", ok({ number: 9, state: "OPEN", headRefName: "x" })]], 0, /"prLinked":true/],
  ["unreadable search", [issueOpen, ["pr list", garbage]], 0, /"prLinked":false/],
  ["refused search", [issueOpen, ["pr list", refused]], 0, /"prLinked":false/],
  ["refused issue read", [["issue view 7", refused]], 1, /gh command failed: .*Resource not accessible/s],
];
for (const [name, routes, code, output] of trackerCases) {
  test(`detect-tracker-first-loop-state: ${name}`, async () => {
    await withTempDir(async (dir) => {
      const result = await run(dir, routes, ...TRACKER);
      assert.equal(result.code, code, result.stderr);
      assert.match(result.stdout + result.stderr, output);
    });
  });
}

const facts = { body: "text", lastEditedAt: null, comments: { pageInfo: { hasPreviousPage: false }, nodes: [] } };
const grillCases = [
  ["readable", ok(facts), 0, /"state":/],
  ["unreadable", garbage, 1, /JSON|spec-change read/i],
  ["refused", refused, 1, /Resource not accessible/],
];
for (const [name, answer, code, output] of grillCases) {
  test(`detect-refinement-grill-state --repo: ${name} spec-change read`, async () => {
    await withTempDir(async (dir) => {
      await writeFile(path.join(dir, "body.md"), "text\n");
      const result = await run(dir, [["issueOrPullRequest", answer]], "loop/detect-refinement-grill-state.mts", ["--body-file", "body.md", "--repo", "o/r", "--number", "7"]);
      assert.equal(result.code, code, result.stderr);
      assert.match(result.stdout + result.stderr, output);
    });
  });
}

const assignees = (...logins) => ok({ assignees: logins.map((login) => ({ login })) });
const ownershipCases = [
  ["assigned to another human", [["issue view 7", assignees("other")], ["api user", ok({ login: "me" })]], /QUEUE-NEXT-UP-OWNERSHIP: issue #7 is assigned to other/],
  ["refused assignee read", [["issue view 7", refused]], /Resource not accessible/],
  ["unreadable assignee list", [["issue view 7", ok({})]], /no field assignees.*cannot verify ownership/s],
  ["refused viewer read", [["issue view 7", assignees("other")], ["api user", refused]], /viewer login.*fail closed/s],
];
for (const [name, routes, output] of ownershipCases) {
  test(`edit-issue --body-file ownership: ${name} writes nothing`, async () => {
    await withTempDir(async (dir) => {
      await writeFile(path.join(dir, "body.md"), "body\n");
      const result = await run(dir, routes, "github/edit-issue.mts", ["--repo", "o/r", "--issue", "7", "--body-file", "body.md"]);
      assert.equal(result.code, 1, result.stdout);
      assert.match(result.stderr, output);
      assert.doesNotMatch(result.stderr, /unrouted/);
    });
  });
}

const timeline = (nodes) => ok({ data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
const linkedCases = [
  ["readable", timeline([]), 0, /"hasOpenLinkedPr":false/],
  ["unreadable", garbage, 1, /JSON/i],
  ["refused", refused, 1, /Resource not accessible/],
  ["missing list", timeline(null), 1, /Invalid linked-PR GraphQL payload/],
];
for (const [name, answer, code, output] of linkedCases) {
  test(`detect-linked-issue-pr: ${name}`, async () => {
    await withTempDir(async (dir) => {
      const result = await run(dir, [["timelineItems", answer]], "github/detect-linked-issue-pr.mts", ["--repo", "o/r", "--issue", "7"]);
      assert.equal(result.code, code, result.stderr);
      assert.match(result.stdout + result.stderr, output);
    });
  });
}

const association = (nodes) => ok({ data: { repository: { object: { associatedPullRequests: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
const mergedNode = (oid) => ({ number: 4, state: "MERGED", mergedAt: "2026-01-02T00:00:00Z", baseRefName: "main", mergeCommit: { oid } });
// A rate-limited read waits and repeats, so its deadline must be longer than the wait.
test("newer merge since checkpoint: the read deadline is longer than the rate-limit wait", () => {
  assert.ok(GH_READ_TIMEOUT_MS > SECONDARY_RATE_LIMIT_BACKOFF_MS);
});

for (const [name, answer, expected] of [
  ["readable", null, (oid) => ({ stale: true, pending: { pr: 4, mergeCommit: oid }, reason: null })],
  ["unreadable", garbage, () => ({ stale: true, pending: null, reason: "ancestry_or_association_unverifiable" })],
  ["refused", refused, () => ({ stale: true, pending: null, reason: "ancestry_or_association_unverifiable" })],
]) {
  test(`newer merge since checkpoint: ${name} association read`, async () => {
    await withTempDir(async (dir) => {
      repoAt(dir);
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", timeout: 30_000 }).trim();
      git("commit", "-q", "--allow-empty", "-m", "one");
      const first = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "two");
      const second = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", second);
      const driver = path.join(dir, "driver.mjs");
      await writeFile(driver, `import { inspectNewerMergeSinceCheckpoint } from ${JSON.stringify(script("loop/_retrospective-checkpoint.mts"))};
process.stdout.write(JSON.stringify(await inspectNewerMergeSinceCheckpoint({ mergeCommit: ${JSON.stringify(first)}, baseBranch: "main", cwd: process.cwd(), repo: "o/r", fetch: false })));
`);
      const result = await run(dir, [["associatedPullRequests", answer ?? association([mergedNode(second)])]], driver, []);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), expected(second));
    });
  });
}

// A malformed GH_HOST or an unusable token ends the read: no default stands in for it.
const badHost = { ...process.env, GH_HOST: "bad host" };
const configCases = [
  ["startup --pr read", (dir) => buildAutoResolvedInput({ pr: 7, cwd: dir, env: badHost }), /GH_HOST is not a host name/],
  ["startup phase-docs spike read", (dir) => buildAutoResolvedInput({ issue: 7, cwd: dir, env: badHost, targetPreference: "prefer_local", inputSource: "phase-docs" }), /GH_HOST is not a host name/],
  ["newer merge association read", (dir, first) => inspectNewerMergeSinceCheckpoint({ mergeCommit: first, baseBranch: "main", cwd: dir, repo: "o/r", fetch: false, env: badHost }), /GH_HOST is not a host name/],
  ["conflict base read", (dir) => resolvePrConflicts({ repoRoot: dir, verify: false }, { env: { ...process.env, GH_HOST: "", GH_TOKEN: "a b" } }), /token from GH_TOKEN/],
  ["conflict base read with a malformed host", (dir) => resolvePrConflicts({ repoRoot: dir, verify: false }, { env: badHost }), /GH_HOST is not a host name/],
];
for (const [name, read, refusal] of configCases) {
  test(`configuration refusal ends the ${name}`, async () => {
    await withTempDir(async (dir) => {
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();
      execFileSync("git", ["init", "-q", "-b", "feature", dir], { timeout: 30_000 });
      git("commit", "-q", "--allow-empty", "-m", "one");
      const first = git("rev-parse", "HEAD");
      git("commit", "-q", "--allow-empty", "-m", "two");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("remote", "add", "origin", "https://github.com/o/r.git");
      await assert.rejects(async () => read(dir, first), refusal);
    });
  });
}

// The base read of resolve-pr-conflicts. `GIT_ALLOW_PROTOCOL` stops the fetch, whose error names the chosen
// base. A route for `pr view` and one for `pr list` answer the same case.
const baseRead = (answer, rows) => [["pr view", answer], ["pr list", rows ?? answer]];
const openPr = { baseRefName: "develop", isCrossRepository: false };
const baseCases = [
  ["one open pull request", baseRead(ok(openPr), ok([openPr])), "develop"],
  ["none", baseRead({ code: 1, stderr: "no pull requests found for branch \"feature\"\n" }, ok([])), "main"],
  ["unreadable", baseRead(garbage), "main"],
  ["refused", baseRead(refused), "main"],
  ["used-up limit", baseRead({ code: 1, stderr: "HTTP 403: API rate limit exceeded\n" }), "main"],
  // New rules: without exactly one pull request of this repository the default stays.
  ["two open pull requests", baseRead(ok(openPr), ok([openPr, openPr])), "main"],
  ["a fork with the same branch name", baseRead(refused, ok([{ ...openPr, isCrossRepository: true }])), "main"],
  ["an SSH host alias as origin", baseRead(ok(openPr), ok([openPr])), "develop", "git@github.com-work:o/r.git"],
  ["a detached HEAD", baseRead(refused, ok([openPr])), "main", undefined, true],
  ["a second secondary limit", baseRead(secondaryLimit), null],
  // Runs under `node`: Bun reads the proxy variables itself. Outside test mode, because the client skips its
  // proxy check for the fake GitHub. The refusal comes before any request.
  ["a proxy that Node does not use", baseRead(ok(openPr), ok([openPr])), null, undefined, false,
    { env: { NODE_ENV: "", HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "", NO_PROXY: "", no_proxy: "" }, execPath: "node", error: /NODE_USE_ENV_PROXY=1/ }],
];
for (const [name, routes, base, origin = "https://github.com/o/r.git", detached = false, node = {}] of baseCases) {
  test(`resolve-pr-conflicts base read: ${name}`, { timeout: 90_000 }, async () => {
    await withTempDir(async (dir) => {
      const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "pipe", timeout: 30_000 });
      execFileSync("git", ["init", "-q", "-b", "feature", dir], { timeout: 30_000 });
      git("commit", "-q", "--allow-empty", "-m", "one");
      git("remote", "add", "origin", origin);
      if (detached) git("checkout", "-q", "--detach");
      const result = await run(dir, routes, "loop/resolve-pr-conflicts.mts", ["--no-verify", "--json"], { GIT_ALLOW_PROTOCOL: "file", GH_HOST: "", ...node.env }, node.execPath);
      assert.equal(result.code, 1, result.stdout);
      const { error } = JSON.parse(result.stderr);
      if (base === null) assert.match(error, node.error ?? /secondary rate limit/);
      else assert.match(error, new RegExp(`git fetch origin ${base} failed`));
    });
  });
}
