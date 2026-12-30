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
import { exitCodeOf } from "../_helpers.mjs";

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

test("applyHandoff: invokes `gh pr edit --add-assignee/--add-reviewer`", async () => {
  let captured;
  const result = await applyHandoff(
    { repo: "o/n", pr: 9, assign: ["alice"], requestReview: ["bob"] },
    { run: async (cmd, args) => { captured = { cmd, args }; return { code: 0, stdout: "", stderr: "" }; } },
  );
  assert.equal(captured.cmd, "gh");
  assert.deepEqual(captured.args, [
    "pr", "edit", "9", "--repo", "o/n",
    "--add-assignee", "alice",
    "--add-reviewer", "bob",
  ]);
  assert.deepEqual(result, { ok: true, mode: "apply", assigned: ["alice"], requestedReview: ["bob"] });
});

test("applyHandoff: surfaces gh failure", async () => {
  await assert.rejects(
    applyHandoff(
      { repo: "o/n", pr: 9, assign: ["alice"], requestReview: [] },
      { run: async () => ({ code: 1, stdout: "", stderr: "no such user" }) },
    ),
    /no such user/,
  );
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

test("main apply mode: operator confirmation routes via gh pr edit", async () => {
  const chunks = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (s) => { chunks.push(s); return true; };
  let captured;
  let code;
  try {
    code = await main(["--repo", "o/n", "--pr", "2", "--assign", "alice"], {
      run: async (cmd, args) => { captured = { cmd, args }; return { code: 0, stdout: "", stderr: "" }; },
    });
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(code, 0);
  assert.equal(captured.cmd, "gh");
  assert.deepEqual(captured.args, ["pr", "edit", "2", "--repo", "o/n", "--add-assignee", "alice"]);
  const out = JSON.parse(chunks.join(""));
  assert.equal(out.mode, "apply");
  assert.deepEqual(out.assigned, ["alice"]);
});

test("main offer mode: a resolver error is a formatCliError envelope with exit 1", async () => {
  const errChunks = [];
  const origWrite = process.stderr.write;
  process.stderr.write = (s) => { errChunks.push(s); return true; };
  let code;
  try {
    code = await main(["--repo", "o/n", "--pr", "1"], {
      config: { get approval() { throw new Error("resolver boom"); } },
    });
  } finally {
    process.stderr.write = origWrite;
  }
  assert.equal(code, 1);
  const err = JSON.parse(errChunks.join(""));
  assert.equal(err.ok, false);
  assert.match(err.error, /resolver boom/);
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
