// The facts merge-pr --check, loop startup and the hand-off read, per readable, unreadable and refused input:
// exit code, structured result and the order of the GitHub writes.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { main as mergeMain } from "../../scripts/github/merge-pr.mts";
import { runCli as handoff } from "../../scripts/loop/copilot-pr-handoff.mts";
import { readCopilotReviewObservable } from "../../scripts/loop/_copilot-review-request-status.mts";
import { readSignificantChange } from "../../scripts/loop/_post-convergence-change.mts";
import { runGhStub } from "../_github-fake-preload.mjs";
import { captureStream, makeGhMock, resolverTestEnv, runGitFixture, runMain, runNode, trustGhEntries, useGhBridge, useMergeFake, withReviewRequestDefaults, writeGhStub } from "../_helpers.mjs";

const STARTUP = path.resolve("scripts/loop/resolve-dev-loop-startup.mts");
const HEAD = "3f8a1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const OLD_HEAD = "0".repeat(40);
const MID_HEAD = "1".repeat(40);
const COPILOT = "copilot-pull-request-reviewer[bot]";

let dir;
let checkpointCommit;
let mergedCommit;
let inputPath;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "merge-inputs-"));
  const git = (...args) => runGitFixture(dir, args);
  git("init", "--quiet", "--initial-branch=main");
  git("remote", "add", "origin", "git@github.com:mfittko/dev-loops.git");
  // No network: the best-effort fetch of the checkpoint fails at once.
  git("config", "core.sshCommand", "false");
  git("commit", "--quiet", "--allow-empty", "-m", "a");
  checkpointCommit = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "b");
  mergedCommit = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  await writeFile(path.join(dir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\nrefinement:\n  maxCopilotRounds: 2\n");
  await mkdir(path.join(dir, ".pi"));
  await writeFile(path.join(dir, ".pi", "dev-loop-retrospective-checkpoint.json"), JSON.stringify({
    state: "complete",
    identity: { repo: "mfittko/dev-loops", prNumber: 2679, mergeCommit: checkpointCommit },
    provenance: { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/record.json" },
  }));
  inputPath = path.join(dir, "input.json");
  await writeFile(inputPath, JSON.stringify({
    currentState: { target: { kind: "local_branch", branch: "feature/x" }, ownership: "local", nextActor: "local", status: "active", authorization: "needs_confirmation" },
    artifactState: "not_applicable",
    loopState: "active",
  }));
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

// The commit-to-PR association read of the retrospective checkpoint.
async function associationEnv(kind) {
  const stubDir = await mkdtemp(path.join(dir, "gh-"));
  const nodes = kind === "refused" ? [{ number: 44, state: "MERGED", mergedAt: "2026-09-07T10:00:00Z", baseRefName: "main", mergeCommit: { oid: mergedCommit } }] : [];
  const answer = kind === "unreadable"
    ? { stdout: "", stderr: "HTTP 502", exitCode: 1 }
    : { stdout: JSON.stringify({ data: { repository: { object: { associatedPullRequests: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } } }) };
  const { env, ghLogPath } = await writeGhStub(stubDir, [answer], { repeatLastOnOverflow: true, logCalls: true });
  return { ...env, ...resolverTestEnv(), PATH: env.PATH, GH_LOG_PATH: ghLogPath };
}

const isWrite = (args) => args.includes("POST") || args.includes("PATCH") || args.includes("PUT") || args.includes("DELETE")
  || (["pr", "issue"].includes(args[0]) && ["merge", "comment", "edit", "ready"].includes(args[1]));
const written = (argsList) => argsList.filter(isWrite).map((args) => args.slice(0, 4).join(" "));

const review = (commit, body, day) => ({ user: { login: COPILOT }, state: "COMMENTED", commit_id: commit, body, submitted_at: `2026-01-0${day}T00:00:00Z`, node_id: `PRR_${day}` });
const CONVERGED_AT_CAP = [review(MID_HEAD, "### 🟡 Changes recommended", 1), review(OLD_HEAD, "### 🟢 Approval recommended", 2)];

async function mergeCheck({ env, reviews = [], maxCopilotRounds = 0, compare, graphql, unresolvedThread = false, retrospective = false }) {
  const writes = [];
  const view = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", title: "feat: x", headRefOid: HEAD, headRefName: "", baseRefName: "main", baseRefOid: OLD_HEAD, isDraft: false, state: "OPEN", body: "", closingIssuesReferences: [], url: "https://github.com/mfittko/dev-loops/pull/5", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] };
  const threads = unresolvedThread
    ? [{ id: "T1", isResolved: false, comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: { login: COPILOT }, body: "x", pullRequestReview: { id: "PRR_2" } }] } }]
    : [];
  const json = (value) => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });
  const runChild = async (_cmd, args) => {
    if (isWrite(args)) writes.push(args.slice(0, 4).join(" "));
    if (args[0] === "api" && args[1] === "graphql") {
      // The retrospective association read answers from the stub of `env`.
      if (args.some((a) => String(a).includes("associatedPullRequests"))) return runGhStub(env.DEV_LOOPS_FAKE_GH, env)(_cmd, args);
      if (args.some((a) => String(a).includes("reviewThreads"))) return json({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      return graphql ?? json({ data: { repository: { pullRequest: { reviewRequests: { nodes: [] }, reviews: { nodes: [] } } } } });
    }
    if (String(args[1]).includes("/compare/")) return compare ?? json({ status: "ahead", files: [] });
    if (String(args.at(-1)).includes("/actions/runs?head_sha=")) return json([{ workflow_runs: [] }]);
    if (args.includes("--slurp")) return { stdout: "[[]]\n", stderr: "", code: 0 };
    return { stdout: "", stderr: "", code: 0 };
  };
  const stdout = captureStream();
  const runtime = {
    stdout,
    env: { ...env, GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1", DEVLOOPS_APPROVAL_TEST_MODE: "1",DEVLOOPS_APPROVAL_DIR: path.join(dir, "no-approval-key") },
    ghJson: async (args) => {
      if (args.join(" ").includes("/requested_reviewers")) return { users: [], teams: [] };
      if (args.join(" ").includes("/pulls/")) return reviews;
      if (args.join(" ").includes("/issues/")) return [];
      if (args[0] === "run") return [];
      return view;
    },
    runChild,
    detectEvidence: async () => ({ ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], currentHeadSha: HEAD }),
    fetchHeadDeclaredKeys: async () => [],
    fetchPrHead: () => {},
    postMergeComment: async () => { writes.push("post-merge comment"); },
    isAncestor: () => true,
    mergeBase: () => OLD_HEAD,
    computePatchId: () => null,
    detectOriginSlug: () => "mfittko/dev-loops",
    evaluateAdrTripwire: async () => ({ outcome: "pass" }),
    readMergeDiff: () => "",
    checkOperatorPathCommits: () => null,
    detectInternalOnlyPr: async () => ({ ok: true, internalOnly: false, files: [] }),
    readDevloopsSource: () => ({ ok: true, raw: null, path: ".devloops" }),
    loadConfig: async () => ({ config: { autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds }, workflow: { requireRetrospective: retrospective } }, errors: [] }),
    cwd: dir,
  };
  useMergeFake(runtime);
  const code = await mergeMain(["--repo", "mfittko/dev-loops", "--pr", "5", "--check", "--standing-authorization"], runtime);
  const output = JSON.parse(stdout.get());
  return { code, result: { ok: output.ok, failures: output.failures, disposition: output.copilotDisposition }, writes };
}

