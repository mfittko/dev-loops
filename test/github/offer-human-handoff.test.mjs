import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { gitEnvNoDirOverrides } from "../../packages/core/src/loop/git-env.mts";

import {
  parseOfferCliArgs,
  applyHandoff,
  runCli,
} from "../../scripts/github/offer-human-handoff.mts";
import { exitCodeOf, useGhBridge } from "../_helpers.mjs";

const main = exitCodeOf(runCli);

test("parseOfferCliArgs: parses repeated --assign / --request-review", () => {
  const out = parseOfferCliArgs([
    "--repo", "o/n", "--pr", "5",
    "--assign", "alice", "--assign", "@bob",
    "--request-review", "carol",
  ]);
  assert.equal(out.repo, "o/n");
  assert.equal(out.pr, 5);
  assert.deepEqual(out.assign, ["alice", "bob"]);
  assert.deepEqual(out.requestReview, ["carol"]);
});

test("parseOfferCliArgs: requires repo + pr", () => {
  assert.throws(() => parseOfferCliArgs(["--repo", "o/n"]), /requires both/);
});

test("parseOfferCliArgs: `--assign @` is rejected (never an empty add-assignee)", () => {
  assert.throws(
    () => parseOfferCliArgs(["--repo", "o/n", "--pr", "5", "--assign", "@"]),
    /--assign requires a non-empty login/,
  );
  assert.throws(
    () => parseOfferCliArgs(["--repo", "o/n", "--pr", "5", "--request-review", "@"]),
    /--request-review requires a non-empty login/,
  );
});

test("applyHandoff: adds the assignees, then requests the reviewers", async () => {
  const calls = [];
  const result = await applyHandoff(
    { repo: "o/n", pr: 9, assign: ["alice"], requestReview: ["bob"] },
    { run: useGhBridge(async (cmd, args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; }) },
  );
  assert.deepEqual(calls, [
    ["issue", "edit", "9", "--repo", "o/n", "--add-assignee", "alice"],
    ["api", "repos/o/n/pulls/9/requested_reviewers", "-X", "POST", "-f", "reviewers[]=bob"],
  ]);
  assert.deepEqual(result, { ok: true, mode: "apply", assigned: ["alice"], requestedReview: ["bob"] });
});

test("applyHandoff: surfaces a failed write and names the landed assignees", async () => {
  await assert.rejects(
    applyHandoff(
      { repo: "o/n", pr: 9, assign: ["alice"], requestReview: [] },
      { run: useGhBridge(async () => ({ code: 1, stdout: "", stderr: "no such user" })) },
    ),
    /no such user/,
  );
  await assert.rejects(
    applyHandoff(
      { repo: "o/n", pr: 9, assign: ["alice"], requestReview: ["bob"] },
      { run: useGhBridge(async (cmd, args) => ({ code: args[0] === "api" ? 1 : 0, stdout: "", stderr: "not a collaborator" })) },
    ),
    /not a collaborator.*already assigned: alice/,
  );
});

test("applyHandoff: a reviewer that cannot be requested is refused before the assignee write", async () => {
  const calls = [];
  for (const [name, error] of [
    ["other/team", /reviewer 'other\/team' cannot be requested/],
    ...["copilot", "@copilot", "Copilot"].map((form) => [form, /cannot be requested here; run request-copilot-review\.mjs --repo o\/n --pr 9/]),
  ]) {
    await assert.rejects(
      applyHandoff(
        { repo: "o/n", pr: 9, assign: ["alice"], requestReview: [name] },
        { run: useGhBridge(async (cmd, args) => { calls.push(args); return { code: 0, stdout: "", stderr: "" }; }) },
      ),
      error,
    );
  }
  assert.deepEqual(calls, []);
});

test("main apply mode: without an injected run, the test-mode write guard refuses the write", async () => {
  let stderr = "";
  const code = await main(["--repo", "o/n", "--pr", "2", "--assign", "alice"], { env: {}, stderr: { write: (text) => { stderr += text; } } });
  assert.equal(code, 1);
  assert.match(stderr, /called in test mode without an injected stub/);
});

test("main offer mode: prints candidates, assigns no one (disabled => no-op)", async () => {
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (s) => { chunks.push(s); return true; };
  let ghCalled = false;
  let code;
  try {
    code = await main(["--repo", "o/n", "--pr", "1"], {
      config: { approval: { enabled: false } },
      run: async () => { ghCalled = true; return { code: 0, stdout: "", stderr: "" }; },
    });
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(code, 0);
  const out = JSON.parse(chunks.join(""));
  assert.equal(out.mode, "offer");
  assert.equal(out.enabled, false);
  assert.deepEqual(out.candidates, []);
  assert.equal(ghCalled, false);
});

test("main apply mode: operator confirmation adds the assignee", async () => {
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (s) => { chunks.push(s); return true; };
  let captured;
  let code;
  try {
    code = await main(["--repo", "o/n", "--pr", "2", "--assign", "alice"], {
      run: useGhBridge(async (cmd, args) => { captured = args; return { code: 0, stdout: "", stderr: "" }; }),
    });
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(code, 0);
  assert.deepEqual(captured, ["issue", "edit", "2", "--repo", "o/n", "--add-assignee", "alice"]);
  const out = JSON.parse(chunks.join(""));
  assert.equal(out.mode, "apply");
  assert.deepEqual(out.assigned, ["alice"]);
});

test("offer mode reads recent committers from the named checkout despite an inherited GIT_DIR", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "handoff-git-env-"));
  try {
    const repo = (name) => {
      const dir = path.join(root, name);
      const git = (...args) => execFileSync("git", ["-C", dir, ...args], { env: gitEnvNoDirOverrides() });
      execFileSync("git", ["init", "-q", dir], { env: gitEnvNoDirOverrides() });
      writeFileSync(path.join(dir, "a.txt"), name);
      git("add", "a.txt");
      git("-c", `user.name=${name}`, "-c", `user.email=${name}@example.com`, "-c", "commit.gpgsign=false", "commit", "-qm", name, "--no-verify");
      return dir;
    };
    const named = repo("named-author");
    const other = repo("other-author");
    writeFileSync(path.join(named, ".devloops"), "version: 1\napproval:\n  enabled: true\n  candidatesFrom: [recent-committers]\n");
    const out = execFileSync(process.execPath, [
      fileURLToPath(new URL("../../scripts/github/offer-human-handoff.mts", import.meta.url)),
      "--repo", "o/n", "--pr", "1", "--changed-files", "a.txt", "--pr-author", "someone",
    ], { cwd: named, env: { ...gitEnvNoDirOverrides(), GIT_DIR: path.join(other, ".git") }, encoding: "utf8" });
    assert.match(out, /named-author/);
    assert.doesNotMatch(out, /other-author/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
