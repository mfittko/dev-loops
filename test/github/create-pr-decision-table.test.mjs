// Runs every row of the `pr create` table as a command against a fake GitHub, live and with --dry-run.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { githubPreloadEnv } from "../_github-fake-preload.mjs";
import { initGitFixture, runGitFixture, runNode } from "../_helpers.mjs";
import { writePrePrReviewRecord } from "../../scripts/loop/_pre-pr-review-record.mts";
import { runCli } from "../../scripts/github/create-pr.mts";
import { ROWS } from "./_create-pr-table.mjs";

const SCRIPT = path.resolve("scripts/github/create-pr.mts");

// A `gh` that answers by its arguments. It logs each call, and a `pr create` with its whole argument list.
const GH_STUB = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const s = JSON.parse(process.env.STUB_SCENARIO);
const state = fs.existsSync(process.env.STUB_STATE) ? JSON.parse(fs.readFileSync(process.env.STUB_STATE, "utf8")) : { prs: s.prs || [] };
const log = (entry) => fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(entry) + "\\n");
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
const fail = (text) => { process.stderr.write(text + "\\n"); process.exit(1); };
const url = (n) => "https://github.com/owner/repo/pull/" + n;
const line = args.join(" ");
const page = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
if (args[0] === "pr" && args[1] === "create") {
  log(["create", ...args.slice(2)]);
  if (s.create === "fail") fail("boom");
  if (state.prs.some((pr) => pr.own)) fail("A pull request already exists for owner:feature.");
  else {
    const value = (name) => args[args.indexOf(name) + 1];
    if (s.create !== "lost-unlanded") state.prs.push({ number: 1, own: true, linked: /(Closes|Fixes) #5/.test(line), title: value("--title"), body: value("--body") });
    fs.writeFileSync(process.env.STUB_STATE, JSON.stringify(state));
    if (s.create) fail("GraphQL: Something went wrong while executing your query");
    out(url(1) + "\\n");
  }
} else if (args[0] === "pr" && args[1] === "list") {
  // The read after a lost answer names its head; the read of an existing pull request asks for --json fields.
  log(args.includes("--json") ? ["open list"] : ["list", ...args.slice(2)]);
  if (s.list === "fail") fail("no list");
  out(state.prs.map((pr) => ({ number: pr.number, url: url(pr.number), title: pr.title, body: pr.body, isDraft: true, headRepositoryOwner: { login: "owner" } })));
} else if (args[0] === "issue" && args[1] === "edit") {
  log(["edit", ...args.slice(2)]);
  if (s.edit === "fail" || (s.edit === "fail-label" && args.includes("--add-label"))) fail("no edit");
  if ((s.edit === "lost-assignee" && args.includes("--add-assignee")) || (s.edit === "lost-label" && args.includes("--add-label"))) fail("Something went wrong");
} else if (line === "api repos/owner/repo/issues/1") {
  log(["edit read-back"]);
  fail("no read-back");
} else if (args[0] === "api" && args[1].endsWith("/requested_reviewers")) {
  log(["review request"]);
  if (s.review === "fail") fail("no review");
  if (s.review === "lost") fail("GraphQL: Something went wrong while executing your query");
  out({});
} else if (args[0] === "issue" && args[1] === "view") {
  const fields = args[args.indexOf("--json") + 1];
  log(["issue view", fields]);
  if (fields.includes("labels")) {
    if (s.labelsFail) fail("no labels");
    out({ labels: (s.labels || []).map((name) => ({ name })) });
  } else {
    if (s.issueFail) fail("no issue");
    out({ body: s.issueBody || "## AC / DoD matrix\\n\\n| Criterion | Evidence |\\n|---|---|\\n| it works | tests pass |\\n" });
  }
} else if (line.includes("timelineItems")) {
  log(["linked PR read"]);
  if (s.linkedFail) fail("api down");
  out({ data: { repository: { issue: { timelineItems: page(state.prs.filter((pr) => pr.linked).map((pr) => ({
    __typename: "ConnectedEvent", createdAt: "2026-01-01T00:00:00Z",
    subject: { __typename: "PullRequest", number: pr.number, state: "OPEN", url: url(pr.number), repository: { nameWithOwner: "owner/repo" } },
  }))) } } } });
} else if (args[0] === "api" && args[1] === "graphql") {
  const has = (text) => line.includes(text);
  if (has("addProjectV2ItemById")) { log(["board add"]); if (s.project === "fail") fail("no project"); out({ data: { addProjectV2ItemById: { item: { id: "PVTI_1" } } } }); }
  else if (has("updateProjectV2ItemFieldValue")) { log(["board status"]); out({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_1" } } } }); }
  else if (has("projectItems")) out({ data: { repository: { issueOrPullRequest: { projectItems: page([]) } } } });
  else if (has("projectsV2")) out({ data: { user: { projectsV2: page([{ id: "PVT_1", number: 7, title: "Queue", url: "https://github.com/users/owner/projects/7" }]) } } });
  else if (has("fields(")) out({ data: { node: { fields: page([{ id: "F_1", name: "Status", options: [{ id: "o1", name: "Backlog" }, { id: "o3", name: "In Progress" }] }]) } } });
  else if (has("issueOrPullRequest")) out({ data: { repository: { issueOrPullRequest: { id: "PR_1", __typename: "PullRequest" } } } });
  else if (has("repositoryOwner") || has("user(login")) out({ data: { user: { id: "U_1" } } });
  else { log(["unknown", line]); fail("unknown query"); }
} else { log(["unknown", line]); fail("unknown call: " + line); }
`;

async function world(row, dir) {
  const origin = path.join(dir, "origin.git");
  const repo = path.join(dir, "repo");
  const bin = path.join(dir, "bin");
  await mkdir(repo);
  await mkdir(bin);
  execFileSync("git", ["init", "-q", "--bare", origin]);
  initGitFixture(repo, { branch: "main", remote: origin, commit: null });
  runGitFixture(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, ".devloops"), "version: 1\n");
  await writeFile(path.join(repo, ".gitignore"), "tmp/\n");
  runGitFixture(repo, ["add", "."]);
  runGitFixture(repo, ["commit", "-q", "-m", "base"]);
  runGitFixture(repo, ["push", "-q", "origin", "main"]);
  runGitFixture(repo, ["checkout", "-q", "-b", "feature"]);
  await writeFile(path.join(repo, "note.md"), "note\n");
  runGitFixture(repo, ["add", "."]);
  runGitFixture(repo, ["commit", "-q", "-m", "docs: note"]);
  writePrePrReviewRecord({ cwd: repo, verdict: "clean", disposition: "none" });
  runGitFixture(repo, ["branch", "issue-5-x"]);
  runGitFixture(repo, ["checkout", "-q", "-b", "unreviewed"]);
  await writeFile(path.join(repo, "code.mjs"), "export const a = 1;\n");
  runGitFixture(repo, ["add", "."]);
  runGitFixture(repo, ["commit", "-q", "-m", "feat: code"]);
  runGitFixture(repo, ["checkout", "-q", "feature"]);
  // A branch whose pushed copy is another commit than the local one.
  runGitFixture(repo, ["branch", "diverged"]);
  runGitFixture(repo, ["update-ref", "refs/remotes/origin/diverged", "unreviewed"]);
  if (row.checkout) runGitFixture(repo, ["checkout", "-q", row.checkout]);
  for (const [name, content] of Object.entries(row.files ?? {})) await writeFile(path.join(repo, name), content);

  const ghPath = path.join(bin, "gh");
  await writeFile(ghPath, row.noSpawn ? "#!/nonexistent\n" : GH_STUB);
  await chmod(ghPath, 0o755);
  if (row.gitShim) {
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    await writeFile(path.join(bin, "git"), `#!/bin/sh\n${row.gitShim}\nexec '${realGit}' "$@"\n`);
    await chmod(path.join(bin, "git"), 0o755);
  }
  // A missing interpreter makes the search go on, so this PATH holds no other `gh`.
  if (row.noSpawn) await symlink(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), path.join(bin, "git"));
  const env = githubPreloadEnv(ghPath, {
    ...process.env,
    PATH: row.noSpawn ? bin : `${bin}${path.delimiter}${process.env.PATH}`,
    DEV_LOOPS_GH_STUB: "1",
    DEV_LOOPS_RUN_ID: "",
    STUB_SCENARIO: JSON.stringify(row.gh ?? {}),
    STUB_STATE: path.join(dir, "state.json"),
    STUB_LOG: path.join(dir, "log.jsonl"),
  });
  return { repo, env };
}

async function inProcess(argv, { repo, env }, seams) {
  let stdout = "";
  let stderr = "";
  const before = process.exitCode;
  await runCli(argv, { cwd: repo, env, stdout: { write: (text) => { stdout += text; } }, stderr: { write: (text) => { stderr += text; } }, ...seams });
  const code = process.exitCode;
  process.exitCode = before ?? 0;
  return { code, stdout, stderr };
}

// What one run shows: the exit code, the refusal or the printed lines, and the GitHub calls in order.
function observe({ code, stdout, stderr }, calls, dir) {
  const clean = (text) => text.replaceAll(`/private${dir}`, "<dir>").replaceAll(dir, "<dir>").replace(/\b[0-9a-f]{40}\b|(?<=head )[0-9a-f]{7}\b/gu, "<sha>");
  const lines = (text) => clean(text).split("\n").filter((entry) => entry && !entry.startsWith('{"adrTripwire"'));
  const last = lines(stderr).at(-1) ?? "";
  const seen = { exit: code };
  if (last.startsWith('{"ok":false')) {
    const { ok: _ok, usage: _usage, ...refusal } = JSON.parse(last);
    // The package version changes with each release.
    delete refusal.configError?.runningVersion;
    seen.refusal = refusal;
    if (lines(stderr).length > 1) seen.stderr = lines(stderr).slice(0, -1);
  } else if (lines(stderr).length > 0) seen.stderr = lines(stderr);
  if (lines(stdout).length > 0) seen.stdout = lines(stdout);
  seen.calls = JSON.parse(clean(JSON.stringify(calls)));
  return seen;
}

async function runRow(row, dryRun) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "create-pr-table-"));
  try {
    const made = await world(row, dir);
    const argv = [...(dryRun ? ["--dry-run"] : []), ...row.argv];
    const logPath = path.join(dir, "log.jsonl");
    const runs = [];
    for (const step of [row, ...(row.again ? [row.again] : [])]) {
      await writeFile(logPath, "");
      const env = { ...made.env, STUB_SCENARIO: JSON.stringify(step.gh ?? {}) };
      const result = row.seams ? await inProcess(argv, { ...made, env }, row.seams) : await runNode(SCRIPT, argv, { cwd: made.repo, env });
      const calls = (await readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      runs.push(observe(result, calls, dir));
    }
    return runs;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A row without `dry` refuses before the write, so its dry run shows the same.
const expected = (row, dryRun) => [row, ...(row.again ? [row.again] : [])].map((step) => (dryRun ? step.dry ?? step.expect : step.expect));

for (const row of ROWS) {
  for (const dryRun of [false, true]) {
    test(`pr create table, ${dryRun ? "dry run" : "fake GitHub"}: ${row.name}`, async () => {
      assert.deepEqual(await runRow(row, dryRun), expected(row, dryRun));
    }, 60_000);
  }
}