const exit = (stderr, code = 1) => ({ stdout: "", stderr, code });
const ok = (value) => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });
const BELOW_CAP = { maxCopilotRounds: 3, reviews: [review(OLD_HEAD, "### 🟢 Approval recommended", 1)] };
const AT_CAP = { maxCopilotRounds: 2, reviews: CONVERGED_AT_CAP, unresolvedThread: true };
const files = (...names) => ok({ status: "ahead", files: names.map((filename) => ({ filename, status: "modified" })) });
const requested = ok({ data: { repository: { pullRequest: { reviewRequests: { nodes: [{ requestedReviewer: { login: COPILOT } }] }, reviews: { nodes: [] } } } } });

const MERGE_ROWS = [
  ["retrospective", "readable", { retrospective: true }],
  ["retrospective", "unreadable", { retrospective: true }],
  ["retrospective", "refused", { retrospective: true }],
  ["review request", "readable", { ...BELOW_CAP }],
  ["review request", "unreadable", { ...BELOW_CAP, graphql: exit("HTTP 502") }],
  ["review request", "refused", { ...BELOW_CAP, graphql: requested }],
  ["compare", "readable", { ...AT_CAP, compare: files("docs/a.md") }],
  ["compare", "unreadable", { ...AT_CAP, compare: exit("HTTP 502") }],
  ["compare", "refused", { ...AT_CAP, compare: files("src/a.mjs", "src/b.mjs") }],
];

test.each(MERGE_ROWS)("merge-pr --check: %s %s", async (fact, kind, input) => {
  const env = await associationEnv(fact === "retrospective" ? kind : "readable");
  const actual = await mergeCheck({ env, ...input });
  assert.deepEqual(actual, expected(`merge ${fact} ${kind}`));
});

test.each(["readable", "unreadable", "refused"])("loop startup: retrospective %s", async (kind) => {
  const env = await associationEnv(kind);
  const run = await runNode(STARTUP, ["--input", inputPath], { cwd: dir, env });
  const output = JSON.parse(run.stdout);
  const calls = (await readFile(env.GH_LOG_PATH, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  // The log holds the association read, so an empty write list is a measured one.
  assert.ok(calls.length > 0);
  assert.deepEqual(
    { code: run.code, result: { ok: output.ok, bundleKind: output.bundleKind, pendingRetrospectives: output.bundle?.pendingRetrospectives }, writes: written(calls) },
    expected(`startup retrospective ${kind}`),
  );
});

const HANDOFF_REVIEWS = [1, 2].map((n) => ({
  id: `r-${n}`, author: { login: COPILOT }, state: "COMMENTED", submittedAt: `2026-06-0${n}T00:00:00Z`, commit: { oid: `oldsha-${n}` },
  ...(n === 2 ? { body: "### 🟡 Changes recommended\n\nfix it." } : {}),
}));
const HANDOFF_PR = JSON.stringify({ headRefOid: "newsha", isDraft: false, state: "OPEN", number: 17, reviews: HANDOFF_REVIEWS, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
const NONE_REQUESTED = { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[],"teams":[]}' };
const POST = ["api", "repos/owner/repo/pulls/17/requested_reviewers", "-X", "POST"];

const REQUESTED_ENTRIES = [
  { assertArgs: POST, stdout: '{"requested_reviewers":[{"login":"copilot-pull-request-reviewer[bot]"}]}' },
  { assertArgs: ["api", "repos/owner/repo/pulls/17/requested_reviewers"], stdout: '{"users":[{"login":"Copilot"}],"teams":[]}' },
];

const HANDOFF_ROWS = [
  ["readable", { stdout: JSON.stringify({ status: "ahead", files: [{ filename: "docs/guide.md", changes: 500 }] }) }, []],
  ["readable with a significant delta", { stdout: JSON.stringify({ status: "ahead", files: [{ filename: "src/a.mjs", changes: 500 }] }) }, REQUESTED_ENTRIES],
  ["unreadable", { stderr: "HTTP 502", exitCode: 1 }, REQUESTED_ENTRIES],
  // GitHub refuses the request that follows the reopened round.
  ["unreadable with a refused request", { stderr: "HTTP 502", exitCode: 1 }, [
    { assertArgs: POST, stderr: "gh: Reviews may only be requested from collaborators.\n", exitCode: 1 },
    NONE_REQUESTED,
    NONE_REQUESTED,
  ]],
];

test.each(HANDOFF_ROWS)("hand-off: compare %s", async (kind, compare, requestEntries) => {
  const view = { assertArgs: ["pr", "view", "17"], stdout: HANDOFF_PR };
  const entries = trustGhEntries([
    view,
    NONE_REQUESTED,
    { assertArgs: ["api", "graphql"], stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}' },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/commits/newsha/check-runs?per_page=100"], stdout: '{"check_runs":[{"status":"COMPLETED","conclusion":"SUCCESS","name":"ci"}]}' },
    { assertArgs: ["api", "--paginate", "--slurp", "repos/owner/repo/commits/newsha/status?per_page=100"], stdout: '{"statuses":[]}' },
    { assertArgs: ["pr", "view", "17", "--json", "headRefOid,reviews,files"], stdout: JSON.stringify({ headRefOid: "newsha", reviews: HANDOFF_REVIEWS, files: [{ path: "src/a.mjs" }] }) },
    { assertArgs: ["api", "repos/owner/repo/compare/oldsha-2...newsha"], ...compare },
    NONE_REQUESTED,
    view,
    ...requestEntries,
    view,
    NONE_REQUESTED,
    view,
  ]);
  // The listed fixtures first, one claim each.
  const { runChild, calls } = makeGhMock(entries, { matchMode: "claims" });
  const env = resolverTestEnv({ DEVLOOPS_RUN_ID: undefined, DEV_LOOPS_GH_STUB: "1" });
  useGhBridge(withReviewRequestDefaults(entries, runChild));
  const run = await runMain(handoff, ["--repo", "owner/repo", "--pr", "17"], { env, ghCommand: "gh", runChild: withReviewRequestDefaults(entries, runChild), repoRoot: dir, loadTrustConfig: () => ({}) });
  const output = JSON.parse(run.stdout || run.stderr.split("\n").filter(Boolean).at(-1));
  assert.deepEqual(
    {
      code: run.code,
      result: { ok: output.ok, action: output.action, state: output.state, stderr: run.stderr.split("\n")[0] },
      writes: calls.filter((call) => isWrite(call.args)).map((call) => call.args.slice(0, 4).join(" ")),
    },
    expected(`handoff compare ${kind}`),
  );
});

const graphqlPull = (pullRequest) => ok({ data: { repository: { pullRequest } } });
const NODES = (requests = [], reviews = []) => ({ reviewRequests: { nodes: requests }, reviews: { nodes: reviews } });
const THROWS = () => { throw new Error("spawn failed"); };

test.each([
  ["a requested reviewer", () => graphqlPull(NODES([{ requestedReviewer: { login: COPILOT } }])), "yes"],
  ["a review on the head", () => graphqlPull(NODES([], [{ author: { login: COPILOT }, commit: { oid: HEAD } }])), "yes"],
  ["a review on an earlier head", () => graphqlPull(NODES([], [{ author: { login: COPILOT }, commit: { oid: OLD_HEAD } }])), "no"],
  ["a non-zero exit", () => exit("HTTP 502"), "unreadable"],
  ["no pull request in the answer", () => graphqlPull(null), "unreadable"],
  ["a thrown call", THROWS, "unreadable"],
  ["no head and no request", () => graphqlPull(NODES([], [{ author: { login: COPILOT }, commit: { oid: HEAD } }])), "unreadable", null],
  ["an empty head and no request", () => graphqlPull(NODES([], [{ author: { login: COPILOT }, commit: { oid: HEAD } }])), "unreadable", ""],
])("observable review read: %s", async (_name, answer, value, headSha = HEAD) => {
  const actual = await readCopilotReviewObservable({ repo: "o/r", pr: 5, headSha }, { env: {}, runChild: useGhBridge(async () => answer()) });
  assert.equal(actual.answer, value);
  assert.equal(actual.recovery?.includes("`gh pr view 5 --repo o/r"), value === "unreadable" ? true : undefined);
});

test.each([
  ["a significant delta", OLD_HEAD, () => files("src/a.mjs", "src/b.mjs"), "yes"],
  ["a docs delta", OLD_HEAD, () => files("docs/a.md"), "no"],
  ["a delta the carry refuses", OLD_HEAD, () => ok({ status: "diverged", files: [] }), "unreadable"],
  ["a failed compare", OLD_HEAD, () => exit("HTTP 502"), "unreadable"],
  ["a thrown compare", OLD_HEAD, THROWS, "unreadable"],
  ["a review on the current head", HEAD, () => files("docs/a.md"), "no"],
  ["no review", null, () => files("docs/a.md"), "unreadable"],
  ["an empty head", OLD_HEAD, () => files("docs/a.md"), "unreadable", ""],
])("significant change read: %s", async (_name, reviewed, answer, value, currentHeadSha = HEAD) => {
  const reviews = reviewed ? [{ author: { login: COPILOT }, state: "COMMENTED", commit: { oid: reviewed }, submittedAt: "2026-01-01T00:00:00Z" }] : [];
  const actual = await readSignificantChange(
    { repo: "o/r", pr: 5, currentHeadSha, reviews },
    { env: {}, runChild: useGhBridge(async () => answer()) },
  );
  assert.equal(actual.answer, value);
  if (value !== "unreadable") return;
  // A failed read is repeated; a refused delta or a missing review needs a review request.
  const request = "scripts/github/request-copilot-review.mjs --repo o/r --pr 5";
  const failed = _name === "a failed compare" || _name === "a thrown compare";
  const expected = currentHeadSha === "" ? "`gh pr view 5 --repo o/r --json headRefOid`" : failed ? `gh api repos/o/r/compare/${OLD_HEAD}...${HEAD}` : request;
  assert.ok(actual.recovery.includes(expected), actual.recovery);
  assert.equal(actual.recovery.includes("--force-rerequest-review"), _name === "a delta the carry refuses", actual.recovery);
});

// Recorded from the unchanged commands.
function expected(row) {
  const retro = (subject) => ({ precondition: "retrospective_checkpoint", reason: `earlier merge has no complete or skipped retrospective checkpoint: ${subject}; run the retrospective or record its discharge before merging` });
  const notConverged = { precondition: "copilot_convergence", reason: `no current-head Copilot review exists on head ${HEAD}; convergence requires a clean current-head review or a sanctioned disposition recorded for this head (converged_once, round_cap_clean_fallback, copilot_gate_disabled, copilot_unavailable)` };
  const recovered = (recovery) => ({ ...notConverged, reason: `${notConverged.reason}. ${recovery}` });
  const merge = (disposition, ...failures) =>({ code: 0, result: { ok: failures.length === 0, failures, disposition }, writes: [] });
  const startup = (...pendingRetrospectives) => ({ code: 0, result: { ok: true, bundleKind: "resolved", pendingRetrospectives }, writes: [] });
  const unusable = "Unusable compare answer; the change is treated as open. Check `gh api repos/owner/repo/compare/oldsha-2...newsha` and re-run the command. If the answer lists 300 or more files, a re-run at this head gives the same result; continue with the result of the command.";
  const handedOff = (action, state, stderr, writes) => ({ code: 0, result: { ok: true, action, state, stderr }, writes });
  const post = ["api repos/owner/repo/pulls/17/requested_reviewers -X POST"];
  return {
    "merge retrospective readable": merge("copilot_gate_disabled"),
    "merge retrospective unreadable": merge("copilot_gate_disabled", { ...retro("an unidentified earlier merge (reason ancestry_or_association_unverifiable, recorded checkpoint state complete)"), reason: `${retro("an unidentified earlier merge (reason ancestry_or_association_unverifiable, recorded checkpoint state complete)").reason}; the lookup of newer merges failed, so run merge-pr --check again` }),
    "merge retrospective refused": merge("copilot_gate_disabled", retro(`PR #44 (merge commit ${mergedCommit})`)),
    "merge review request readable": merge("converged_once"),
    "merge review request unreadable": merge(null, recovered("re-run this command after `gh pr view 5 --repo mfittko/dev-loops --json reviewRequests,reviews` answers")),
    "merge review request refused": merge(null, notConverged),
    "merge compare readable": merge("round_cap_clean_fallback"),
    "merge compare unreadable": merge(null, recovered(`check \`gh api repos/mfittko/dev-loops/compare/${OLD_HEAD}...${HEAD}\` and re-run the command`)),
    "merge compare refused": merge(null, notConverged),
    "startup retrospective readable": startup(),
    "startup retrospective unreadable": startup({ pr: null, mergeCommit: null, reason: "ancestry_or_association_unverifiable" }),
    "startup retrospective refused": startup({ pr: 44, mergeCommit: mergedCommit }),
    "handoff compare readable": handedOff("stop", "round_cap_reached", "", []),
    "handoff compare readable with a significant delta": handedOff("watch", "waiting_for_copilot_review", "", post),
    "handoff compare unreadable": handedOff("watch", "waiting_for_copilot_review", unusable, post),
    "handoff compare unreadable with a refused request": handedOff("stop", "review_request_unavailable", unusable, post),
  }[row];
}
