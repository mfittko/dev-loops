import { describe, test, mock, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import registerExtension from "../../extension/index.ts";
import { parseDecisionWatch } from "../../scripts/github/_signed-decision-handoff.mts";
import { recordUnobservableRequest } from "../../scripts/loop/_unobservable-review-request-record.mts";
import { boundedUnzipExec, fetchHeadDeclaredKeys } from "../../scripts/github/_head-declared-keys.mts";
import { mergePr, parseMergePrCliArgs, main, defaultReadMergeDiff, defaultIsAncestor, defaultFetchPrHead, buildDetectEvidenceArgv, defaultPostMergeComment } from "../../scripts/github/merge-pr.mts";
import { defaultComputePatchId } from "../../scripts/github/_patch-id.mts";
import * as askMergeApproval from "@dev-loops/core/github/ask-merge-approval";
import { extractYesAnswer, buildApprovalQuestion, writeApprovalRecord, buildApprovalComment } from "@dev-loops/core/github/ask-merge-approval";
import { runChild, shellQuote } from "../../scripts/_cli-primitives.mts";
import { NATIVE_PI_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { detectStableRelease } from "../../scripts/github/_merge-stable-release.mts";
import { readHeadDevloopsSource } from "../../scripts/github/_devloops-source.mts";
import { captureStream, useGhBridge, useMergeFake } from "../_helpers.mjs";
import { REPLACED_CHECK_RUNS, REPLACED_RUNS, ciReadStub, toRollup, workflowRun } from "./_replaced-run-fixture.mjs";
import { fakeGitHubFetch } from "../_github-fake.mjs";
import { ghJson as defaultGhJson } from "@dev-loops/core/github/gh";
import { scanDiffText } from "@dev-loops/core/security/secret-scan";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chmodSync, readdirSync } from "node:fs";
import { buildLogPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { parseResolveValidationArgs } from "../../scripts/loop/resolve-validation.mts";

// The ask-approval directory is isolated and absent, so no host hook key makes every plain approve-merge comment need a record (MERGE-ASK-APPROVAL).
const TEST_ENV = { GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1", DEVLOOPS_APPROVAL_TEST_MODE: "1",DEVLOOPS_APPROVAL_DIR: path.join(os.tmpdir(), `pr-no-approval-key-${process.pid}`) };
const HEAD = "3f8a1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const MERGE_COMMIT = "aaaa1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const MERGE_BASE = "bbbb1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";

// A drain merge asserting a recorded standing authorization (--standing-authorization).
function baseOptions(overrides = {}) {
  return { repo: "mfittko/dev-loops", pr: 5, humanApprovedBy: "mfittko", method: "squash", stableRelease: false, standingAuthorization: true, ...overrides };
}

// A runtime whose facts default to a fully-satisfied drain merge; overrides tune
// individual facts to drive one failing precondition at a time.
function makeRuntime({
  prView = {},
  reviews = [],
  comments = [],
  evidence = { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [] },
  evidenceHead = HEAD,
  humanMergeOnly = false,
  // Default: Copilot gate disabled, so a head without a current-head Copilot
  // review converges via copilot_gate_disabled.
  maxCopilotRounds = 0,
  compareFiles = null,
  compare = {},
  configExtra = {},
  prFiles = [],
  prFilesCode = 0,
  // The detector's own internal-only verdict, stubbed so it never reads the
  // host checkout's .devloops.
  detectorInternalOnly = true,
  requestedReviewers = { users: [], teams: [] },
  // The GraphQL reviewRequests/review-node read: a pull-request object, an
  // Error (runChild throws), or { code, stdout } for a raw result.
  graphql = { reviewRequests: { nodes: [] }, reviews: { nodes: [] } },
  // The review-thread list the carried-convergence predicate reads.
  reviewThreads = [],
  // Issue comments on the `--jq .[]` stream the copilot-body-disposition
  // resolver reads.
  dispositionComments = [],
  // The PR base branch and its base...head delta, for the base-relative
  // reduction the carried-convergence predicate applies. Unset skips it.
  baseRefName = "",
  prOwnFiles = [],
  // The Gate evidence runs `gh run list` returns for the head.
  gateRuns = [],
  // The head's workflow runs, and fields of the second rollup read that differ from the first.
  workflowRuns = [],
  ciSecondRead = {},
} = {}) {
  const calls = { ghJson: [], runChild: [], ciReads: [], postMerge: [], comments: [] };
  const view = {
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    title: "feat: sanctioned merge wrapper",
    headRefOid: HEAD,
    headRefName: "",
    baseRefName: "main",
    baseRefOid: MERGE_BASE,
    isDraft: false,
    state: "OPEN",
    body: "",
    closingIssuesReferences: [],
    url: "https://github.com/mfittko/dev-loops/pull/5",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    ...prView,
  };
  const built = {
    calls,
    runtime: {
      env: { ...TEST_ENV },
      ghJson: async (args) => {
        // The rollup read after the run list is the second one; the PR view pages its own rollup before it.
        if (args.at(-1) === "headRefOid,statusCheckRollup" && calls.ciReads.length > 0) {
          calls.ciReads.push(args.at(-1));
          return { ...view, ...ciSecondRead };
        }
        calls.ghJson.push(args);
        if (args[0] === "run" && args[1] === "list") return gateRuns;
        if (args.join(" ").includes("/requested_reviewers")) {
          if (requestedReviewers instanceof Error) throw requestedReviewers;
          return requestedReviewers;
        }
        if (args.includes("pull") || (args.join(" ").includes("/pulls/"))) return reviews;
        if (args.join(" ").includes("/issues/")) return comments;
        if (args.includes("mergeCommit,state")) return { mergeCommit: { oid: MERGE_COMMIT }, state: "MERGED" };
        return view; // the primary pr view
      },
      // runChild's real signature is (cmd, args, env) — record env to prove it is
      // passed positionally, not wrapped in an options object.
      runChild: async (cmd, args, env) => {
        const ciRead = ciReadStub(args, view, workflowRuns);
        if (ciRead) { calls.ciReads.push(args.at(-1)); return ciRead; }
        calls.runChild.push({ cmd, args, env });
        if (args[0] === "api" && args[1] === "graphql" && args.some((a) => String(a).includes("reviewThreads"))) {
          return { stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: reviewThreads, pageInfo: { hasNextPage: false, endCursor: null } } } } } }), stderr: "", code: 0 };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          if (graphql instanceof Error) throw graphql;
          if ("code" in graphql) return { stderr: "", ...graphql };
          return { stdout: JSON.stringify({ data: { repository: { pullRequest: graphql } } }), stderr: "", code: 0 };
        }
        if (args[0] === "api" && String(args[1]).endsWith("/comments") && args.includes("--jq")) {
          return { stdout: dispositionComments.map((c) => JSON.stringify(c)).join("\n"), stderr: "", code: 0 };
        }
        if (baseRefName && String(args[1]).includes(`/compare/${baseRefName}...`)) {
          return { stdout: JSON.stringify({ status: "ahead", files: prOwnFiles.map((filename) => ({ filename, status: "modified" })) }), stderr: "", code: 0 };
        }
        if (args[0] === "pr" && args[1] === "view" && args.includes("baseRefName")) return { stdout: baseRefName, stderr: "", code: 0 };
        if (String(args[1]).includes("/compare/")) {
          if (compare.code) return { stdout: "", stderr: "compare failed", code: compare.code };
          if (compare.stdout !== undefined) return { stdout: compare.stdout, stderr: "", code: 0 };
          return { stdout: JSON.stringify({ status: compare.status ?? "ahead", files: (compareFiles ?? []).map((filename) => ({ filename, status: "modified" })) }), stderr: "", code: 0 };
        }
        // The gate-evidence read (a readable, empty stream); an unreadable one refuses (copilot_reviews_unreadable).
        if (args.includes("--slurp") && /\/(comments|reviews)\?per_page=100$/.test(String(args[args.length - 1]))) {
          return { stdout: "[[]]\n", stderr: "", code: 0 };
        }
        if (args[0] === "pr" && args[1] === "view" && args.includes("files")) {
          return prFilesCode ? { stdout: "", stderr: "files read failed", code: prFilesCode } : { stdout: prFiles.join("\n"), stderr: "", code: 0 };
        }
        if (args[0] === "pr" && args[1] === "merge") return { stdout: JSON.stringify({ sha: MERGE_COMMIT }), stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      },
      detectEvidence: async () => ({ ...evidence, currentHeadSha: evidenceHead }),
      fetchHeadDeclaredKeys: async () => [],
      fetchPrHead: () => {},
      postMergeComment: async (c) => { calls.comments.push(c); },
      isAncestor: () => true,
      mergeBase: () => MERGE_BASE,
      computePatchId: () => null,
      detectOriginSlug: () => "mfittko/dev-loops",
      evaluateAdrTripwire: async () => ({ outcome: "pass" }),
      readMergeDiff: () => "",
      checkOperatorPathCommits: () => null,
      detectInternalOnlyPr: async () => (prFilesCode ? { ok: false, error: "files read failed" } : { ok: true, internalOnly: detectorInternalOnly, files: prFiles }),
      readDevloopsSource: () => ({ ok: true, raw: null, path: ".devloops" }),
      loadConfig: async () => ({ config: { autonomy: { humanMergeOnly }, refinement: { maxCopilotRounds }, ...configExtra }, errors: [] }),
      cwd: process.cwd(),
      // Recording no-op post-merge steps: the real ones would fast-forward and
      // prune the checkout running the tests.
      postMergeSteps: {
        fastForward: async () => { calls.postMerge.push("fastForward"); return { status: "fast_forwarded" }; },
        worktreeCleanup: async () => { calls.postMerge.push("worktreeCleanup"); return { ok: true, removed: null, reason: "stub" }; },
        actions: async () => { calls.postMerge.push("actions"); return { ok: true, results: [] }; },
      },
    },
  };
  useMergeFake(built.runtime);
  return built;
}

test("parse: --human-approved-by is mandatory and login-validated", () => {
  assert.throws(() => parseMergePrCliArgs(["--repo", "o/r", "--pr", "5"]), /human-approved-by/);
  assert.throws(() => parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", ""]), /human-approved-by/);
  assert.throws(() => parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", "no good"]), /real GitHub login/);
  const ok = parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko"]);
  assert.equal(ok.humanApprovedBy, "mfittko");
  assert.equal(ok.method, "squash");
  assert.equal(ok.standingAuthorization, false);
  assert.equal(parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization"]).standingAuthorization, true);
  // An explicit disable is honored, not read as enabled (no presence-means-true fail-open).
  assert.equal(parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization=false"]).standingAuthorization, false);
  assert.equal(parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko", "--stable-release=0"]).stableRelease, false);
});

test("parse: --operator-focus-file takes a value and refuses an empty one", () => {
  const base = ["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko"];
  assert.equal(parseMergePrCliArgs(base).operatorFocusFile, undefined);
  assert.equal(parseMergePrCliArgs([...base, "--operator-focus-file", "tmp/focus.json"]).operatorFocusFile, "tmp/focus.json");
  assert.throws(() => parseMergePrCliArgs([...base, "--operator-focus-file", ""]), /Missing value for --operator-focus-file/);
  assert.throws(() => parseMergePrCliArgs([...base, "--operator-focus-file", "   "]), /Missing value for --operator-focus-file/);
  assert.throws(() => parseMergePrCliArgs([...base, "--operator-focus-file"]), /Missing value for --operator-focus-file/);
});

test("a missing or malformed operator focus file refuses before any merge write, also under --check, with the recovery", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "merge-focus-"));
  try {
    const malformed = path.join(dir, "bad.json");
    await writeFile(malformed, "{not json");
    for (const file of [path.join(dir, "missing.json"), malformed, path.join(dir, "focus $(x) it's.json")]) {
      for (const check of [false, true]) {
        const { runtime, calls } = makeRuntime();
        let threw = null;
        try { await mergePr(baseOptions({ operatorFocusFile: file, check }), runtime); } catch (e) { threw = e; }
        assert.match(threw?.message, /operator focus file/);
        assert.equal(threw.mergePrFailure.recovery, `run dev-loops-run --repo-root <checkout> cli/index.mjs gate check-operator-focus --operator-focus-file ${shellQuote(file)}, fix the file, then run merge-pr again`);
        assert.equal(mergeCalls(calls).length, 0);
        assert.equal(calls.ghJson.length, 0);
      }
    }
    const { runtime } = makeRuntime();
    const stderr = captureStream();
    assert.equal(await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko", "--operator-focus-file", malformed], { ...runtime, stderr }), 1);
    assert.match(JSON.parse(stderr.get().trim().split("\n").pop()).recovery, /gate check-operator-focus --operator-focus-file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const mergeCalls = (calls) => calls.runChild.filter((c) => c.args[0] === "pr" && c.args[1] === "merge");

test("merge and --check list the act items the focus file dropped, with the decision text", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "merge-focus-"));
  try {
    const file = path.join(dir, "focus.json");
    await writeFile(file, JSON.stringify({ items: [{ fingerprint: "F", decision: "reject: not real" }] }));
    for (const check of [false, true]) {
      const evidence = { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [] };
      // G has no focus item: the file changed between the two reads.
      const { runtime } = makeRuntime({ evidence: { ...evidence, droppedActFps: ["F", "G"] } });
      const result = await mergePr(baseOptions({ operatorFocusFile: file, check }), runtime);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.deepEqual(result.droppedActItems, [{ fingerprint: "F", decision: "reject: not real" }, { fingerprint: "G", decision: null }]);
      const bare = await mergePr(baseOptions({ check }), makeRuntime().runtime);
      assert.deepEqual(bare.droppedActItems, []);
      const noKey = await mergePr(baseOptions({ operatorFocusFile: file, check }), makeRuntime().runtime);
      assert.deepEqual(noKey.droppedActItems, []);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("adr_tripwire fails closed when the evaluator throws", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main" } });
  runtime.evaluateAdrTripwire = () => { throw new Error("git exploded"); };
  await assert.rejects(() => mergePr(baseOptions(), runtime), /adr_tripwire \(.*unevaluable.*git exploded/);
  assert.equal(mergeCalls(calls).length, 0);
});

// ADR 3892, merge-preconditions.md item 17 (deferral_target_closing): a closing issue that holds a trusted deferral comment from this PR refuses the merge.
const DEFERRAL_COMMENT = (pr = 5) => `<!-- dev-loops:deferred-summary -->\nGate findings deferred from https://github.com/mfittko/dev-loops/pull/${pr} (recorded as a comment; no issue is created for a deferred finding):\n\n- \`1111111111111111\` **low** (\`naming\`): casing nit`;
const TRUSTED = (body) => ({ body, author_association: "OWNER", user: { login: "mfittko", type: "User" } });
// ADR 4122: only a PR body with a Non-goals reopen line naming the issue (a non-last slice) refuses.
const REOPEN_2425 = "## Non-goals\n\n- Reopens #2425 for the next slice.\n\n";
const CLOSES_2425 = [{ number: 2425, repository: { name: "dev-loops", owner: { login: "mfittko" } } }];
function deferralTarget({ body, closing = CLOSES_2425, issueComments = [TRUSTED(DEFERRAL_COMMENT())], prView = {} }) {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body, closingIssuesReferences: closing, ...prView } });
  const base = runtime.ghJson;
  runtime.ghJson = async (args) => (args.join(" ").includes("issues/2425/comments") ? issueComments : base(args));
  return { runtime, calls };
}

test("deferral_target_closing refuses a body that closes the issue holding this PR's deferral comment, naming the source and the recovery", async () => {
  const { runtime, calls } = deferralTarget({ body: `${REOPEN_2425}Closes #2425` });
  const error = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.match(error.message, /deferral_target_closing \(issue 2425 still closes with this PR and holds a deferral comment from it \(source: the PR body\); recovery: replace the closing reference with "Refs #2425 \[slice: <id>\]" through edit-pr\.mjs, then run merge-pr again\)/);
  assert.equal(error.mergePrFailure.failures[0].precondition, "deferral_target_closing");
  assert.match(error.mergePrFailure.recovery, /^replace the closing reference/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("deferral_target_closing refuses a manual issue link and names its recovery", async () => {
  const { runtime, calls } = deferralTarget({ body: `${REOPEN_2425}Refs #2425 [slice: s1]` });
  const error = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.match(error.message, /deferral_target_closing \(issue 2425 .*\(source: a manual issue link\); recovery: remove the manual issue link, then run merge-pr again\)/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("deferral_target_closing passes a plain Refs slice body with a manual issue link (no reopen line, so the last slice)", async () => {
  const { runtime } = deferralTarget({ body: "Refs #2425 [slice: s1]" });
  assert.equal((await mergePr(baseOptions(), runtime)).merged, true);
});

test("deferral_target_closing passes a Refs slice body, a deferral comment from another PR and one from an untrusted author", async () => {
  const slice = deferralTarget({ body: `${REOPEN_2425}Refs #2425 [slice: s1]`, closing: [] });
  assert.equal((await mergePr(baseOptions(), slice.runtime)).merged, true);
  const otherPr = deferralTarget({ body: `${REOPEN_2425}Closes #2425`, issueComments: [TRUSTED(DEFERRAL_COMMENT(6))] });
  assert.equal((await mergePr(baseOptions(), otherPr.runtime)).merged, true);
  const stranger = deferralTarget({ body: `${REOPEN_2425}Closes #2425`, issueComments: [{ body: DEFERRAL_COMMENT(), author_association: "NONE", user: { login: "stranger", type: "User" } }] });
  assert.equal((await mergePr(baseOptions(), stranger.runtime)).merged, true);
});

test("deferral_target_closing passes a last slice (no reopen line names the issue) that closes the issue holding this PR's deferral comment, and --check lists no failure for it", async () => {
  for (const body of ["Closes #2425", "## Non-goals\n\n- Reopens #2426 for the next slice.\n\nCloses #2425"]) {
    const last = deferralTarget({ body });
    assert.equal((await mergePr(baseOptions(), last.runtime)).merged, true, body);
    const checked = await mergePr(baseOptions({ check: true }), deferralTarget({ body }).runtime);
    assert.equal((checked.failures ?? []).some((f) => f.precondition === "deferral_target_closing"), false, body);
  }
});

test("a same-head rerun on an already merged PR refuses before any post-merge step, so no second deferral record is posted", async () => {
  const { runtime, calls } = deferralTarget({ body: "Closes #2425", prView: { state: "MERGED", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" } });
  runtime.postMergeSteps.deferralFollowUp = async () => { calls.postMerge.push("deferralFollowUp"); return { ok: true }; };
  await assert.rejects(() => mergePr(baseOptions(), runtime), /mergeable/);
  assert.equal(mergeCalls(calls).length, 0);
  assert.deepEqual(calls.postMerge, []);
  assert.equal(calls.runChild.some((c) => c.args[0] === "issue" && c.args[1] === "comment"), false);
});

test("deferral_target_closing: --check lists it with the other failures", async () => {
  const { runtime, calls } = deferralTarget({ body: `${REOPEN_2425}Closes #2425`, prView: { mergeable: "CONFLICTING" } });
  const result = await mergePr(baseOptions({ check: true }), runtime);
  assert.equal(result.ok, false);
  const names = result.failures.map((f) => f.precondition);
  assert.ok(names.includes("deferral_target_closing"), names.join(","));
  assert.ok(names.length > 1, "the other failures are listed too");
  assert.equal(mergeCalls(calls).length, 0);
});

// Assembled at runtime so this file's own diff carries no whole credential.
const SCAN_TOKEN = ["ghp_", "E".repeat(34), "f5"].join("");
const secretDiff = (line) => ["diff --git a/cfg.sh b/cfg.sh", "--- /dev/null", "+++ b/cfg.sh", "@@ -0,0 +1,2 @@", "+clean", `+${line}`].join("\n");

test("secret_scan refuses a credential that origin/<base>...<head> adds, naming file, line, rule and both exits", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const read = [];
  runtime.readMergeDiff = (opts) => { read.push({ base: opts.base, head: opts.head }); return secretDiff(`T="${SCAN_TOKEN}"`); };
  const error = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.match(error.message, /secret_scan \(secret scan hit in origin\/main\.\.\..*cfg\.sh:2 @secretlint\/secretlint-rule-github/);
  assert.match(error.message, /remove the credential and rotate it, or add a same-line "secret-scan:allow <reason>" marker/);
  assert.equal(error.mergePrFailure.failures[0].precondition, "secret_scan");
  assert.ok(!JSON.stringify(error.mergePrFailure).includes(SCAN_TOKEN) && !error.message.includes(SCAN_TOKEN));
  assert.deepEqual(read, [{ base: "origin/main", head: HEAD }]);
  assert.equal(mergeCalls(calls).length, 0);
});

test("secret_scan refuses a library hit with no mappable line, even beside an allow marker, and renders it as line unknown", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  // The only added line carries a valid allow marker; the library hit has no loc, so no marker can apply.
  runtime.readMergeDiff = () => secretDiff("T=1 # secret-scan:allow public fixture");
  const specifier = "../../packages/core/node_modules/@secretlint/core/module/index.js";
  const secretlint = await import(specifier);
  const real = secretlint.lintSource;
  mock.module(specifier, () => ({ ...secretlint, lintSource: async () => ({ messages: [{ ruleId: "@secretlint/secretlint-rule-github", messageId: "GITHUB_TOKEN" }] }) }));
  try {
    const error = await mergePr(baseOptions(), runtime).catch((e) => e);
    assert.match(error.message, /secret_scan \(secret scan hit in origin\/main\.\.\..*cfg\.sh:line unknown @secretlint\/secretlint-rule-github/);
    assert.ok(!error.message.includes("null"));
    assert.equal(mergeCalls(calls).length, 0);
  } finally {
    mock.module(specifier, () => ({ ...secretlint, lintSource: real }));
  }
});

test("secret_scan fails closed when the scan itself throws", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  runtime.readMergeDiff = () => 42; // a non-string makes scanDiffText throw
  await assert.rejects(() => mergePr(baseOptions(), runtime), /secret_scan \(the secret scan could not run: [\s\S]*remove the credential and rotate it, or add a same-line "secret-scan:allow <reason>" marker/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("defaultReadMergeDiff reads base...head from real git, including a NUL-bearing file, and the scan reports it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "merge-diff-"));
  try {
    runGitFixture(dir, ["init", "-q", "-b", "main"]);
    runGitFixture(dir, ["config", "user.email", "test@example.com"]);
    runGitFixture(dir, ["config", "user.name", "Test"]);
    runGitFixture(dir, ["commit", "-q", "--allow-empty", "-m", "base"]);
    runGitFixture(dir, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(dir, "s.txt"), `x\0y\nT="${SCAN_TOKEN}"\n`);
    runGitFixture(dir, ["add", "s.txt"]);
    runGitFixture(dir, ["commit", "-q", "-m", "head"]);
    const head = runGitFixture(dir, ["rev-parse", "HEAD"]);
    const result = await scanDiffText(defaultReadMergeDiff({ base: "main", head, repoRoot: dir }));
    assert.equal(result.ok, false);
    assert.ok(result.findings.some((f) => f.file === "s.txt"), JSON.stringify(result.findings));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("secret_scan passes a clean diff and an allow-marked public value, and the merge proceeds", async () => {
  for (const diff of ["", secretDiff(`T="${SCAN_TOKEN}" # secret-scan:allow public fixture`)]) {
    const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
    runtime.readMergeDiff = () => diff;
    assert.equal((await mergePr(baseOptions(), runtime)).merged, true);
    assert.equal(mergeCalls(calls).length, 1);
  }
});

test("--check reports a secret_scan hit with the other failures", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  runtime.readMergeDiff = () => secretDiff(`T="${SCAN_TOKEN}"`);
  const result = await mergePr({ ...baseOptions(), check: true }, runtime);
  assert.equal(result.ok, false);
  assert.match(result.failures.find((f) => f.precondition === "secret_scan").reason, /cfg\.sh:2/);
});

test("usage text lists secret_scan among the preconditions", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join(""), /adr_tripwire,\s+secret_scan,/);
});

const OPERATOR_PATH_RECOVERY = "ask the hook diff question, then run the merge wrapper again";
const OPERATOR_PATH_REFUSAL = { reason: `operator-owned paths in origin/main...${HEAD}: ".claude/hooks/a.mjs"`, recovery: OPERATOR_PATH_RECOVERY };

for (const check of [false, true]) {
  test(`operator_path_commit gets the repository, PR and approval facts ${check ? "under --check" : "in a real run"}`, async () => {
    const review = { user: { login: "someone", type: "User" }, state: "COMMENTED", commit_id: HEAD, body: "seen", submitted_at: "2026-01-01T00:00:00Z" };
    const comment = { user: { login: "mfittko", type: "User" }, body: "operator note" };
    const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" }, reviews: [review], comments: [comment] });
    const seen = [];
    runtime.computePatchId = () => "c".repeat(40);
    runtime.checkOperatorPathCommits = (opts) => { seen.push(opts); return null; };
    await mergePr(baseOptions({ check }), runtime);
    const [{ repo, pr, env, approval }] = seen;
    assert.deepEqual([repo, pr, env], ["mfittko/dev-loops", 5, runtime.env]);
    assert.equal(approval.approvedBy, baseOptions().humanApprovedBy);
    assert.deepEqual(Object.keys(approval).sort(), ["approvedBy", "comments", "currentPatchId", "reviews"]);
    assert.equal(approval.currentPatchId, "c".repeat(40));
    assert.deepEqual(approval.reviews.map((r) => r.body), ["seen"]);
    assert.deepEqual(approval.comments.map((c) => c.body), ["operator note"]);
  });
}

test("without the hook key --standing-authorization alone does not satisfy the real operator_path_commit check", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "merge-operator-path-"));
  try {
    const git = (...args) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "t");
    git("config", "user.email", "t@example.com");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(path.join(dir, ".claude/hooks"), { recursive: true });
    writeFileSync(path.join(dir, ".claude/hooks/a.mjs"), "x\n");
    git("add", "-A");
    git("commit", "-q", "-m", "hook");
    const head = git("rev-parse", "HEAD");
    const run = (comments) => {
      const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b", headRefOid: head }, evidenceHead: head, comments });
      delete runtime.checkOperatorPathCommits;
      runtime.cwd = dir;
      return { calls, result: mergePr(baseOptions(), runtime) };
    };
    const refused = run([]);
    const error = await refused.result.then(() => null, (e) => e);
    assert.equal(error.mergePrFailure.failures[0].precondition, "operator_path_commit");
    assert.match(error.mergePrFailure.recovery, /a standing authorization does not/);
    assert.equal(mergeCalls(refused.calls).length, 0);
    assert.equal((await run([{ user: { login: "mfittko", type: "User" }, body: `approve merge ${head}` }]).result).merged, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--check usage text says it can write the hook diff file", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join(""), /writes only the hook diff file\s+of operator_path_commit under tmp\/hook-diffs\//);
});

test("operator_path_commit refuses the merge after the secret scan, with the check's commit and top-level recovery", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const seen = [];
  runtime.readMergeDiff = () => { seen.push("secret_scan"); return ""; };
  runtime.checkOperatorPathCommits = (opts) => { seen.push({ base: opts.base, head: opts.head }); return OPERATOR_PATH_REFUSAL; };
  const error = await mergePr(baseOptions(), runtime).then(() => null, (e) => e);
  assert.match(error.message, /operator_path_commit/);
  assert.equal(error.mergePrFailure.failures[0].precondition, "operator_path_commit");
  assert.ok(error.mergePrFailure.failures[0].reason.includes(".claude/hooks/a.mjs"));
  assert.equal(error.mergePrFailure.recovery, OPERATOR_PATH_RECOVERY);
  assert.deepEqual(seen, ["secret_scan", { base: "origin/main", head: HEAD }]);
  assert.equal(mergeCalls(calls).length, 0);
});

test("operator_path_commit lets the merge proceed when the check passes", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const seen = [];
  runtime.checkOperatorPathCommits = (opts) => { seen.push(opts.head); return null; };
  assert.equal((await mergePr(baseOptions({ stableRelease: false }), runtime)).merged, true);
  assert.deepEqual(seen, [HEAD]);
  assert.equal(mergeCalls(calls).length, 1);
});

test("--check reports operator_path_commit, ending in the recovery, with the other failures and exits 0", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  runtime.readMergeDiff = () => secretDiff(`T="${SCAN_TOKEN}"`);
  runtime.checkOperatorPathCommits = () => OPERATOR_PATH_REFUSAL;
  const stdout = captureStream();
  assert.equal(await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--check"], { ...runtime, stdout }), 0);
  const { failures } = JSON.parse(stdout.get());
  assert.ok(failures.some((f) => f.precondition === "secret_scan"));
  assert.ok(failures.find((f) => f.precondition === "operator_path_commit").reason.endsWith(OPERATOR_PATH_RECOVERY));
});

test("usage text lists operator_path_commit among the preconditions", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join(""), /secret_scan,\s+operator_path_commit,/);
});

test("usage text names the orchestrator as the only actor of --check", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join(""), /Only the orchestrator runs it\./);
});

test("the merge fetches the base and PR head once and the tripwire evaluates origin/<base> at the PR head", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const fetched = [];
  const evaluated = [];
  runtime.fetchPrHead = (opts) => { fetched.push({ pr: opts.pr, baseRefName: opts.baseRefName }); };
  runtime.evaluateAdrTripwire = async (opts) => { evaluated.push({ base: opts.base, head: opts.head }); return { outcome: "pass" }; };
  await mergePr(baseOptions(), runtime);
  assert.deepEqual(fetched, [{ pr: 5, baseRefName: "main" }]);
  assert.deepEqual(evaluated, [{ base: "origin/main", head: HEAD }]);
});

test("an empty or blank PR base branch refuses with configError before any base .devloops read", async () => {
  for (const baseRefName of ["", "  "]) {
    const { runtime, calls } = makeRuntime({ prView: { baseRefName } });
    let read = false;
    runtime.readDevloopsSource = () => { read = true; return { ok: true, raw: null, path: ".devloops" }; };
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.equal(threw?.mergePrFailure.configError, true);
    assert.match(threw.message, /the PR base branch is unreadable/);
    assert.equal(read, false);
    assert.equal(mergeCalls(calls).length, 0);
  }
});

test("base_not_integrated refuses when the checkout origin is not --repo or unreadable", async () => {
  for (const slug of ["someone/fork", null]) {
    const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main" } });
    runtime.detectOriginSlug = () => slug;
    let fetched = false;
    runtime.fetchPrHead = () => { fetched = true; };
    await assert.rejects(() => mergePr(baseOptions(), runtime), /base_not_integrated \(.*checkout origin/);
    assert.equal(fetched, false);
    assert.equal(mergeCalls(calls).length, 0);
  }
});

test("a config load/validation error fails closed (cannot verify humanMergeOnly or standing auth)", async () => {
  const { runtime, calls } = makeRuntime();
  runtime.loadConfig = async () => ({ config: null, errors: [{ message: "malformed .devloops" }] });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.equal(threw.mergePrFailure.configError, true);
  assert.equal(calls.runChild.length, 0, "no merge when config is unverifiable");
});

// The head checkout's own config (the stubbed disk read) relaxes the policy; the base source holds the real one.
function baseConfigRuntime(baseConfig, overrides) {
  const made = makeRuntime(overrides);
  const refs = [];
  // The stable-release detection reads root files through the same reader, at the head too.
  made.runtime.readDevloopsSource = (_root, ref, file = ".devloops") => { if (file.includes("dev")) refs.push(ref); return { ok: true, raw: JSON.stringify(baseConfig), path: ".devloops.json" }; };
  const headConfig = { autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 0 } };
  made.runtime.loadConfig = async ({ devloopsOverride }) => ({ config: devloopsOverride ? JSON.parse(devloopsOverride.raw) : headConfig, errors: [] });
  return { ...made, refs };
}

// Root files per ref: the merge base, the base tip, and any other ref as the head. A missing key is an absent file.
function releaseRuntime(base, head, tip = base, overrides) {
  const made = makeRuntime(overrides);
  made.runtime.readDevloopsSource = (_root, ref, file = ".devloops") => ({ ok: true, raw: ({ [MERGE_BASE]: base, "origin/main": tip }[ref] ?? head)[file] ?? null, path: file });
  return made;
}
const rootFiles = (version, entries = "- a") => ({ "package.json": JSON.stringify({ version }), "CHANGELOG.md": `# Changelog\n\n## 1.3.0\n\n${entries}\n` });
const checkOf = async (runtime, argv = ["--standing-authorization"]) => {
  const stdout = captureStream();
  assert.equal(await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--check", ...argv], { ...runtime, stdout }), 0);
  return JSON.parse(stdout.get());
};

for (const [name, base, head, mergeClass] of [
  ["a prerelease to stable version bump", rootFiles("1.4.0-pre.2"), rootFiles("1.4.0"), "escalated"],
  ["new entries under an unchanged stable version", rootFiles("1.3.0"), rootFiles("1.3.0", "- a\n- b"), "escalated"],
  ["a stable to prerelease bump", rootFiles("1.3.0"), rootFiles("1.4.0-pre.1"), "drain"],
  ["a changes/ fragment alone", rootFiles("1.3.0"), { ...rootFiles("1.3.0"), "changes/x.md": "- x" }, "drain"],
  ["no root package.json", { "CHANGELOG.md": "## 1.3.0\n\n- a\n" }, { "CHANGELOG.md": "## 1.3.0\n\n- b\n" }, "drain"],
  ["no root CHANGELOG.md", { "package.json": '{"version":"1.3.0"}' }, { "package.json": '{"version":"1.3.0"}' }, "drain"],
  ["a package.json without a version", { "package.json": "{}" }, { "package.json": "{}" }, "drain"],
  ["a package.json absent only at the base", { "CHANGELOG.md": "## 1.0.0\n\n- a\n" }, { "package.json": '{"version":"1.0.0"}', "CHANGELOG.md": "## 1.0.0\n\n- a\n" }, "drain"],
  ["a package.json version absent only at the base", { "package.json": "{}" }, rootFiles("1.0.0"), "drain"],
  ["a CHANGELOG.md absent only at the base", { "package.json": '{"version":"1.3.0"}' }, rootFiles("1.3.0"), "drain"],
  ["a stable bump with build metadata that holds a hyphen", rootFiles("1.3.0"), rootFiles("1.4.0+build-7"), "escalated"],
  ["new entries under a heading for a v-prefixed version", rootFiles("v1.3.0"), rootFiles("v1.3.0", "- a\n- b"), "escalated"],
  ["invalid package.json JSON", rootFiles("1.3.0"), { ...rootFiles("1.3.0"), "package.json": "{" }, "escalated"],
]) {
  test(`without --stable-release, ${name} gives merge class ${mergeClass}`, async () => {
    const result = await checkOf(releaseRuntime(base, head).runtime);
    assert.equal(result.mergeClass, mergeClass);
    // A standing authorization satisfies the drain class only.
    assert.equal(result.failures.some((f) => f.precondition === "merge_approval"), mergeClass === "escalated");
  });
}

test("a failed root file read raises the merge class to escalated", async () => {
  const { runtime } = makeRuntime();
  runtime.readDevloopsSource = (_root, _ref, file) => (file === "CHANGELOG.md" ? { ok: false } : { ok: true, raw: null, path: ".devloops" });
  assert.equal((await checkOf(runtime)).mergeClass, "escalated");
});

test("a detected stable release keeps merge class escalated when the size outcome is missing", async () => {
  const evidence = { ok: true, sizeOutcome: null, touchesT1: false, failures: [] };
  const { runtime } = releaseRuntime(rootFiles("1.4.0-pre.2"), rootFiles("1.4.0"), undefined, { evidence });
  const result = await checkOf(runtime);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.sizeClass, null);
});

test("--stable-release alone still gives merge class escalated", async () => {
  const { runtime } = releaseRuntime({}, {});
  assert.equal((await checkOf(runtime, ["--standing-authorization", "--stable-release"])).mergeClass, "escalated");
});

test("a PR that is only behind its base fails base_not_integrated alone, in --check and before a merge", async () => {
  const behind = () => {
    const made = makeRuntime({ prView: { mergeStateStatus: "BEHIND", body: "b" } });
    made.runtime.isAncestor = () => false;
    return made;
  };
  assert.deepEqual((await checkOf(behind().runtime)).failures.map((f) => f.precondition), ["base_not_integrated"]);
  const { runtime, calls } = behind();
  await assert.rejects(() => mergePr(baseOptions(), runtime), /base_not_integrated/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("a base tip that moved past a stable version does not escalate a PR that lacks the base", async () => {
  const { runtime } = releaseRuntime(rootFiles("1.3.0"), rootFiles("1.3.0"), rootFiles("1.4.0-pre.1", "- a\n- b"));
  runtime.isAncestor = () => false;
  const result = await checkOf(runtime);
  assert.deepEqual(result.failures.map((f) => f.precondition), ["base_not_integrated"]);
});

test("a failed merge-base raises the merge class to escalated", async () => {
  const { runtime } = releaseRuntime(rootFiles("1.3.0"), rootFiles("1.3.0"));
  runtime.mergeBase = () => { throw new Error("no merge base"); };
  assert.equal((await checkOf(runtime)).mergeClass, "escalated");
});

test("the default merge-base read compares the head with the branch point, not the moved base tip", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "merge-base-release-"));
  const git = (...args) => runGitFixture(dir, args);
  const commit = async (version) => {
    await writeFile(path.join(dir, "package.json"), JSON.stringify({ version }));
    git("add", "package.json");
    git("commit", "-qm", version, "--allow-empty");
    return git("rev-parse", "HEAD");
  };
  try {
    initGitFixture(dir, { commit: null });
    const branchPoint = await commit("1.3.0");
    const tip = await commit("1.4.0-pre.1");
    git("checkout", "-q", branchPoint);
    const head = await commit("1.3.0");
    assert.equal(detectStableRelease({ repoRoot: dir, base: tip, head, readSource: readHeadDevloopsSource }), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("merge reads the base .devloops, so a head that sets maxCopilotRounds 0 still needs the Copilot review", async () => {
  const { runtime, refs } = baseConfigRuntime({ autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 3 } });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.deepEqual(threw?.mergePrFailure.failures?.map((f) => f.precondition), ["copilot_convergence"]);
  assert.notEqual(threw.mergePrFailure.copilotDisposition, "copilot_gate_disabled");
  assert.deepEqual([...new Set(refs)], ["origin/main"]);
});

test("the last base .devloops read follows the base fetch", async () => {
  const { runtime } = baseConfigRuntime({ autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 3 } });
  const order = [];
  const baseRead = runtime.readDevloopsSource;
  // Only the config reads count; the stable-release detection reads through the same reader.
  runtime.readDevloopsSource = (...args) => { if ((args[2] ?? ".devloops").includes("dev")) order.push("read"); return baseRead(...args); };
  runtime.fetchPrHead = () => { order.push("fetch"); };
  try { await mergePr(baseOptions(), runtime); } catch { /* the Copilot refusal is expected; only the call order matters */ }
  assert.ok(order.includes("fetch"));
  assert.ok(order.lastIndexOf("read") > order.indexOf("fetch"));
});

test("a head that clears autonomy.humanMergeOnly over a base value of true still refuses the merge", async () => {
  const { runtime, calls } = baseConfigRuntime({ autonomy: { humanMergeOnly: true } });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.equal(threw?.mergePrFailure.humanMergeOnly, true);
  assert.equal(mergeCalls(calls).length, 0);
});

test("an unreadable base .devloops refuses with configError and names the fetch recovery", async () => {
  const { runtime, calls } = makeRuntime();
  runtime.readDevloopsSource = () => ({ ok: false });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.equal(threw?.mergePrFailure.configError, true);
  assert.match(threw.message, /git fetch origin main/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("merge reads the base defaults layer, so a disk maxCopilotRounds 0 still needs the Copilot review", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "merge-base-defaults-"));
  try {
    await mkdir(path.join(dir, ".pi", "dev-loop"), { recursive: true });
    await writeFile(path.join(dir, ".pi", "dev-loop", "defaults.yaml"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\n");
    const { runtime } = makeRuntime({ detectorInternalOnly: false });
    runtime.loadConfig = (options) => loadDevLoopConfig({ ...options, repoRoot: dir });
    // The shipped defaults are human-merge-only; the base .devloops clears that, and the base has no defaults or root release file.
    runtime.readDevloopsSource = (_root, _ref, baseName) => (baseName !== undefined
      ? { ok: true, raw: null, path: baseName }
      : { ok: true, raw: "version: 1\nautonomy:\n  humanMergeOnly: false\n", path: ".devloops.yaml" });
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.deepEqual(threw?.mergePrFailure.failures?.map((f) => f.precondition), ["copilot_convergence"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unreadable base defaults file refuses with configError and the fetch recovery", async () => {
  const { runtime, calls } = makeRuntime();
  runtime.readDevloopsSource = (_root, _ref, baseName) => (baseName === ".pi/dev-loop/defaults" ? { ok: false } : { ok: true, raw: null, path: ".devloops" });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.equal(threw?.mergePrFailure.configError, true);
  assert.equal(threw.mergePrFailure.recovery, "git fetch origin main");
  assert.match(threw.message, /\.pi\/dev-loop\/defaults/);
  assert.equal(mergeCalls(calls).length, 0);
});

test("fully-satisfied standing-authorized drain merge succeeds, stamps the approver, head-pins the merge", async () => {
  const { runtime, calls } = makeRuntime();
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.mergeCommit, MERGE_COMMIT);
  assert.equal(result.approvedBy, "mfittko");
  assert.equal(result.mergeClass, "drain");
  assert.equal(result.approvalVia, "standing_authorization");
  assert.equal(result.method, "squash");
  // exactly one lifecycle mutation, and it is the base merge — never a tag/publish.
  assert.equal(calls.runChild.length, 1);
  assert.deepEqual(calls.runChild[0].args, ["pr", "merge", "5", "--repo", "mfittko/dev-loops", "--squash", "--match-head-commit", HEAD]);
  assert.ok(!calls.runChild.some((c) => c.args.join(" ").match(/release|publish|tag/)));
});

test("a current-head Copilot 🟡 non-approval refuses via copilot_convergence (proves the review body reaches the gate)", async () => {
  const { runtime, calls } = makeRuntime({
    reviews: [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: HEAD, body: "### 🟡 Changes recommended\n\nfix the off-by-one." }],
  });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a current-head 🟡 must refuse");
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "copilot_convergence"), JSON.stringify(threw.mergePrFailure.failures));
  assert.equal(threw.mergePrFailure.copilotConvergenceState, "current_head_findings");
  assert.equal(threw.mergePrFailure.copilotDisposition, "changes_recommended");
  assert.equal(calls.runChild.length, 0, "no merge on a current-head 🟡");
});

test("a current-head Copilot 🟢 merges and records the disposition for audit", async () => {
  const { runtime } = makeRuntime({
    reviews: [{ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: HEAD, body: "### 🟢 Approval recommended\n\nlooks good." }],
  });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.copilotConvergenceState, "current_head_clean");
  assert.equal(result.copilotDisposition, "clean");
});

const OLD_HEAD = "0".repeat(40);
const copilotAt = (commit, body, submittedAt) => ({ user: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", commit_id: commit, body, submitted_at: submittedAt });

// Latest review wins: a clean current-head review does not hold against a
// LATER Copilot review on an older commit that is not converged.
const laterOnOlder = (body) => [
  { ...copilotAt(HEAD, "### 🟢 Approval recommended", "2026-01-02T00:00:00Z"), node_id: "PRR_head" },
  { ...copilotAt(OLD_HEAD, body, "2026-01-03T00:00:00Z"), node_id: "PRR_later" },
];

test("converged-once: a later body-only 🟡 review on an older commit refuses despite a clean current-head review", async () => {
  const { runtime, calls } = makeRuntime({ maxCopilotRounds: 5, reviews: laterOnOlder("### 🟡 Changes recommended\n\nfix it.") });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a later non-converged review must refuse");
  const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "copilot_convergence");
  assert.ok(failure, JSON.stringify(threw.mergePrFailure.failures));
  assert.match(failure.reason, /later Copilot review PRR_later on an earlier commit \(0{40}\) is not converged and supersedes the current-head review: the prior Copilot review is body-only/);
  assert.equal(calls.runChild.filter((c) => c.args[0] === "pr" && c.args[1] === "merge").length, 0);
});

test("converged-once: a later clean review on an older commit keeps the clean current-head merge", async () => {
  const { runtime } = makeRuntime({ maxCopilotRounds: 5, reviews: laterOnOlder("### 🟢 Approval recommended") });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.equal(result.copilotConvergenceState, "current_head_clean");
});

test("converged-once: a later clean review on an older commit refuses while a Copilot review is outstanding on the current head", async () => {
  const pending = { user: { login: "copilot-pull-request-reviewer[bot]" }, state: "PENDING", commit_id: HEAD, body: "", submitted_at: null };
  for (const [label, extra] of [
    ["Copilot requested", { requestedReviewers: { users: [{ login: "Copilot" }], teams: [] } }],
    ["pending current-head review", { reviews: [...laterOnOlder("### 🟢 Approval recommended"), pending] }],
    ["requested-reviewers read failure", { requestedReviewers: new Error("gh failed") }],
  ]) {
    const { runtime, calls } = makeRuntime({ maxCopilotRounds: 5, reviews: laterOnOlder("### 🟢 Approval recommended"), ...extra });
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.ok(threw, `${label}: an outstanding current-head request must refuse`);
    const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "copilot_convergence");
    assert.ok(failure, `${label}: ${JSON.stringify(threw.mergePrFailure.failures)}`);
    assert.match(failure.reason, /Copilot review is outstanding on the current head/);
    assert.equal(calls.runChild.filter((c) => c.args[0] === "pr" && c.args[1] === "merge").length, 0);
  }
});

test("no current-head Copilot review with the Copilot gate disabled merges via copilot_gate_disabled", async () => {
  const { runtime } = makeRuntime({ maxCopilotRounds: 0 });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "copilot_gate_disabled");
});

test("no current-head Copilot review at the round cap merges via round_cap_clean_fallback", async () => {
  const { runtime, calls } = makeRuntime({
    maxCopilotRounds: 2,
    reviews: [copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z"), copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-02T00:00:00Z")],
  });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "round_cap_clean_fallback");
  assert.ok(!calls.runChild.some((c) => String(c.args[1]).includes("/compare/")), "no compare call");
  assert.equal(calls.runChild.filter((c) => c.args[0] === "pr" && c.args[1] === "merge").length, 1);
});

test("no current-head Copilot review with an unobservable-request record merges via copilot_unavailable", async () => {
  const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "merge-unobservable-"));
  const pr = { repo: "mfittko/dev-loops", pr: 5 };
  for (let i = 0; i < 2; i += 1) {
    await recordUnobservableRequest({ ...pr, headSha: HEAD }, { checkpointDir });
  }
  const { runtime } = makeRuntime({ maxCopilotRounds: 3 });
  const result = await mergePr(baseOptions(), { ...runtime, checkpointDir });
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "copilot_unavailable");
});

test("an unobservable-request record refuses via copilot_convergence below the threshold, on another head, or while a Copilot review is outstanding", async () => {
  const pr = { repo: "mfittko/dev-loops", pr: 5 };
  const record = async (headSha, rounds) => {
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), "merge-unobservable-refuse-"));
    for (let i = 0; i < rounds; i += 1) {
      await recordUnobservableRequest({ ...pr, headSha }, { checkpointDir });
    }
    return checkpointDir;
  };
  const pending = { user: { login: "copilot-pull-request-reviewer[bot]" }, state: "PENDING", commit_id: HEAD, body: "", submitted_at: null };
  for (const [label, rounds, headSha, extra] of [
    ["below the threshold", 1, HEAD, {}],
    ["a record for another head", 2, OLD_HEAD, {}],
    ["a requested Copilot reviewer", 2, HEAD, { requestedReviewers: { users: [{ login: "Copilot" }], teams: [] } }],
    ["a pending current-head Copilot review", 2, HEAD, { reviews: [pending] }],
  ]) {
    const checkpointDir = await record(headSha, rounds);
    const { runtime, calls } = makeRuntime({ maxCopilotRounds: 3, ...extra });
    let threw = null;
    try { await mergePr(baseOptions(), { ...runtime, checkpointDir }); } catch (e) { threw = e; }
    assert.ok(threw, `${label}: must refuse`);
    assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"], label);
    assert.equal(calls.runChild.filter((c) => c.args[0] === "pr" && c.args[1] === "merge").length, 0, label);
  }
});

test("no current-head Copilot review and no sanctioned disposition refuses via copilot_convergence", async () => {
  for (const [label, overrides] of [
    ["stale findings below the cap", { maxCopilotRounds: 3, reviews: [copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z")] }],
    ["never reviewed with the gate enabled", { maxCopilotRounds: 3 }],
  ]) {
    const { runtime, calls } = makeRuntime(overrides);
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.ok(threw, `${label}: must refuse`);
    assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"], label);
    assert.equal(threw.mergePrFailure.copilotConvergenceState, "no_current_head_review", label);
    assert.equal(threw.mergePrFailure.copilotDisposition, null, label);
    assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), `${label}: no merge`);
  }
});

async function expectCopilotRefusal(label, overrides, options = {}) {
  const { runtime, calls } = makeRuntime(overrides);
  let threw = null;
  try { await mergePr(baseOptions(options), runtime); } catch (e) { threw = e; }
  assert.ok(threw, `${label}: must refuse`);
  assert.deepEqual(threw.mergePrFailure.failures?.map((f) => f.precondition), ["copilot_convergence"], label);
  assert.equal(threw.mergePrFailure.copilotDisposition, null, label);
  assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), `${label}: no merge`);
  return threw;
}

// Internal-only patterns pinned through the runtime config, so the verdict does
// not depend on the host checkout's .devloops.
const INTERNAL_ONLY = { maxCopilotRounds: 3, configExtra: { internalPathPatterns: ["^tools/", "^notes/"] } };

test("an internal-only PR with the Copilot gate enabled merges via copilot_gate_disabled", async () => {
  const { runtime } = makeRuntime({ ...INTERNAL_ONLY, prFiles: ["tools/x.mjs", "notes/guide.md"] });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "copilot_gate_disabled");
});

test("an internal-only detection failure, a non-matching file, or no configured patterns fails closed", async () => {
  await expectCopilotRefusal("detection failure", { ...INTERNAL_ONLY, prFiles: ["tools/x.mjs"], prFilesCode: 1 });
  await expectCopilotRefusal("file outside the configured patterns", { ...INTERNAL_ONLY, prFiles: ["tools/x.mjs", "scripts/x.mjs"] });
  await expectCopilotRefusal("no configured patterns", { maxCopilotRounds: 3, prFiles: ["tools/x.mjs"] });
  // A settings load error of the detector reaches the refusal with its file and repair.
  const { runtime } = makeRuntime({ ...INTERNAL_ONLY, prFiles: ["tools/x.mjs"] });
  runtime.detectInternalOnlyPr = async () => { throw Object.assign(new Error("config_load_failed: .devloops: broken. Fix it."), { code: "config_load_failed" }); };
  let broken = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { broken = e; }
  assert.match(reasonOf(broken), /config_load_failed: \.devloops: broken\. Fix it\./);
});

test("merge-pr refuses copilot_gate_disabled when its patterns match but the detector says not internal-only", async () => {
  await expectCopilotRefusal("detector and merged patterns disagree", { ...INTERNAL_ONLY, prFiles: ["tools/x.mjs"], detectorInternalOnly: false });
});

const reasonOf = (threw) => threw.mergePrFailure.failures.find((f) => f.precondition === "copilot_convergence").reason;

test("a no-current-head-review refusal names --lightweight only for a light-dispatched PR, a lower composed cap and an absent flag", async () => {
  const LIGHTWEIGHT_REMEDY = "--lightweight";
  const stale = { reviews: [copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z")] };
  const named = await expectCopilotRefusal("light entry, composed cap lower, flag absent", { maxCopilotRounds: 3, evidence: LIGHT_EVIDENCE, ...stale });
  assert.ok(reasonOf(named).includes(LIGHTWEIGHT_REMEDY));
  assert.ok(named.message.includes(LIGHTWEIGHT_REMEDY));
  const fullEntry = evidenceWithPreApproval({ name: "pre_approval_gate", executionMode: "fanout_fanin", scopeUnderThreshold: false });
  const notLight = await expectCopilotRefusal("full_fanout entry, flag absent", { maxCopilotRounds: 3, evidence: fullEntry, ...stale });
  assert.ok(!reasonOf(notLight).includes(LIGHTWEIGHT_REMEDY));
  const noEntry = await expectCopilotRefusal("no entry, flag absent", { maxCopilotRounds: 3, ...stale });
  assert.ok(!reasonOf(noEntry).includes(LIGHTWEIGHT_REMEDY));
  const flagPassed = await expectCopilotRefusal("flag passed", { maxCopilotRounds: 3, evidence: LIGHT_EVIDENCE }, { lightweight: true });
  assert.ok(!reasonOf(flagPassed).includes(LIGHTWEIGHT_REMEDY));
  const equalCap = await expectCopilotRefusal("composed cap equals full cap", { maxCopilotRounds: 1, evidence: LIGHT_EVIDENCE });
  assert.ok(!reasonOf(equalCap).includes(LIGHTWEIGHT_REMEDY));
});

test("parse: --lightweight is a boolean flag that honors =false", () => {
  const argv = ["--repo", "o/r", "--pr", "5", "--human-approved-by", "mfittko"];
  assert.equal(parseMergePrCliArgs(argv).lightweight, false);
  assert.equal(parseMergePrCliArgs([...argv, "--lightweight"]).lightweight, true);
  assert.equal(parseMergePrCliArgs([...argv, "--lightweight=false"]).lightweight, false);
});

// Gate evidence whose pre_approval_gate entry re-derived light dispatch from the merge-base diff.
const evidenceWithPreApproval = (entry) => ({ ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], preApprovalGateEntry: entry });
const LIGHT_EVIDENCE = evidenceWithPreApproval({ name: "pre_approval_gate", executionMode: "inline_single_agent", scopeUnderThreshold: true });

test("--lightweight composes the round cap: a composed cap of 0 disables the Copilot gate", async () => {
  const overrides = { maxCopilotRounds: 3, evidence: LIGHT_EVIDENCE, configExtra: { localImplementation: { lightMode: { maxCopilotRounds: 0 } } } };
  const { runtime } = makeRuntime(overrides);
  const result = await mergePr(baseOptions({ lightweight: true }), runtime);
  assert.equal(result.copilotDisposition, "copilot_gate_disabled");
  await expectCopilotRefusal("full-PR cap is not composed", overrides);
});

test("--lightweight composes the round cap: an inline_single_agent entry under threshold merges under the lightweight cap", async () => {
  const overrides = { maxCopilotRounds: 3, evidence: LIGHT_EVIDENCE, reviews: [copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z")] };
  const { runtime } = makeRuntime(overrides);
  const result = await mergePr(baseOptions({ lightweight: true }), runtime);
  assert.equal(result.copilotDisposition, "round_cap_clean_fallback");
  await expectCopilotRefusal("full-PR cap not reached", overrides);
});

test("--lightweight is ignored unless the pre_approval_gate entry shows light dispatch without an operator light track: full cap, no fallback, no at-cap carry", async () => {
  // One 🟡 round on an earlier head with its thread closed: under the lightweight cap (1) it would carry or fall back; under the full cap (3) it refuses.
  const yellow = withNodeId(copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z"), "PRR_y");
  for (const [label, evidence, ignoredNote] of [
    ["full_fanout entry", evidenceWithPreApproval({ name: "pre_approval_gate", executionMode: "fanout_fanin", scopeUnderThreshold: false }), 'has executionMode "fanout_fanin" and scopeUnderThreshold false'],
    ["inline entry over threshold", evidenceWithPreApproval({ name: "pre_approval_gate", executionMode: "inline_single_agent", scopeUnderThreshold: false }), 'has executionMode "inline_single_agent" and scopeUnderThreshold false'],
    ["operator light-track entry", evidenceWithPreApproval({ name: "pre_approval_gate", executionMode: "inline_single_agent", scopeUnderThreshold: true, lightTrack: { granted: true, source: "issue #1" } }), "carries a granted operator light track"],
    ["missing entry", evidenceWithPreApproval(null), "is missing or unreadable"],
    ["no entry field", { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [] }, "is missing or unreadable"],
    ["unreadable entry", evidenceWithPreApproval("not an entry"), "is missing or unreadable"],
  ]) {
    const threw = await expectCopilotRefusal(label, { maxCopilotRounds: 3, evidence, reviews: [yellow] }, { lightweight: true });
    assert.equal(threw.mergePrFailure.copilotConvergenceState, "no_current_head_review", label);
    assert.equal(threw.mergePrFailure.copilotCarriedConvergence ?? null, null, label);
    // The refusal names why the flag was ignored and never repeats the --lightweight remedy.
    assert.ok(reasonOf(threw).includes(`--lightweight was ignored and the full round cap applies: the pre_approval_gate entry ${ignoredNote}`), `${label}: ${reasonOf(threw)}`);
    assert.ok(!reasonOf(threw).includes("re-run merge-pr with --lightweight"), label);
  }
});

const MID_HEAD = "1".repeat(40);
const CONVERGED_AT_CAP = [copilotAt(MID_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z"), copilotAt(OLD_HEAD, "### 🟢 Approval recommended", "2026-01-02T00:00:00Z")];

test("at the round cap a converged review merges via converged_once whatever the delta, with no compare call", async () => {
  const { runtime, calls } = makeRuntime({
    maxCopilotRounds: 2,
    reviews: CONVERGED_AT_CAP.map((r, i) => withNodeId(r, `PRR_${i}`)),
    compareFiles: ["src/a.mjs", "src/b.mjs"],
  });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotDisposition, "converged_once");
  assert.deepEqual(result.copilotCarriedConvergence, { source: "converged_once", sourceReviewId: "PRR_1", sourceHeadSha: OLD_HEAD, bodyDisposition: null });
  assert.ok(!calls.runChild.some((c) => String(c.args[1]).includes("/compare/")), "no compare call");
});

test("at the round cap a fix pushed after a 🟡 review keeps round_cap_clean_fallback without a compare", async () => {
  const { runtime, calls } = makeRuntime({
    maxCopilotRounds: 2,
    compareFiles: ["src/a.mjs", "src/b.mjs"],
    reviews: [copilotAt(MID_HEAD, "### 🟢 Approval recommended", "2026-01-01T00:00:00Z"), copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-02T00:00:00Z")],
  });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotDisposition, "round_cap_clean_fallback");
  assert.ok(!calls.runChild.some((c) => String(c.args[1]).includes("/compare/")));
});

// At the cap, a converged review with an unresolved thread does not carry, so the
// ADR 0012 significance check runs over the compare of OLD_HEAD...HEAD. An untrusted
// or unreadable delta counts as significant (fail closed).
test("at the round cap the significance check refuses an untrusted compare and an actual significant change, and keeps the fallback for a trivial delta", async () => {
  const atCap = (extra) => ({
    maxCopilotRounds: 2,
    reviews: CONVERGED_AT_CAP.map((r, i) => withNodeId(r, `PRR_${i}`)),
    reviewThreads: [reviewThread({ reviewId: "PRR_1", isResolved: false })],
    ...extra,
  });
  const entries = (list) => ({ stdout: JSON.stringify({ status: "ahead", files: list }) });
  const compareCalled = (calls) => calls.runChild.some((c) => String(c.args[1]).endsWith(`/compare/${OLD_HEAD}...${HEAD}`));
  for (const [label, extra] of [
    ["compare exits non-zero", { compare: { code: 1 } }],
    ["compare status is not ahead", { compare: { status: "diverged" }, compareFiles: ["docs/a.md"] }],
    ["payload without a files array", { compare: { stdout: JSON.stringify({ status: "ahead" }) } }],
    ["an entry without a filename", { compare: entries([{ status: "modified" }]) }],
    ["a renamed entry", { compare: entries([{ filename: "docs/a.md", status: "renamed" }]) }],
    ["a significant change", { compareFiles: ["src/a.mjs", "src/b.mjs"] }],
  ]) {
    const { runtime, calls } = makeRuntime(atCap(extra));
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.ok(threw, `${label}: must refuse`);
    assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"], label);
    assert.ok(compareCalled(calls), `${label}: compare used`);
    assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), `${label}: no merge`);
  }
  for (const [label, compareFiles] of [["an empty delta", []], ["a trivial change", ["src/a.mjs"]], ["a doc-only change", ["docs/a.md"]]]) {
    const { runtime, calls } = makeRuntime(atCap({ compareFiles }));
    const result = await mergePr(baseOptions(), runtime);
    assert.equal(result.copilotDisposition, "round_cap_clean_fallback", label);
    assert.ok(compareCalled(calls), `${label}: compare used`);
  }
});

test("converged_once refuses while a Copilot review is outstanding on the current head", async () => {
  const belowCap = { maxCopilotRounds: 3 };
  const clean = copilotAt(OLD_HEAD, "### 🟢 Approval recommended", "2026-01-01T00:00:00Z");
  const pending = { user: { login: "copilot-pull-request-reviewer[bot]" }, state: "PENDING", commit_id: HEAD, body: "", submitted_at: null };
  await expectCopilotRefusal("pending current-head review", { ...belowCap, reviews: [clean, pending] });
  await expectCopilotRefusal("Copilot requested", { ...belowCap, reviews: [clean], requestedReviewers: { users: [{ login: "Copilot" }], teams: [] } });
  await expectCopilotRefusal("requested-reviewers read failure", { ...belowCap, reviews: [clean], requestedReviewers: new Error("gh failed") });
  const malformed = await expectCopilotRefusal("requested-reviewers users not an array", { ...belowCap, reviews: [clean], requestedReviewers: {} });
  assert.match(reasonOf(malformed), /re-run this command after `gh api repos\/mfittko\/dev-loops\/pulls\/5\/requested_reviewers` returns a `users` array/);
  const copilotBot = { __typename: "Bot", login: "copilot-pull-request-reviewer" };
  await expectCopilotRefusal("GraphQL review request", { ...belowCap, reviews: [clean], graphql: { reviewRequests: { nodes: [{ requestedReviewer: copilotBot }] }, reviews: { nodes: [] } } });
  await expectCopilotRefusal("GraphQL PENDING current-head review", { ...belowCap, reviews: [clean], graphql: { reviewRequests: { nodes: [] }, reviews: { nodes: [{ state: "PENDING", author: { login: "copilot-pull-request-reviewer" }, commit: { oid: HEAD } }] } } });
  await expectCopilotRefusal("GraphQL read throws", { ...belowCap, reviews: [clean], graphql: new Error("gh graphql failed") });
  await expectCopilotRefusal("GraphQL non-zero exit", { ...belowCap, reviews: [clean], graphql: { code: 1, stdout: "" } });
  await expectCopilotRefusal("GraphQL state unobservable", { ...belowCap, reviews: [clean], graphql: { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }) } });
});

// The loop's copilot-body-disposition record, as a trusted issue comment.
const dispositionRecord = ({ reviewId, head = HEAD, association = "OWNER" }) => ({
  id: 901,
  body: `Disposition recorded.\n<!-- dev-loops:copilot-body-disposition review=${reviewId} head=${head} operator -->`,
  user: { login: "mfittko", type: "User" },
  author_association: association,
});
const withNodeId = (review, nodeId) => ({ ...review, node_id: nodeId });
const YELLOW_BODY = "### 🟡 Changes recommended";

test("converged_once through the loop's carried convergence names the source review and its commit", async () => {
  const belowCap = { maxCopilotRounds: 3 };
  const clean = await mergePr(baseOptions(), makeRuntime({ ...belowCap, reviews: [withNodeId(copilotAt(OLD_HEAD, "### 🟢 Approval recommended", "2026-01-01T00:00:00Z"), "PRR_prior")] }).runtime);
  assert.equal(clean.copilotDisposition, "converged_once");
  assert.deepEqual(clean.copilotCarriedConvergence, { source: "converged_once", sourceReviewId: "PRR_prior", sourceHeadSha: OLD_HEAD, bodyDisposition: null });

  // A body-only changes-recommended prior review carries only through a trusted record naming it.
  const yellow = [withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_prior")];
  const recorded = await mergePr(baseOptions(), makeRuntime({ ...belowCap, reviews: yellow, dispositionComments: [dispositionRecord({ reviewId: "PRR_prior" })] }).runtime);
  assert.equal(recorded.copilotDisposition, "converged_once");
  assert.equal(recorded.copilotCarriedConvergence.sourceReviewId, "PRR_prior");
  assert.equal(recorded.copilotCarriedConvergence.sourceHeadSha, OLD_HEAD);
  assert.equal(recorded.copilotCarriedConvergence.bodyDisposition.reviewId, "PRR_prior");
  assert.equal(recorded.copilotCarriedConvergence.bodyDisposition.headSha, HEAD);

  const refused = await expectCopilotRefusal("untrusted record", { ...belowCap, reviews: yellow, dispositionComments: [dispositionRecord({ reviewId: "PRR_prior", association: "CONTRIBUTOR" })] });
  assert.equal(refused.mergePrFailure.copilotCarriedConvergence, null);
});

test("a current-head body finding cleared by a trusted copilot-body-disposition record merges and names the record", async () => {
  const headYellow = [withNodeId(copilotAt(HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_head")];
  const result = await mergePr(baseOptions(), makeRuntime({ maxCopilotRounds: 3, reviews: headYellow, dispositionComments: [dispositionRecord({ reviewId: "PRR_head" })] }).runtime);
  assert.equal(result.merged, true);
  assert.equal(result.copilotConvergenceState, "current_head_findings");
  assert.equal(result.copilotBodyDisposition.reviewId, "PRR_head");
  assert.equal(result.copilotBodyDisposition.headSha, HEAD);

  for (const [label, record] of [
    ["record for a stale head", dispositionRecord({ reviewId: "PRR_head", head: OLD_HEAD })],
    ["record naming another review", dispositionRecord({ reviewId: "PRR_other" })],
    ["untrusted record", dispositionRecord({ reviewId: "PRR_head", association: "NONE" })],
  ]) {
    const { runtime, calls } = makeRuntime({ maxCopilotRounds: 3, reviews: headYellow, dispositionComments: [record] });
    let threw = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
    assert.ok(threw, `${label}: must refuse`);
    assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"], label);
    assert.equal(threw.mergePrFailure.copilotBodyDisposition, null, label);
    assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), `${label}: no merge`);
  }
});

// Judge-bound `reject=` / `defer=` records: the ledger of the named gate at the head is the authority.
async function judgeLedgerCwd(findings) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "merge-pr-judge-"));
  await writeFile(path.join(cwd, ".devloops"), "");
  const file = path.join(cwd, buildLogPath({ repo: "mfittko/dev-loops", pr: 5, gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" }));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ findings }));
  return cwd;
}
const judgeRecord = (action, reviewId = "PRR_head") => ({ ...dispositionRecord({ reviewId }), body: `<!-- dev-loops:copilot-body-disposition review=${reviewId} head=${HEAD} ${action}=pre_approval_gate -->` });
const bodyFinding = (overrides = {}) => ({ angle: "copilot-body", reviewId: "PRR_head", severity: "low", summary: "s", judgeDisposition: "reject", ...overrides });

test("a reject= record backed by the judge ledger clears copilot_convergence and is named in the merge result", async () => {
  const cwd = await judgeLedgerCwd([bodyFinding()]);
  try {
    const headYellow = [withNodeId(copilotAt(HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_head")];
    const { runtime } = makeRuntime({ maxCopilotRounds: 3, reviews: headYellow, dispositionComments: [judgeRecord("reject")] });
    const result = await mergePr(baseOptions(), { ...runtime, cwd });
    assert.equal(result.merged, true);
    assert.equal(result.copilotBodyDisposition.reviewId, "PRR_head");
    assert.deepEqual(result.copilotBodyDisposition.judgeBinding, { action: "reject", gate: "pre_approval_gate" });
  } finally { await rm(cwd, { recursive: true, force: true }); }
});

test("a defer= record at the Copilot round cap with no thread merges; a high finding stays blocked", async () => {
  const reviews = [
    withNodeId(copilotAt(HEAD, "### 🟢 Approval recommended", "2026-01-01T00:00:00Z"), "PRR_round1"),
    withNodeId(copilotAt(HEAD, YELLOW_BODY, "2026-01-02T00:00:00Z"), "PRR_kwDOScHU788AAAABZK9Ziw"),
  ];
  const record = judgeRecord("defer", "PRR_kwDOScHU788AAAABZK9Ziw");
  const cwd = await judgeLedgerCwd([bodyFinding({ reviewId: "PRR_kwDOScHU788AAAABZK9Ziw", judgeDisposition: "defer" })]);
  const highCwd = await judgeLedgerCwd([bodyFinding({ reviewId: "PRR_kwDOScHU788AAAABZK9Ziw", judgeDisposition: "defer", severity: "high" })]);
  try {
    const { runtime } = makeRuntime({ maxCopilotRounds: 2, reviews, dispositionComments: [record] });
    const result = await mergePr(baseOptions(), { ...runtime, cwd });
    assert.equal(result.merged, true);
    assert.equal(result.copilotBodyDisposition.judgeBinding.action, "defer");

    const blocked = makeRuntime({ maxCopilotRounds: 2, reviews, dispositionComments: [record] });
    const threw = await mergePr(baseOptions(), { ...blocked.runtime, cwd: highCwd }).then(() => null, (e) => e);
    assert.ok(threw, "a high finding must refuse");
    assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(highCwd, { recursive: true, force: true });
  }
});

test("a clean draft_gate on an older head resets the round count below the cap and refuses", async () => {
  await expectCopilotRefusal("draft-gate reset", {
    maxCopilotRounds: 2,
    reviews: [copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-01T00:00:00Z"), copilotAt(OLD_HEAD, "### 🟡 Changes recommended", "2026-01-02T00:00:00Z")],
    evidence: { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], draftGate: { verdict: "clean", headSha: MID_HEAD, updatedAt: "2026-01-03T00:00:00Z" } },
  });
});

test("a draft-gate reset puts the later-review carry below the cap, as the detector counts it", async () => {
  // Raw count 2 equals the cap, so a later findings review with a resolved thread of its own carries.
  // The clean draft_gate resets the count to 1, below the cap, so the same carry refuses until the Copilot gate passes, as in the detector.
  const reviews = [copilotAt(MID_HEAD, "### 🟢 Approval recommended", "2026-01-01T00:00:00Z"), withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-03T00:00:00Z"), "PRR_old")];
  const evidence = { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], draftGate: { verdict: "clean", headSha: MID_HEAD, updatedAt: "2026-01-02T00:00:00Z" } };
  const overrides = { maxCopilotRounds: 2, reviews, reviewThreads: [reviewThread({ reviewId: "PRR_old", isResolved: true })] };
  const atCap = await mergePr(baseOptions(), makeRuntime(overrides).runtime);
  assert.equal(atCap.merged, true);
  const { runtime } = makeRuntime({ ...overrides, evidence });
  const threw = await mergePr(baseOptions(), runtime).then(() => null, (e) => e);
  assert.ok(threw, "reset below the cap must refuse");
  assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"]);
  assert.ok(refusalReason(threw).startsWith(NO_CURRENT_HEAD_REVIEW_REFUSAL));
});

test("each missing precondition refuses with a machine-readable reason naming it", async () => {
  // One fake GitHub serves the process, so each case builds its runtime when it runs.
  const cases = [
    ["mergeable", { prView: { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" } }, {}],
    ["ci_green", { prView: { statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] } }, {}],
    ["title_markers", { prView: { title: "WIP: wrapper" } }, {}],
    ["title_markers", { prView: { title: null } }, {}], // missing title fails closed
    ["gate_evidence", { evidence: { ok: false, sizeOutcome: null, touchesT1: false, failures: ["missing visible clean draft_gate comment"] } }, {}],
    ["gate_evidence", { evidenceHead: "b".repeat(40) }, {}], // evidence head != current head (a push mid-check)
    ["size_budget_human_approval", { evidence: { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] } }, {}],
    ["merge_approval", {}, { standingAuthorization: false }], // no standing auth asserted, no fresh approval
  ];
  for (const [expected, overrides, optsOverride] of cases) {
    const { runtime, calls } = makeRuntime(overrides);
    let threw = null;
    try { await mergePr(baseOptions(optsOverride), runtime); } catch (e) { threw = e; }
    assert.ok(threw, `${expected} should throw`);
    assert.equal(threw.mergePrFailure.ok, false);
    assert.equal(threw.mergePrFailure.merged, false);
    assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === expected), `expected ${expected}, got ${JSON.stringify(threw.mergePrFailure.failures)}`);
    assert.equal(calls.runChild.length, 0, `${expected}: merge must not run when a precondition fails`);
  }
});

test("under autonomy.humanMergeOnly the wrapper refuses outright, even with a fresh approval", async () => {
  const { runtime, calls } = makeRuntime({
    humanMergeOnly: true,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }],
  });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.equal(threw.mergePrFailure.humanMergeOnly, true);
  assert.equal(threw.mergePrFailure.merged, false);
  assert.equal(calls.runChild.length, 0, "no merge under humanMergeOnly");
});

test("humanMergeOnly refuses before the base fetch, even when the fetch would throw", async () => {
  const { runtime } = makeRuntime({ humanMergeOnly: true });
  let fetched = false;
  runtime.fetchPrHead = () => { fetched = true; throw new Error("fetch must not run"); };
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.humanMergeOnly, true);
  assert.equal(fetched, false);
});

test("a drain merge without --standing-authorization requires a fresh operator approval", async () => {
  // No standing flag, no fresh approval -> refused.
  const noApproval = makeRuntime();
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), noApproval.runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
  // No standing flag but a fresh operator comment marker -> allowed.
  const withMarker = makeRuntime({ comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }] });
  const result = await mergePr(baseOptions({ standingAuthorization: false }), withMarker.runtime);
  assert.equal(result.ok, true);
  assert.equal(result.approvalVia, "comment_marker");
});

const STANDING_HINT = /only when a standing merge authorization is recorded for this repo in an accepted decision record \(see Recorded standing authorization in skills\/docs\/merge-preconditions\.md\).*--standing-authorization.*MERGE-ASK-APPROVAL/i;

test("the drain refusal names --standing-authorization in recovery and keeps the reason text (#3775)", async () => {
  const threw = await mergePr(baseOptions({ standingAuthorization: false }), makeRuntime().runtime).catch((e) => e);
  const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "merge_approval");
  assert.match(failure.recovery, STANDING_HINT);
  assert.ok(failure.reason.startsWith("drain merge requires a recorded standing authorization or a fresh operator approval"));
  assert.doesNotMatch(failure.reason, /--standing-authorization/);
});

test("--check on a drain merge without the flag names --standing-authorization in recovery (#3775)", async () => {
  const result = await mergePr(baseOptions({ check: true, standingAuthorization: false, humanApprovedBy: undefined }), makeRuntime().runtime);
  const failure = result.failures.find((f) => f.precondition === "merge_approval");
  assert.match(failure.recovery, STANDING_HINT);
});

test("--check under humanMergeOnly gives no --standing-authorization hint (#3775)", async () => {
  const result = await mergePr(baseOptions({ check: true, standingAuthorization: false }), makeRuntime({ humanMergeOnly: true }).runtime);
  assert.ok(result.failures.some((f) => f.precondition === "merge_approval"));
  assert.ok(result.failures.some((f) => f.precondition === "human_merge_only"));
  assert.ok(result.failures.every((f) => f.recovery === undefined || !/standing-authorization/.test(f.recovery)));
});

test("--check with an unknown merge class (no size outcome) gives no --standing-authorization hint (#3775)", async () => {
  const evidence = { ok: false, sizeOutcome: null, touchesT1: false, failures: ["gate evidence unreadable"] };
  const result = await mergePr(baseOptions({ check: true, standingAuthorization: false, humanApprovedBy: undefined }), makeRuntime({ evidence }).runtime);
  const failure = result.failures.find((f) => f.precondition === "merge_approval");
  assert.ok(failure);
  assert.ok(!failure.recovery || !/standing-authorization/.test(failure.recovery));
});

test("an escalated merge refusal gives no --standing-authorization hint (#3775)", async () => {
  const threw = await mergePr(baseOptions({ stableRelease: true }), makeRuntime().runtime).catch((e) => e);
  const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "merge_approval");
  assert.ok(failure);
  assert.ok(!failure.recovery || !/standing-authorization/.test(failure.recovery));
});

test("a post-ready refusal binds the watch to the requested PR fields and current patch", async () => {
  const baseSha = "b".repeat(40);
  const { runtime, calls } = makeRuntime({ evidence: ESCALATED_EVIDENCE, prView: { state: "OPEN", isDraft: false, baseRefOid: baseSha } });
  const read = runtime.ghJson;
  runtime.ghJson = async (args) => {
    const view = await read(args);
    if (args[0] !== "pr" || args[1] !== "view") return view;
    const fields = args[args.indexOf("--json") + 1].split(",");
    return Object.fromEntries(Object.entries(view).filter(([field]) => fields.includes(field)));
  };
  runtime.computePatchId = () => PATCH_ID;
  const options = baseOptions({ standingAuthorization: false });
  const noApproval = { comments: [], refusals: [] };
  const approvalReader = spyOn(askMergeApproval, "filterAskApprovalComments")
    .mockReturnValue(noApproval);
  try {
    const legacy = await mergePr(options, runtime).catch((e) => e);
    assert.ok(legacy.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
    assert.equal(legacy.mergePrFailure.approvalHandoff, undefined);

    approvalReader.mockReturnValue({ ...noApproval, codexRecovery: "The signed approval reader is unavailable." });
    const signed = await mergePr(options, runtime).catch((e) => e);
    assert.ok(signed.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
    assert.deepEqual(parseDecisionWatch(signed.mergePrFailure.approvalHandoff.watch), {
      repo: options.repo, pr: options.pr, operation: "merge", owner: options.humanApprovedBy,
      headSha: HEAD, baseSha, patchId: PATCH_ID,
    });
    assert.equal(mergeCalls(calls).length, 0);
  } finally {
    approvalReader.mockRestore();
  }
});

test("the usage line lists --standing-authorization (#3775)", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join("").split("\n").slice(0, 2).join("\n"), /\[--standing-authorization\]/);
});

test("stable-release merge with only a standing authorization is refused", async () => {
  const { runtime } = makeRuntime();
  let threw = null;
  try { await mergePr(baseOptions({ stableRelease: true }), runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.equal(threw.mergePrFailure.mergeClass, "escalated");
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
});

test("stable-release merge with a fresh head-pinned operator comment marker succeeds", async () => {
  const { runtime } = makeRuntime({
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }],
    reviews: [{ user: { login: "alice" }, state: "APPROVED", commit_id: HEAD }],
    evidence: { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] },
  });
  const result = await mergePr(baseOptions({ stableRelease: true, standingAuthorization: false }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.approvalVia, "comment_marker");
});

test("solo-owner escalated PR: zero review objects + a head-pinned approve-merge comment satisfies both size_budget_human_approval and merge_approval (AC1, AC4)", async () => {
  const { runtime } = makeRuntime({
    evidence: { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] },
    reviews: [],
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }],
  });
  const result = await mergePr(baseOptions({ standingAuthorization: false }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.approvalVia, "comment_marker");
});

test("solo-owner escalated PR: a comment pinned to a superseded head refuses both size_budget_human_approval and merge_approval (AC2, AC4)", async () => {
  const staleHead = "b".repeat(40);
  const { runtime, calls } = makeRuntime({
    evidence: { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] },
    reviews: [],
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${staleHead}` }],
  });
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "size_budget_human_approval"));
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
  assert.equal(calls.runChild.length, 0);
});

test("an unresolved human CHANGES_REQUESTED still blocks size_budget_human_approval despite a valid head-pinned approve-merge comment (AC2)", async () => {
  const { runtime } = makeRuntime({
    evidence: { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] },
    reviews: [{ user: { login: "bob" }, state: "CHANGES_REQUESTED", commit_id: HEAD }],
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }],
  });
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), runtime); } catch (e) { threw = e; }
  assert.ok(threw);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "size_budget_human_approval"));
});

// Replaces only the merge write, so the CI reads before it still answer.
const stubMerge = (runtime, result) => {
  const base = runtime.runChild;
  runtime.runChild = async (cmd, args, env) => (args[1] === "merge" ? result : base(cmd, args, env));
};

test("a refused merge write throws instead of reporting a false success", async () => {
  const { runtime } = makeRuntime();
  stubMerge(runtime, { stdout: "", stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)", code: 1 });
  const limited = await mergePr(baseOptions(), runtime).catch((error) => error);
  assert.match(limited.message, /the merge of PR #5 was refused: GitHub rate limit exceeded/);
  assert.equal(limited.mergePrFailure?.merged, false);
  assert.ok(limited.mergePrFailure?.recovery, "a rate-limited merge write names a recovery");
});

test("a 405 answer of the merge is refused: a moved base names a new run, a protection rule names none while gate-evidence is green", async () => {
  for (const [stderr, recovery] of [
    ["Base branch was modified. Review and try the merge again.", "run merge-pr again; it reads the head and the gates again"],
    ["Head branch was modified. Review and try the merge again.", "run merge-pr again; it reads the head and the gates again"],
    ["Pull Request is not mergeable", undefined],
  ]) {
    const { runtime, calls } = makeRuntime({ prView: { statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS", context: "gate-evidence" }] } });
    const answered = runtime.runChild;
    runtime.runChild = async (cmd, args, env) => (args[1] === "merge" ? { stdout: "", stderr, code: 1 } : answered(cmd, args, env));
    // Without a BLOCKED second read the gate-evidence branch is never reached.
    if (!recovery) mergeStateAfterWrite(runtime, "BLOCKED");
    const threw = await mergePr(baseOptions(), runtime).catch((error) => error);
    assert.deepEqual([threw.mergePrFailure?.merged, threw.mergePrFailure?.recovery], [false, recovery], stderr);
    assert.equal(threw.mergePrFailure.failures, undefined, "a merge-execution failure is not a precondition failure");
    assert.deepEqual(calls.postMerge, []);
  }
});

const GREEN_EVIDENCE = [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "SUCCESS", context: "gate-evidence" }];
const STALE_EVIDENCE = [{ status: "COMPLETED", conclusion: "SUCCESS" }, { state: "FAILURE", context: "gate-evidence" }];
const noWorkflow = (runtime) => {
  const read = runtime.ghJson;
  runtime.ghJson = async (args) => {
    if (args[0] === "run" && args[1] === "list") throw new Error("HTTP 404: workflow gate-evidence.yml not found on the default branch");
    return read(args);
  };
};

// The read before the write answers clean; the read after the refused write answers `status`.
const mergeStateAfterWrite = (runtime, status) => {
  const read = runtime.ghJson;
  let reads = 0;
  runtime.ghJson = async (args) => {
    const line = args.join(" ");
    if (!line.includes("mergeStateStatus") || line.includes("title")) return read(args);
    return { mergeable: "MERGEABLE", mergeStateStatus: (reads += 1) === 1 ? "CLEAN" : status };
  };
};

test("a 405 names the gate-evidence recovery only when the repository has the Gate evidence workflow", async () => {
  for (const [arrange, expected] of [
    [(runtime) => mergeStateAfterWrite(runtime, "BLOCKED"), /reconcile-gate-evidence-status\.mjs/],
    [(runtime) => mergeStateAfterWrite(runtime, "CLEAN"), undefined],
    [(runtime) => { mergeStateAfterWrite(runtime, "BLOCKED"); noWorkflow(runtime); }, undefined],
    [(runtime) => mergeStateAfterWrite(runtime, undefined), /^run merge-pr again/],
  ]) {
    const { runtime } = makeRuntime({ prView: { statusCheckRollup: STALE_EVIDENCE } });
    const answered = runtime.runChild;
    runtime.runChild = async (cmd, args, env) => (args[1] === "merge" ? { stdout: "", stderr: "Pull Request is not mergeable", code: 1 } : answered(cmd, args, env));
    arrange(runtime);
    const { recovery } = (await mergePr(baseOptions(), runtime).catch((error) => error)).mergePrFailure;
    if (expected) assert.match(recovery, expected);
    else assert.equal(recovery, undefined);
  }
});

test("the state read directly before the merge refuses anything but a clean state, with no write", async () => {
  for (const [label, late, rollup, precondition, recovery] of [
    ["blocked, stale gate-evidence", { mergeStateStatus: "BLOCKED" }, STALE_EVIDENCE, "merge_state_blocked", /reconcile-gate-evidence-status\.mjs/],
    ["blocked, green gate-evidence", { mergeStateStatus: "BLOCKED" }, GREEN_EVIDENCE, "merge_state_blocked", /^satisfy the required check/],
    ["behind", { mergeStateStatus: "BEHIND" }, GREEN_EVIDENCE, "merge_state_behind", /refresh-pr-base\.mjs --repo mfittko\/dev-loops --pr 5/],
    ["conflict", { mergeStateStatus: "DIRTY" }, GREEN_EVIDENCE, "merge_state_conflict", /refresh-pr-base\.mjs/],
    ["unknown", { mergeStateStatus: "UNKNOWN" }, GREEN_EVIDENCE, "merge_state_unreadable", /run merge-pr again$/],
    ["read failure", new Error("HTTP 422: no answer"), GREEN_EVIDENCE, "merge_state_unreadable", /run merge-pr again$/],
  ]) {
    const { runtime, calls } = makeRuntime({ prView: { statusCheckRollup: rollup } });
    const read = runtime.ghJson;
    runtime.ghJson = async (args) => {
      // Only the narrow read before the write asks for the merge state without the title.
      const line = args.join(" ");
      if (!line.includes("mergeStateStatus") || line.includes("title")) return read(args);
      if (late instanceof Error) throw late;
      return { mergeable: "MERGEABLE", ...late };
    };
    const failed = (await mergePr(baseOptions(), runtime).catch((error) => error)).mergePrFailure;
    assert.equal(failed?.failures?.[0].precondition, precondition, label);
    assert.match(failed.recovery, recovery, label);
    assert.equal(mergeCalls(calls).length, 0, label);
    assert.deepEqual([calls.comments, calls.postMerge], [[], []], label);
  }
});

test("a lost answer of the merge is confirmed by the read of the pull request, and unknown without it", async () => {
  for (const [pull, merged] of [[{ merged: true, merge_commit_sha: MERGE_COMMIT, head: { sha: HEAD } }, true], [{}, null]]) {
    const { runtime, calls } = makeRuntime();
    const answered = runtime.runChild;
    runtime.runChild = async (cmd, args, env) => {
      if (args[1] === "merge") return { stdout: "", stderr: "connection reset by peer", code: 1 };
      if (args[1] === "repos/mfittko/dev-loops/pulls/5") return { stdout: JSON.stringify(pull), stderr: "", code: 0 };
      return answered(cmd, args, env);
    };
    const result = await mergePr(baseOptions(), runtime).catch((error) => error.mergePrFailure);
    assert.equal(result.merged, merged);
    assert.equal(calls.postMerge.length > 0, merged === true);
    if (merged === null) assert.match(result.recovery, /read the state of PR #5.*when it is MERGED.*fast-forward the main checkout.*Post-merge.*merge-preconditions\.md.*deferred findings.*run-post-merge-actions\.mjs --repo-root <main checkout> --pr 5.*cleanup-worktree\.mjs/);
  }
});

test("a merge blocked by branch protection with a stale gate-evidence context names the real cause and recovery (#2262)", async () => {
  const { runtime } = makeRuntime({
    prView: {
      statusCheckRollup: [
        { status: "COMPLETED", conclusion: "SUCCESS", name: "verify" },
        { status: "COMPLETED", conclusion: "CANCELLED", name: "gate-evidence-runner" },
        { state: "FAILURE", context: "gate-evidence" },
      ],
    },
  });
  stubMerge(runtime, { stdout: "", stderr: "GraphQL: Base branch policy prohibits the merge (mergePullRequest)", code: 1 });
  mergeStateAfterWrite(runtime, "BLOCKED");
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a branch-protection-blocked merge must throw");
  assert.match(threw.message, /Base branch policy prohibits the merge/, "the original gh stderr must still be present");
  assert.match(threw.message, /gate-evidence/);
  assert.match(threw.message, /failure/i);
  assert.match(threw.message, /COMPLETED Gate-evidence run/);
  assert.ok(threw.message.includes("run `dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo mfittko/dev-loops --pr 5`"));
  assert.match(threw.message, /no-run-to-refire.*start a new run with a gate-verdict event for the head.*lost-run recovery.*evidence-not-satisfied-fail-closed.*run merge-pr with --check and fix the other failures it lists/);
  assert.doesNotMatch(threw.message, /gh run rerun|<run-id>/);
});

test("a transient gh/API error is NOT misattributed to a stale gate-evidence context even when gate-evidence is non-success (#2262)", async () => {
  const { runtime } = makeRuntime({
    prView: {
      statusCheckRollup: [
        { status: "COMPLETED", conclusion: "SUCCESS", name: "verify" },
        { state: "FAILURE", context: "gate-evidence" },
      ],
    },
  });
  stubMerge(runtime, { stdout: "", stderr: "gh: connection reset by peer", code: 1 });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a transient gh failure must still throw");
  assert.match(threw.message, /connection reset by peer/, "the original gh stderr must still be present");
  assert.ok(
    !/COMPLETED Gate-evidence run/.test(threw.message),
    "a non-branch-policy stderr must not get the gate-evidence recovery note, even when gate-evidence is non-success",
  );
});

test("main honors --jq and --silent identically to the sibling wrappers", async () => {
  const stdout = captureStream();
  const { runtime } = makeRuntime();
  const code = await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization", "--jq", ".mergeCommit"], { ...runtime, stdout });
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), MERGE_COMMIT);

  const silentOut = captureStream();
  const silentCode = await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization", "--silent"], { ...makeRuntime().runtime, stdout: silentOut });
  assert.equal(silentCode, 0);
  assert.equal(silentOut.get(), "");
});

// ── Converged-once ──

// A review thread the named review opened (parseReviewThreads attributes it
// through the root comment's pullRequestReview).
const reviewThread = ({ reviewId, isResolved }) => ({
  id: `thread-${reviewId}`,
  isResolved,
  comments: { nodes: [{ id: `c-${reviewId}`, databaseId: 1, body: "Fix this.", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" }, pullRequestReview: { id: reviewId } }] },
});
const NO_CURRENT_HEAD_REVIEW_REFUSAL = `no current-head Copilot review exists on head ${HEAD}`;
const refusalReason = (threw) => threw.mergePrFailure.failures.find((f) => f.precondition === "copilot_convergence").reason;
const cleanAt = (commit, nodeId, submittedAt = "2026-01-01T00:00:00Z") => withNodeId(copilotAt(commit, "### 🟢 Approval recommended", submittedAt), nodeId);

test("converged-once: a code fix after a clean Copilot review merges below the cap without a new Copilot review", async () => {
  const { runtime, calls } = makeRuntime({ maxCopilotRounds: 3, compareFiles: ["src/a.mjs", "src/b.mjs"], reviews: [cleanAt(OLD_HEAD, "PRR_a")] });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "converged_once");
  assert.deepEqual(result.copilotCarriedConvergence, { source: "converged_once", sourceReviewId: "PRR_a", sourceHeadSha: OLD_HEAD, bodyDisposition: null });
  // Ancestry and delta class are not checked.
  assert.ok(!calls.runChild.some((c) => String(c.args[1]).includes("/compare/")), "no compare call");
});

test("converged-once: a code fix after a clean Copilot review merges at the round cap without a new Copilot review", async () => {
  const reviews = CONVERGED_AT_CAP.map((r, i) => withNodeId(r, `PRR_${i}`));
  const { runtime, calls } = makeRuntime({ maxCopilotRounds: 2, compareFiles: ["src/a.mjs", "src/b.mjs"], reviews });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "converged_once");
  assert.deepEqual(result.copilotCarriedConvergence, { source: "converged_once", sourceReviewId: "PRR_1", sourceHeadSha: OLD_HEAD, bodyDisposition: null });
  assert.ok(!calls.runChild.some((c) => String(c.args[1]).includes("/compare/")), "no compare call");
});

test("converged-once: a 🔵 review, a 🟡 review with its own resolved thread, and an unrecognized review with a trusted record each converge at a later head", async () => {
  const blue = await mergePr(baseOptions(), makeRuntime({ maxCopilotRounds: 3, reviews: [withNodeId(copilotAt(OLD_HEAD, "### 🔵 Needs a closer look\n\nhave a look.", "2026-01-01T00:00:00Z"), "PRR_blue")] }).runtime);
  assert.equal(blue.copilotDisposition, "converged_once");
  assert.equal(blue.copilotCarriedConvergence.sourceReviewId, "PRR_blue");

  await expectCopilotRefusal("a review with its own resolved thread below the cap", {
    maxCopilotRounds: 3,
    reviews: [withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_yellow")],
    reviewThreads: [reviewThread({ reviewId: "PRR_yellow", isResolved: true })],
  });
  const ownThread = await mergePr(baseOptions(), makeRuntime({
    maxCopilotRounds: 1,
    reviews: [withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_yellow")],
    reviewThreads: [reviewThread({ reviewId: "PRR_yellow", isResolved: true })],
  }).runtime);
  assert.equal(ownThread.copilotDisposition, "converged_once");
  assert.equal(ownThread.copilotCarriedConvergence.sourceReviewId, "PRR_yellow");
  assert.equal(ownThread.copilotCarriedConvergence.bodyDisposition, null);

  const recorded = await mergePr(baseOptions(), makeRuntime({
    maxCopilotRounds: 3,
    reviews: [withNodeId(copilotAt(OLD_HEAD, "### 🟣 Something new\n\nbody.", "2026-01-01T00:00:00Z"), "PRR_unknown")],
    dispositionComments: [dispositionRecord({ reviewId: "PRR_unknown" })],
  }).runtime);
  assert.equal(recorded.copilotDisposition, "converged_once");
  assert.equal(recorded.copilotCarriedConvergence.bodyDisposition.reviewId, "PRR_unknown");
  assert.equal(recorded.copilotCarriedConvergence.sourceHeadSha, OLD_HEAD);
});

test("final round: a changes_recommended review whose thread the fixer resolved carries convergence to the one fix commit above it", async () => {
  const { runtime } = makeRuntime({
    maxCopilotRounds: 1,
    reviews: [withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_final")],
    reviewThreads: [reviewThread({ reviewId: "PRR_final", isResolved: true })],
  });
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.copilotConvergenceState, "no_current_head_review");
  assert.equal(result.copilotDisposition, "converged_once");
  assert.equal(result.copilotCarriedConvergence.sourceReviewId, "PRR_final");
  assert.equal(result.copilotCarriedConvergence.sourceHeadSha, OLD_HEAD);
});

// ADR 0155: the fixer-disposition boundary is advisory; the merge gate still refuses an unresolved review thread.
test("merge-pr refuses a PR with an unresolved review thread and performs no merge", async () => {
  const refused = await expectCopilotRefusal("an unresolved review thread", {
    maxCopilotRounds: 3,
    reviews: [cleanAt(OLD_HEAD, "PRR_a")],
    reviewThreads: [reviewThread({ reviewId: "PRR_a", isResolved: false })],
  });
  assert.ok(refusalReason(refused).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));
});

test("converged-once still refuses a never-reviewed PR, an unconverged latest review, an outstanding request, and a current-head 🟡", async () => {
  const never = await expectCopilotRefusal("no Copilot review", { maxCopilotRounds: 3 });
  assert.ok(refusalReason(never).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));
  const unresolved = await expectCopilotRefusal("an unresolved thread", {
    maxCopilotRounds: 3,
    reviews: [cleanAt(OLD_HEAD, "PRR_a")],
    reviewThreads: [reviewThread({ reviewId: "PRR_a", isResolved: false })],
  });
  assert.ok(refusalReason(unresolved).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));
  const bodyOnly = await expectCopilotRefusal("a body-only 🟡 with no own thread and no record", {
    maxCopilotRounds: 3,
    reviews: [withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_yellow")],
  });
  assert.ok(refusalReason(bodyOnly).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));
  const outstanding = await expectCopilotRefusal("an outstanding request on the current head", {
    maxCopilotRounds: 3,
    reviews: [cleanAt(OLD_HEAD, "PRR_a")],
    requestedReviewers: { users: [{ login: "Copilot" }], teams: [] },
  });
  assert.ok(refusalReason(outstanding).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));

  const { runtime } = makeRuntime({ maxCopilotRounds: 3, reviews: [cleanAt(OLD_HEAD, "PRR_a"), withNodeId(copilotAt(HEAD, YELLOW_BODY, "2026-01-02T00:00:00Z"), "PRR_head")] });
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a current-head 🟡 must refuse");
  assert.equal(threw.mergePrFailure.copilotConvergenceState, "current_head_findings");
  assert.match(refusalReason(threw), /current-head Copilot review is "Changes recommended"/);
});

test("converged-once: a later Copilot review wins over an earlier convergence until its thread is resolved", async () => {
  const reviews = [cleanAt(OLD_HEAD, "PRR_clean"), withNodeId(copilotAt(MID_HEAD, YELLOW_BODY, "2026-01-02T00:00:00Z"), "PRR_later")];
  const blocked = await expectCopilotRefusal("later 🟡 with an unresolved thread", {
    maxCopilotRounds: 3,
    reviews,
    reviewThreads: [reviewThread({ reviewId: "PRR_later", isResolved: false })],
  });
  assert.ok(refusalReason(blocked).includes(NO_CURRENT_HEAD_REVIEW_REFUSAL));
  const resolved = await mergePr(baseOptions(), makeRuntime({
    maxCopilotRounds: 2,
    reviews,
    reviewThreads: [reviewThread({ reviewId: "PRR_later", isResolved: true })],
  }).runtime);
  assert.equal(resolved.copilotDisposition, "converged_once");
  assert.equal(resolved.copilotCarriedConvergence.sourceReviewId, "PRR_later");
  assert.equal(resolved.copilotCarriedConvergence.sourceHeadSha, MID_HEAD);
});

test("a record naming a later older-commit review does not clear a current-head finding, and the resolver reads the unreset review list", async () => {
  // Copilot reviews the current head (🟡), then reviews an older commit. A
  // clean draft_gate on another head would reset the round count; the body
  // resolver must still see the current-head review the raw state judged.
  const reviews = [
    withNodeId(copilotAt(HEAD, YELLOW_BODY, "2026-01-01T00:00:00Z"), "PRR_head"),
    withNodeId(copilotAt(OLD_HEAD, YELLOW_BODY, "2026-01-03T00:00:00Z"), "PRR_old"),
  ];
  const threw = await (async () => {
    const { runtime, calls } = makeRuntime({
      maxCopilotRounds: 3,
      reviews,
      dispositionComments: [dispositionRecord({ reviewId: "PRR_old" })],
      evidence: { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], draftGate: { verdict: "clean", headSha: MID_HEAD, updatedAt: "2026-01-02T00:00:00Z" } },
    });
    let error = null;
    try { await mergePr(baseOptions(), runtime); } catch (e) { error = e; }
    assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), "no merge");
    return error;
  })();
  assert.ok(threw, "must refuse");
  assert.equal(threw.mergePrFailure.copilotConvergenceState, "current_head_findings");
  assert.deepEqual(threw.mergePrFailure.failures.map((f) => f.precondition), ["copilot_convergence"]);
  assert.equal(threw.mergePrFailure.copilotBodyDisposition, null);

  // Positive case under the same reset evidence: records naming both reviews
  // clear them, and the body disposition names PRR_head. A reset-filtered
  // resolver list drops PRR_head and cannot report it.
  const merged = await mergePr(baseOptions(), makeRuntime({
    maxCopilotRounds: 3,
    reviews,
    dispositionComments: [dispositionRecord({ reviewId: "PRR_head" }), { ...dispositionRecord({ reviewId: "PRR_old" }), id: 902 }],
    evidence: { ok: true, sizeOutcome: "pass", touchesT1: false, failures: [], draftGate: { verdict: "clean", headSha: MID_HEAD, updatedAt: "2026-01-02T00:00:00Z" } },
  }).runtime);
  assert.equal(merged.merged, true);
  assert.equal(merged.copilotBodyDisposition.reviewId, "PRR_head");
});

test("merge-pr default evidence probe shells the same detect-checkpoint-evidence script as gate-evidence CI", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../../scripts/github/merge-pr.mts", import.meta.url), "utf8");
  assert.match(source, /new URL\("\.\/detect-checkpoint-evidence\.mts", import\.meta\.url\)/u);
});

// ---- retrospective_checkpoint precondition (#2488) ----
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { buildResolveDevLoopStartupResult } from "../../scripts/loop/resolve-dev-loop-startup.mts";
import { resolvePendingRetrospectives } from "../../scripts/loop/_retrospective-checkpoint.mts";
import { initGitFixture, resolverTestEnv, runGitFixture } from "../_helpers.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RETRO_MERGE_COMMIT = "bbbb1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const RETRO_CONFIG = { workflow: { requireRetrospective: true } };

function retroRuntime({ configExtra = RETRO_CONFIG, record } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "merge-pr-retro-"));
  // Hermetic: the fixture is its own git repo with a known origin, so repo-root
  // and repo-slug resolution never depend on the host checkout.
  execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: dir, stdio: "ignore" });
  if (record !== undefined) {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "dev-loop-retrospective-checkpoint.json"), typeof record === "string" ? record : JSON.stringify(record));
  }
  const made = makeRuntime({ configExtra });
  made.runtime.cwd = dir;
  return { ...made, dir };
}

async function refusal(runtime) {
  let threw = null;
  try { await mergePr(baseOptions(), runtime); } catch (e) { threw = e; }
  assert.ok(threw, "merge must be refused");
  return threw;
}

test("retrospective_checkpoint: an undischarged earlier retro refuses and names the PR and full merge commit", async () => {
  const { runtime, calls, dir } = retroRuntime({ record: { state: "required", identity: { repo: "mfittko/dev-loops", prNumber: 2679, mergeCommit: RETRO_MERGE_COMMIT } } });
  try {
    const threw = await refusal(runtime);
    const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "retrospective_checkpoint");
    assert.ok(failure, JSON.stringify(threw.mergePrFailure));
    assert.ok(failure.reason.includes("#2679") && failure.reason.includes(RETRO_MERGE_COMMIT), failure.reason);
    assert.ok(!calls.runChild.some((c) => c.args[0] === "pr" && c.args[1] === "merge"), "no gh pr merge call");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("retrospective_checkpoint: identity-less and malformed records refuse naming the reason and recorded state", async () => {
  const cases = [
    [{ state: "required" }, "checkpoint_identity_missing", "required"],
    ["{not json", "checkpoint_unreadable", "unreadable"],
    [[], "checkpoint_malformed", "malformed"],
  ];
  for (const [record, reason, state] of cases) {
    const { runtime, dir } = retroRuntime({ record });
    try {
      const threw = await refusal(runtime);
      const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "retrospective_checkpoint");
      assert.ok(failure && failure.reason.includes(reason) && failure.reason.includes(`state ${state}`), JSON.stringify(failure));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("retrospective_checkpoint: an empty pendingRetrospectives result (evaluator stubbed) allows the merge", async () => {
  for (const checkpointState of ["complete", "skipped"]) {
    const { runtime, calls } = makeRuntime({ configExtra: RETRO_CONFIG });
    runtime.resolvePendingRetrospectives = () => ({ checkpointState, pendingRetrospectives: [] });
    const result = await mergePr(baseOptions(), runtime);
    assert.equal(result.merged, true);
    assert.equal(calls.runChild.length, 1);
  }
});

test("retrospective_checkpoint: a failed association lookup surfaces the helper's pending entry", async () => {
  const { runtime } = makeRuntime({ configExtra: RETRO_CONFIG });
  runtime.resolvePendingRetrospectives = () => ({ checkpointState: "missing", pendingRetrospectives: [{ pr: null, mergeCommit: null, reason: "ancestry_or_association_unverifiable" }] });
  const threw = await refusal(runtime);
  assert.match(threw.mergePrFailure.failures.find((f) => f.precondition === "retrospective_checkpoint").reason, /ancestry_or_association_unverifiable/);
});

test("retrospective_checkpoint: with requireRetrospective unset or false nothing is read and no precondition is evaluated", async () => {
  for (const configExtra of [{}, { workflow: { requireRetrospective: false } }]) {
    const { runtime } = makeRuntime({ configExtra });
    runtime.resolvePendingRetrospectives = () => { throw new Error("must not be called"); };
    const result = await mergePr(baseOptions(), runtime);
    assert.equal(result.merged, true);
  }
});

test("retrospective_checkpoint: startup and merge-pr report the same pending entry for one record", async () => {
  const records = [
    { state: "required", identity: { repo: "mfittko/dev-loops", prNumber: 2679, mergeCommit: RETRO_MERGE_COMMIT } },
    { state: "required", identity: { repo: "other/elsewhere", prNumber: 7, mergeCommit: RETRO_MERGE_COMMIT } },
    { state: "required" },
  ];
  for (const record of records) {
    const { runtime, dir } = retroRuntime({ record });
    try {
      const startup = await buildResolveDevLoopStartupResult({
        currentState: { target: { kind: "local_branch", branch: "feature/x" }, ownership: "local", nextActor: "local", status: "active", authorization: "needs_confirmation" },
        artifactState: "not_applicable",
        loopState: "active",
      }, { env: resolverTestEnv(), cwd: dir, config: RETRO_CONFIG });
      const threw = await refusal(runtime);
      const failure = threw.mergePrFailure.failures.find((f) => f.precondition === "retrospective_checkpoint");
      const [entry] = startup.bundle.pendingRetrospectives;
      assert.equal(startup.bundle.pendingRetrospectives.length, 1);
      const expected = entry.pr === null
        ? `reason ${entry.reason}, recorded checkpoint state required`
        : `PR #${entry.pr} (merge commit ${entry.mergeCommit})`;
      assert.ok(failure.reason.includes(expected), `${expected} :: ${failure.reason}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("retrospective_checkpoint: a real complete record runs through the shared evaluator", async () => {
  const record = {
    state: "complete",
    identity: { repo: "mfittko/dev-loops", prNumber: 2679, mergeCommit: RETRO_MERGE_COMMIT },
    provenance: { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/record.json" },
  };
  for (const [stale, merged] of [[false, true], [true, false]]) {
    const { runtime, dir } = retroRuntime({ record });
    runtime.resolvePendingRetrospectives = (args) => resolvePendingRetrospectives({
      ...args,
      resolveHasNewerMerge: () => ({ stale, pending: null, reason: stale ? "newer_merge_unidentified" : null }),
    });
    try {
      if (merged) {
        assert.equal((await mergePr(baseOptions(), runtime)).merged, true);
      } else {
        const threw = await refusal(runtime);
        assert.match(threw.mergePrFailure.failures.find((f) => f.precondition === "retrospective_checkpoint").reason, /newer_merge_unidentified/);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("base_not_integrated refuses a head that does not contain origin/<base> and merges one that does", async () => {
  const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main" } });
  const asked = [];
  runtime.isAncestor = (opts) => { asked.push({ base: opts.base, head: opts.head }); return false; };
  await assert.rejects(() => mergePr(baseOptions(), runtime), /base_not_integrated \(.*GATE-EXEC-BASE-REFRESH/);
  // One read before the evidence (patch-id gate), one for the refusal after the ADR step.
  assert.deepEqual(asked, [{ base: "origin/main", head: HEAD }, { base: "origin/main", head: HEAD }]);
  assert.equal(mergeCalls(calls).length, 0);

  const ok = makeRuntime({ prView: { baseRefName: "main" } });
  ok.runtime.isAncestor = () => true;
  assert.equal((await mergePr(baseOptions(), ok.runtime)).merged, true);
  assert.equal(mergeCalls(ok.calls).length, 1);
});

test("base_not_integrated fails closed when the fetch or the ancestry check throws", async () => {
  for (const key of ["fetchPrHead", "isAncestor"]) {
    const { runtime, calls } = makeRuntime({ prView: { baseRefName: "main" } });
    runtime[key] = () => { throw new Error("git exploded"); };
    await assert.rejects(() => mergePr(baseOptions(), runtime), /base_not_integrated \(could not verify.*git exploded/);
    assert.equal(mergeCalls(calls).length, 0);
  }
});

test("defaultIsAncestor answers true, false, and throws on a bad ref in a real repo", () => {
  const dir = mkdtempSync(join(tmpdir(), "is-ancestor-"));
  try {
  const git = (...args) => runGitFixture(dir, ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "1");
  git("add", "a");
  git("commit", "-q", "-m", "one");
  const first = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "side");
  writeFileSync(join(dir, "b"), "2");
  git("add", "b");
  git("commit", "-q", "-m", "two");
  const side = git("rev-parse", "HEAD");
  assert.equal(defaultIsAncestor({ base: first, head: side, repoRoot: dir }), true);
  assert.equal(defaultIsAncestor({ base: side, head: side, repoRoot: dir }), true);
  assert.equal(defaultIsAncestor({ base: side, head: first, repoRoot: dir }), false);
  assert.throws(() => defaultIsAncestor({ base: "no-such-ref", head: side, repoRoot: dir }));
  // The rows of the gitEnvNoDirOverrides table: an inherited one does not redirect the merge reads.
  const reads = () => [defaultIsAncestor({ base: first, head: side, repoRoot: dir }), defaultReadMergeDiff({ base: first, head: side, repoRoot: dir }), defaultComputePatchId({ base: first, head: side, repoRoot: dir })];
  const clean = reads();
  assert.ok(clean[2]);
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    const saved = process.env[key];
    process.env[key] = join(dir, "no-such");
    try {
      assert.deepEqual(reads(), clean, key);
    } finally {
      if (saved === undefined) delete process.env[key]; else process.env[key] = saved;
    }
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultComputePatchId counts whitespace and binary changes and survives a base-only refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-id-"));
  try {
    const git = (...args) => runGitFixture(dir, ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    const commitFile = (name, content, msg) => { writeFileSync(join(dir, name), content); git("add", name); git("commit", "-q", "-m", msg); };
    git("init", "-q", "-b", "main");
    commitFile("a.txt", "x\n", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const idAt = (branch, name, content) => {
      git("checkout", "-q", "-B", branch, "refs/remotes/origin/main");
      commitFile(name, content, branch);
      return defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir });
    };
    const spaced = idAt("ws1", "f.txt", "a b\n");
    const unspaced = idAt("ws2", "f.txt", "a  b\n");
    const binA = idAt("bin1", "f.bin", Buffer.from([0, 1, 2, 3]));
    const binB = idAt("bin2", "f.bin", Buffer.from([0, 1, 2, 4]));
    assert.ok(spaced && unspaced && binA && binB);
    assert.notEqual(spaced, unspaced);
    assert.notEqual(binA, binB);
    git("checkout", "-q", "ws1");
    const before = defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir });
    git("checkout", "-q", "-B", "other", "refs/remotes/origin/main");
    commitFile("other.txt", "o\n", "base-only");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("checkout", "-q", "ws1");
    git("merge", "-q", "--no-edit", "origin/main");
    assert.equal(defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir }), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultComputePatchId binds position and bytes, ignores local diff config and fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-id-"));
  try {
    const git = (...args) => runGitFixture(dir, ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    const commitFile = (name, content, msg) => { writeFileSync(join(dir, name), content); git("add", name); git("commit", "-q", "-m", msg); };
    git("init", "-q", "-b", "main");
    commitFile("f.js", "function a() {\n  check();\n}\nfunction b() {\n  check();\n}\n", "base");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const idAt = (branch, name, content) => {
      git("checkout", "-q", "-B", branch, "refs/remotes/origin/main");
      commitFile(name, content, branch);
      return defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir });
    };
    const inA = idAt("in-a", "f.js", "function a() {\n  check();\n  return true;\n}\nfunction b() {\n  check();\n}\n");
    const inB = idAt("in-b", "f.js", "function a() {\n  check();\n}\nfunction b() {\n  check();\n  return true;\n}\n");
    assert.ok(inA && inB);
    assert.notEqual(inA, inB, "relocating an added line changes the id");
    const latinE9 = idAt("l1", "l.txt", Buffer.from([0x63, 0x61, 0xe9, 0x0a]));
    const latinE8 = idAt("l2", "l.txt", Buffer.from([0x63, 0x61, 0xe8, 0x0a]));
    assert.notEqual(latinE9, latinE8, "two non-UTF-8 bytes give distinct ids");
    git("checkout", "-q", "in-a");
    const plain = defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir });
    git("config", "diff.noprefix", "true");
    assert.equal(defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir }), plain, "diff.noprefix leaves the id unchanged");
    writeFileSync(join(dir, ".gitattributes"), "*.js -diff\n");
    assert.equal(defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir }), plain, "an uncommitted working-tree .gitattributes leaves the id unchanged");
    mkdirSync(join(dir, ".git", "info"), { recursive: true });
    writeFileSync(join(dir, ".git", "info", "attributes"), "*.js -diff\n");
    assert.equal(defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir }), plain, "a local info/attributes line leaves the id unchanged");
    const tpl = join(dir, "tpl");
    mkdirSync(join(tpl, "info"), { recursive: true });
    writeFileSync(join(tpl, "info", "attributes"), "*.js -diff\n");
    const prevTpl = process.env.GIT_TEMPLATE_DIR;
    process.env.GIT_TEMPLATE_DIR = tpl;
    try {
      assert.equal(defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir }), plain, "an init template with info/attributes leaves the id unchanged");
    } finally {
      if (prevTpl === undefined) delete process.env.GIT_TEMPLATE_DIR; else process.env.GIT_TEMPLATE_DIR = prevTpl;
    }
    assert.equal(defaultComputePatchId({ base: "origin/no-such-ref", head: "HEAD", repoRoot: dir }), null, "a git error fails closed");
    const gitlinkId = (branch, sha) => {
      git("checkout", "-q", "-B", branch, "refs/remotes/origin/main");
      git("update-index", "--add", "--cacheinfo", `160000,${sha},sub`);
      git("commit", "-q", "-m", branch);
      return defaultComputePatchId({ base: "origin/main", head: "HEAD", repoRoot: dir });
    };
    const prevEnv = { c: process.env.GIT_CONFIG_COUNT, k: process.env.GIT_CONFIG_KEY_0, v: process.env.GIT_CONFIG_VALUE_0 };
    Object.assign(process.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.ignoreSubmodules", GIT_CONFIG_VALUE_0: "all" });
    try {
      const g1 = gitlinkId("g1", "1".repeat(40));
      const g2 = gitlinkId("g2", "2".repeat(40));
      assert.ok(g1 && g2);
      assert.notEqual(g1, g2, "a gitlink-only change keeps distinct ids under an injected diff.ignoreSubmodules=all");
    } finally {
      for (const [name, value] of [["GIT_CONFIG_COUNT", prevEnv.c], ["GIT_CONFIG_KEY_0", prevEnv.k], ["GIT_CONFIG_VALUE_0", prevEnv.v]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDetectEvidenceArgv adds --patch-id only for a non-empty patchId, and mergePr forwards the computed id", async () => {
  const id = "c".repeat(40);
  const argv = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, patchId: id });
  assert.deepEqual(argv.slice(-2), ["--patch-id", id]);
  assert.equal(buildDetectEvidenceArgv({ repo: "o/r", pr: 5, patchId: null }).includes("--patch-id"), false);
  assert.equal(buildDetectEvidenceArgv({ repo: "o/r", pr: 5, patchId: "" }).includes("--patch-id"), false);
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, comments: [] });
  const seen = [];
  const detect = runtime.detectEvidence;
  runtime.detectEvidence = async (opts) => { seen.push(opts.patchId); return detect(opts); };
  runtime.computePatchId = () => id;
  await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch(() => {});
  assert.deepEqual(seen, [id]);
});

test("defaultFetchPrHead fetches the base with an explicit refspec so a restricted remote.origin.fetch cannot leave a stale ref", () => {
  const calls = [];
  defaultFetchPrHead({ pr: 7, baseRefName: "main", repoRoot: "/repo" }, (cmd, args) => { calls.push([cmd, ...args]); });
  assert.deepEqual(calls[0], ["git", "fetch", "origin", "--", "+refs/heads/main:refs/remotes/origin/main"]);
  assert.deepEqual(calls[1], ["git", "fetch", "origin", "--", "pull/7/head"]);
});

test("the refusal ancestry check runs after the ADR step and the single fetch; the patch-id gate reads it right after the fetch", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const order = [];
  runtime.fetchPrHead = () => { order.push("fetch"); };
  runtime.evaluateAdrTripwire = async () => { order.push("adr"); return { outcome: "pass" }; };
  runtime.isAncestor = () => { order.push("ancestry"); return true; };
  await mergePr(baseOptions(), runtime);
  assert.deepEqual(order, ["fetch", "ancestry", "adr", "ancestry"]);
});

test("the evidence detector receives the PR base branch so the cap-fixed proof can be evaluated", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  const seen = [];
  const detect = runtime.detectEvidence;
  runtime.detectEvidence = async (opts) => { seen.push(opts.baseRefName); return detect(opts); };
  await mergePr(baseOptions(), runtime);
  assert.deepEqual(seen, ["main"]);
});

test("buildDetectEvidenceArgv passes --operator-focus-file only when a path is given, and mergePr forwards it", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "merge-focus-fwd-"));
  try {
    const file = path.join(dir, "focus.json");
    await writeFile(file, JSON.stringify({ items: [] }));
    const { runtime } = makeRuntime();
    const seen = [];
    const detect = runtime.detectEvidence;
    runtime.detectEvidence = async (opts) => { seen.push(opts.operatorFocusFile); return detect(opts); };
    await mergePr(baseOptions({ operatorFocusFile: file }), runtime).catch(() => {});
    assert.deepEqual(seen, [file]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const argv = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, operatorFocusFile: "tmp/focus.json" });
  assert.equal(argv[argv.indexOf("--operator-focus-file") + 1], "tmp/focus.json");
  assert.equal(buildDetectEvidenceArgv({ repo: "o/r", pr: 5 }).includes("--operator-focus-file"), false);
});

test("--help says the focus file closes reject: act items at the act-list check", async () => {
  const out = [];
  assert.equal(await main(["--help"], { stdout: { write: (s) => out.push(s) } }), 0);
  assert.match(out.join(""), /act-list check.*reject:|reject:.*act-list check/s);
});

test("buildDetectEvidenceArgv adds --base-ref-name only for a non-empty base ref", () => {
  const withBase = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, baseRefName: "main" });
  assert.deepEqual(withBase.slice(-2), ["--base-ref-name", "main"]);
  const without = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, baseRefName: "" });
  assert.equal(without.includes("--base-ref-name"), false);
});

test("buildDetectEvidenceArgv adds the head-declared keys and their sha only for a non-empty key list", () => {
  const sha = "d".repeat(40);
  const argv = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, headDeclaredKeys: ["ci.headsNeverCheckless"], headDeclaredKeysSha: sha });
  assert.deepEqual(argv.slice(-2), ['--head-declared-keys={"declaredKeys":["ci.headsNeverCheckless"]}', `--head-declared-keys-sha=${sha}`]);
  const empty = buildDetectEvidenceArgv({ repo: "o/r", pr: 5, headDeclaredKeys: [], headDeclaredKeysSha: sha });
  assert.equal(empty.some((a) => a.startsWith("--head-declared-keys")), false);
});

test("mergePr passes the head-declared keys fetched for the current head to the evidence detector", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, comments: [] });
  const fetched = [];
  const seen = [];
  runtime.fetchHeadDeclaredKeys = async (opts) => { fetched.push(opts.headSha); return ["ci.headsNeverCheckless"]; };
  const detect = runtime.detectEvidence;
  runtime.detectEvidence = async (opts) => { seen.push([opts.headDeclaredKeys, opts.headDeclaredKeysSha]); return detect(opts); };
  await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch(() => {});
  assert.deepEqual(fetched, [HEAD]);
  assert.deepEqual(seen, [[["ci.headsNeverCheckless"], HEAD]]);
});

test("a hanging head-declared-keys child is killed at the timeout and the fetch yields no keys", async () => {
  await assert.rejects(() => boundedUnzipExec("sleep", ["5"], 50));
  const artifact = { id: 7, name: `head-declared-keys-${HEAD}`, workflow_run: { head_sha: HEAD } };
  const { fetch } = fakeGitHubFetch({
    "POST /graphql": { data: { repository: { pullRequest: { headRefOid: HEAD } } } },
    "GET /repos/o/r/actions/artifacts": { artifacts: [artifact], total_count: 1 },
    "GET /repos/o/r/actions/artifacts/7/zip": new Response(null, { status: 302, headers: { location: "https://blob.example/signed", "content-type": "text/html;charset=utf-8" } }),
    "GET /signed": new Response("zip-bytes"),
  });
  fetch[Symbol.for("dev-loops.fake-github")] = true;
  const previous = globalThis.fetch;
  globalThis.fetch = fetch;
  let unzips = 0;
  try {
    const keys = await fetchHeadDeclaredKeys({ repo: "o/r", pr: 1, headSha: HEAD, exec: () => { unzips += 1; return boundedUnzipExec("sleep", ["5"], 50); } });
    assert.deepEqual(keys, []);
    assert.equal(unzips, 1);
  } finally {
    globalThis.fetch = previous;
  }
});

test("an empty fetched key set keeps the config_load_failed gate_evidence failure and names its recovery", async () => {
  const evidence = { ok: false, sizeOutcome: null, touchesT1: null, failures: ["config_load_failed: unknown key ci.headsNeverCheckless"] };
  const { runtime } = makeRuntime({ evidence, comments: [] });
  const seen = [];
  const detect = runtime.detectEvidence;
  runtime.detectEvidence = async (opts) => { seen.push(opts.headDeclaredKeys); return detect(opts); };
  await assert.rejects(
    () => mergePr(baseOptions({ standingAuthorization: false }), runtime),
    /gate_evidence.*config_load_failed: unknown key ci\.headsNeverCheckless; recovery: when the head schema declares the key, rerun the head's pull_request Gate evidence run \(gh run rerun <run-id>\) or push a new commit, then call merge-pr again; otherwise remove the key from \.devloops/s,
  );
  assert.deepEqual(seen, [[]]);
});

const ESCALATED_EVIDENCE = { ok: true, sizeOutcome: "escalate", touchesT1: false, failures: [] };

test("parse: --check makes --human-approved-by optional", () => {
  const o = parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--check"]);
  assert.equal(o.check, true);
  assert.equal(o.humanApprovedBy, undefined);
  assert.throws(() => parseMergePrCliArgs(["--repo", "o/r", "--pr", "5", "--check", "--human-approved-by", "no good"]), /real GitHub login/);
});

test("--check on the PR 2630 shape (escalated, no approval comment) reports every failure and never writes", async () => {
  const { runtime, calls } = makeRuntime({ evidence: ESCALATED_EVIDENCE, prView: { title: "wip: x" } });
  runtime.isAncestor = () => false;
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: false }), runtime);
  assert.equal(result.check, true);
  assert.equal(result.ok, false);
  assert.equal(result.merged, false);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.approvalPath, "comment_marker");
  assert.equal(result.approveMergeLine, `approve merge ${HEAD}`);
  assert.equal(result.sizeClass, "escalate");
  const names = result.failures.map((f) => f.precondition);
  for (const expected of ["title_markers", "size_budget_human_approval", "merge_approval", "base_not_integrated"]) assert.ok(names.includes(expected), `${expected} in ${names}`);
  assert.equal(calls.runChild.length, 0, "no merge, comment or write");
  assert.equal(calls.comments.length, 0);
});

const PATCH_ID = "c".repeat(40);
test("a patch-id marker approves a changed head when the head contains the base (AC1)", async () => {
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${OLD_HEAD} patch-id ${PATCH_ID}` }],
  });
  runtime.computePatchId = () => PATCH_ID;
  const result = await mergePr(baseOptions({ standingAuthorization: false }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.approvalVia, "comment_marker");
  assert.equal(result.approvalMatch, "patch_id");
});

test("a patch-id marker for a different patch-id is refused with the stale-approval reason (AC2)", async () => {
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${OLD_HEAD} patch-id ${"d".repeat(40)}` }],
  });
  runtime.computePatchId = () => PATCH_ID;
  const threw = await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch((e) => e);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "merge_approval" && /no fresh mfittko approval on head/.test(f.reason)));
});

// mode: "record" (marked comment with its record), "forge" (marked comment, made-up id) or "typed" (hand-typed line while the hook key exists).
async function askApprovalRuntime({ mode }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pr-ask-merge-"));
  // Without the harness markers: an inherited one would make the merge consume from the real approval directory.
  const env = { ...process.env, DEV_LOOPS_GH_STUB: "1", CLAUDECODE: undefined,[NATIVE_PI_SESSION_MARKER]: undefined, CODEX_THREAD_ID: undefined, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(dir, "approvals") };
  const text = buildApprovalQuestion({ repo: "mfittko/dev-loops", pr: 5, headSha: OLD_HEAD, patchId: PATCH_ID });
  const q = { question: text, options: [{ label: "Yes", description: "Approve this merge" }, { label: "No", description: "Do not merge" }], multiSelect: false };
  const approval = extractYesAnswer({ tool_input: { questions: [q] }, tool_response: { answers: { [text]: "Yes" } } }, "approval");
  // Every mode writes one record, so the hook key exists: a made-up id or a typed line is then refused. Without a key a reader passes the comment through.
  const written = writeApprovalRecord({ approval }, env);
  const body = mode === "typed" ? `approve merge ${OLD_HEAD} patch-id ${PATCH_ID}` : buildApprovalComment({ id: mode === "forge" ? "f".repeat(64) : written.id, headSha: OLD_HEAD, patchId: PATCH_ID });
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body }],
  });
  runtime.env = env;
  runtime.computePatchId = () => PATCH_ID;
  return runtime;
}

test("a hook-marked approval comment with its harness record approves an escalated merge (MERGE-ASK-APPROVAL)", async () => {
  const result = await mergePr(baseOptions({ standingAuthorization: false }), await askApprovalRuntime({ mode: "record" }));
  assert.equal(result.ok, true);
  assert.equal(result.approvalMatch, "patch_id");
});

for (const mode of ["forge", "typed"]) {
  test(`an approve-merge comment without a harness record fails closed with a recovery (${mode})`, async () => {
    const threw = await mergePr(baseOptions({ standingAuthorization: false }), await askApprovalRuntime({ mode })).catch((e) => e);
    for (const precondition of ["merge_approval", "size_budget_human_approval"]) {
      assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === precondition && /Recovery: ask the operator the approval question again/.test(f.reason)), precondition);
    }
  });
}

test("the base-moved refusal recovery asks the approval question again (MERGE-ASK-APPROVAL)", async () => {
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${OLD_HEAD} patch-id ${PATCH_ID}` }],
  });
  // The first id authorizes the merge; the refreshed id after the ADR step differs (the base moved).
  let calls = 0;
  runtime.computePatchId = () => (++calls === 1 ? PATCH_ID : "e".repeat(40));
  const threw = await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch((e) => e);
  const reason = threw.mergePrFailure.failures.find((f) => f.precondition === "base_not_integrated").reason;
  assert.match(reason, /the base moved/);
  assert.match(reason, /ask the approval question again with the new head and patch-id/);
  assert.match(reason, /without the hook key/);
});

test("a patch-id marker is refused when the base is not contained (no patch-id computed)", async () => {
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${OLD_HEAD} patch-id ${PATCH_ID}` }],
  });
  runtime.isAncestor = () => false;
  runtime.computePatchId = () => { throw new Error("must not run"); };
  const threw = await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch((e) => e);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "merge_approval"));
});

test("--check reports approvalMatch and the patch-id approve-merge line (AC4)", async () => {
  const matched = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    comments: [{ user: { login: "mfittko" }, body: `approve merge ${OLD_HEAD} patch-id ${PATCH_ID}` }],
  });
  matched.runtime.computePatchId = () => PATCH_ID;
  const hit = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: false }), matched.runtime);
  assert.equal(hit.approvalMatch, "patch_id");
  assert.equal(hit.approveMergeLine, `approve merge ${HEAD} patch-id ${PATCH_ID}`);
  const head = makeRuntime({ evidence: ESCALATED_EVIDENCE, comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }] });
  const bare = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: false }), head.runtime);
  assert.equal(bare.approvalMatch, "head");
  const none = makeRuntime({ evidence: ESCALATED_EVIDENCE });
  const missing = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: false }), none.runtime);
  assert.equal(missing.approvalMatch, null);
});

test("--check without an approver passes a drain PR under a standing authorization and names the path", async () => {
  const { runtime, calls } = makeRuntime();
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: undefined }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.mergeClass, "drain");
  assert.equal(result.approvalPath, "standing_authorization");
  assert.equal(result.approveMergeLine, null);
  assert.equal(result.approverAssumed, true);
  assert.equal(calls.runChild.length, 0);
});

test("--check is not ok when GitHub reports mergeStateStatus BLOCKED", async () => {
  const { runtime } = makeRuntime({ prView: { mergeStateStatus: "BLOCKED" } });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: undefined }), runtime);
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((f) => f.precondition === "merge_state_blocked"));
});

test("--check with unreadable gate evidence reports a null mergeClass and sizeClass and keeps the gate_evidence failure", async () => {
  const { runtime } = makeRuntime({ evidence: { ok: false, sizeOutcome: null, touchesT1: false, failures: ["gate evidence unreadable"] } });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko" }), runtime);
  assert.equal(result.mergeClass, null);
  assert.equal(result.sizeClass, null);
  assert.equal(result.approverAssumed, false);
  assert.ok(result.failures.some((f) => f.precondition === "gate_evidence"));
});

test("--check reports human_review when a head-pinned APPROVED review satisfies it", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, reviews: [{ user: { login: "mfittko" }, state: "APPROVED", commit_id: HEAD }] });
  const result = await mergePr(baseOptions({ check: true, standingAuthorization: false }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.approvalPath, "human_review");
});

test("a refused non-check run on the PR 2928 shape names escalated, the exact line and the size class", async () => {
  const { runtime, calls } = makeRuntime({ evidence: ESCALATED_EVIDENCE });
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), runtime); } catch (e) { threw = e; }
  const failure = threw.mergePrFailure;
  assert.equal(failure.mergeClass, "escalated");
  assert.equal(failure.approvalPath, "comment_marker");
  assert.equal(failure.approveMergeLine, `approve merge ${HEAD}`);
  assert.equal(failure.sizeClass, "escalate");
  assert.equal(mergeCalls(calls).length, 0);
});

test("a non-check run on the PR 2928 shape with a failing PR head fetch still names the approval line and size class", async () => {
  const { runtime, calls } = makeRuntime({ evidence: ESCALATED_EVIDENCE });
  runtime.fetchPrHead = () => { throw new Error("network down"); };
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), runtime); } catch (e) { threw = e; }
  const failure = threw.mergePrFailure;
  assert.equal(failure.failures[0].precondition, "base_not_integrated");
  assert.equal(failure.mergeClass, "escalated");
  assert.equal(failure.approvalPath, "comment_marker");
  assert.equal(failure.approveMergeLine, `approve merge ${HEAD}`);
  assert.equal(failure.sizeClass, "escalate");
  assert.equal(mergeCalls(calls).length, 0);
});

test("a non-check refusal with evidence for another head reports null sizeClass and mergeClass", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, evidenceHead: "b".repeat(40) });
  let threw = null;
  try { await mergePr(baseOptions({ standingAuthorization: false }), runtime); } catch (e) { threw = e; }
  const failure = threw.mergePrFailure;
  assert.ok(failure.failures.some((f) => f.precondition === "gate_evidence"));
  assert.equal(failure.sizeClass ?? null, null);
  assert.equal(failure.mergeClass, null);
});

test("main --check exits 0 and prints the JSON when preconditions fail", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE });
  const out = captureStream();
  const code = await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--check"], { ...runtime, stdout: out });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out.get()).mergeClass, "escalated");
});

test("an APPROVED review followed by a later PENDING draft still passes the merge gate", async () => {
  const { runtime } = makeRuntime({
    evidence: ESCALATED_EVIDENCE,
    reviews: [
      { user: { login: "mfittko" }, state: "APPROVED", commit_id: HEAD },
      { user: { login: "mfittko" }, state: "PENDING", commit_id: HEAD },
    ],
  });
  const result = await mergePr(baseOptions({ standingAuthorization: false }), runtime);
  assert.equal(result.ok, true);
  assert.equal(result.approvalVia, "approved_review");
});

test("a merge posts a record comment naming approvalVia, approver and head, and no approve-merge line", async () => {
  for (const [via, runtimeArgs, options] of [
    ["standing_authorization", {}, {}],
    ["comment_marker", { evidence: ESCALATED_EVIDENCE, comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }] }, { standingAuthorization: false }],
  ]) {
    const { runtime, calls } = makeRuntime(runtimeArgs);
    await mergePr(baseOptions(options), runtime);
    assert.equal(calls.comments.length, 1);
    const body = calls.comments[0].body;
    assert.ok(body.includes(via) && body.includes("mfittko") && body.includes(HEAD), body);
    assert.ok(!/^\s*approve merge/im.test(body));
  }
});

test("a failing record comment never changes ok or merged", async () => {
  const { runtime } = makeRuntime();
  runtime.postMergeComment = async () => { throw new Error("comment api down"); };
  const stderr = captureStream();
  const result = await mergePr(baseOptions(), { ...runtime, stderr });
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.match(stderr.get(), /merge record comment failed: comment api down/);
});

test("a non-zero default record comment logs one stderr line and never changes ok or merged", async () => {
  const { runtime } = makeRuntime();
  const inner = runtime.runChild;
  runtime.runChild = async (cmd, args, env) => (args[0] === "issue" && args[1] === "comment" ? { stdout: "", stderr: "HTTP 403", code: 1 } : inner(cmd, args, env));
  delete runtime.postMergeComment;
  const stderr = captureStream();
  const result = await mergePr(baseOptions(), { ...runtime, stderr });
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(stderr.get().split("\n").filter((l) => l.includes("merge record comment failed")).length, 1);
  assert.match(stderr.get(), /merge record comment failed: .*HTTP 403/);
});

test("--check under humanMergeOnly reports a human_merge_only failure with the class and writes nothing; a non-check run still refuses", async () => {
  const { runtime, calls } = makeRuntime({ humanMergeOnly: true, evidence: ESCALATED_EVIDENCE });
  const result = await mergePr(baseOptions({ check: true, standingAuthorization: false }), runtime);
  assert.equal(result.ok, false);
  assert.equal(result.humanMergeOnly, true);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.approvalPath, "comment_marker");
  assert.ok(result.failures.some((f) => f.precondition === "human_merge_only"));
  assert.equal(calls.runChild.length, 0, "no merge or write under --check");
  assert.equal(calls.comments.length, 0);
  const refused = makeRuntime({ humanMergeOnly: true });
  const threw = await mergePr(baseOptions(), refused.runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.humanMergeOnly, true);
});

test("--check --stable-release with unreadable gate evidence keeps mergeClass escalated and nulls sizeClass", async () => {
  const { runtime } = makeRuntime({ evidence: { ok: false, sizeOutcome: null, touchesT1: false, failures: ["gate evidence unreadable"] } });
  const result = await mergePr(baseOptions({ check: true, stableRelease: true }), runtime);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.sizeClass, null);
});

test("--check nulls mergeClass and sizeClass when the evidence belongs to another head", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, evidenceHead: "b".repeat(40) });
  const result = await mergePr(baseOptions({ check: true }), runtime);
  assert.equal(result.mergeClass, null);
  assert.equal(result.sizeClass, null);
  assert.ok(result.failures.some((f) => f.precondition === "gate_evidence"));
});

test("--check reports a base fetch failure as one base_not_integrated failure instead of throwing", async () => {
  const { runtime } = makeRuntime({ prView: { baseRefName: "main", body: "b" } });
  runtime.fetchPrHead = () => { throw new Error("network down"); };
  const result = await mergePr(baseOptions({ check: true }), runtime);
  assert.equal(result.ok, false);
  assert.equal(result.failures.filter((f) => f.precondition === "base_not_integrated").length, 1);
});

test("a non-check mergePr without humanApprovedBy refuses on human_approver", async () => {
  const { runtime, calls } = makeRuntime();
  const threw = await mergePr(baseOptions({ humanApprovedBy: undefined }), runtime).catch((e) => e);
  assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "human_approver"));
  assert.equal(mergeCalls(calls).length, 0);
});

test("--check without an approver does not match an approval by a real account named like the old placeholder", async () => {
  const { runtime } = makeRuntime({ evidence: ESCALATED_EVIDENCE, comments: [{ user: { login: "check-without-approver" }, body: `approve merge ${HEAD}` }] });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: undefined, standingAuthorization: false }), runtime);
  assert.equal(result.ok, false);
  assert.equal(result.approverAssumed, true);
  assert.equal(result.approvalPath, "comment_marker");
  assert.ok(result.failures.some((f) => f.precondition === "merge_approval"));
});

test("buildDetectEvidenceArgv adds --read-only only when asked", () => {
  assert.equal(buildDetectEvidenceArgv({ repo: "o/r", pr: 5, readOnly: true }).includes("--read-only"), true);
  assert.equal(buildDetectEvidenceArgv({ repo: "o/r", pr: 5 }).includes("--read-only"), false);
});

test("--check asks the detector for read-only evidence (no runner heartbeat write); a real run does not", async () => {
  const seen = [];
  for (const check of [true, false]) {
    const { runtime } = makeRuntime();
    const detect = runtime.detectEvidence;
    runtime.detectEvidence = async (opts) => { seen.push(opts.readOnly); return detect(opts); };
    await mergePr(baseOptions({ check, humanApprovedBy: "mfittko" }), runtime).catch(() => {});
  }
  assert.deepEqual(seen, [true, false]);
});

test("--check keeps the escalated class when the detector failed its size-approval gate (escalated, no approval)", async () => {
  const { runtime } = makeRuntime({ evidence: { ok: false, sizeOutcome: "escalate", touchesT1: false, failures: ["size-budget requires a human APPROVED review"] } });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: false }), runtime);
  assert.equal(result.mergeClass, "escalated");
  assert.equal(result.sizeClass, "escalate");
  assert.equal(result.approvalPath, "comment_marker");
});

test("--check fails closed on missing size facts: no confirmed class and no standing_authorization path", async () => {
  const { runtime } = makeRuntime({ evidence: { ok: true, sizeOutcome: null, touchesT1: null, failures: [] } });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko" }), runtime);
  assert.equal(result.mergeClass, null);
  assert.equal(result.approvalPath, null);
  assert.equal(result.approveMergeLine, null);
});

test("--check reports no class or path when the marker has a size outcome but no boolean T1 fact", async () => {
  for (const touchesT1 of [undefined, null]) {
    const { runtime } = makeRuntime({ evidence: { ok: true, sizeOutcome: "pass", touchesT1, failures: [] } });
    const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko", standingAuthorization: true }), runtime);
    assert.equal(result.mergeClass, null);
    assert.equal(result.approvalPath, null);
    assert.equal(result.approveMergeLine, null);
    assert.ok(result.failures.some((f) => f.precondition === "size_budget_human_approval"));
  }
});

test("the default merge record comment aborts a hung request at the timeout bound", async () => {
  useGhBridge(() => new Promise(() => {}));
  const started = Date.now();
  await assert.rejects(defaultPostMergeComment({ repo: "mfittko/dev-loops", pr: 5, body: "b", env: TEST_ENV, timeoutMs: 200 }));
  assert.ok(Date.now() - started < 5000, "the request was aborted at the bound, not awaited to completion");
});

test("a PR carrying the spike no-merge marker is refused before any merge (ADR 0293)", async () => {
  const { runtime, calls } = makeRuntime({ prView: { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" } });
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.match(threw.message, /spike size exemption/u);
  assert.equal(threw.mergePrFailure.failures[0].precondition, "spike_pr");
  assert.equal(threw.mergePrFailure.ok, false);
  assert.equal(calls.runChild.length, 0);
});

test("main --check on a spike-marked PR exits 0 with the check-shaped spike_pr failure and no merge call", async () => {
  const { runtime, calls } = makeRuntime({ prView: { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" } });
  const out = captureStream();
  const code = await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--check"], { ...runtime, stdout: out });
  assert.equal(code, 0);
  const result = JSON.parse(out.get());
  assert.equal(result.ok, false);
  assert.equal(result.check, true);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].precondition, "spike_pr");
  assert.equal(calls.runChild.length, 0);
});

const RUN = (databaseId, status, conclusion) => ({ databaseId, status, conclusion });
const HANG = Symbol("a read that never answers");
const runListCalls = (calls) => calls.ghJson.filter((a) => a[0] === "run" && a[1] === "list");
// Scripts the run-list reads (each entry is a runs array or an Error); the last entry repeats. A fake clock advances with each sleep.
function withRunReads(reads, { intervalMs = 10, timeoutMs = 1000, ...runtimeOptions } = {}) {
  const { runtime, calls } = makeRuntime(runtimeOptions);
  const base = runtime.ghJson;
  const queue = [...reads];
  runtime.ghJson = async (args) => {
    if (args[0] === "run" && args[1] === "list") {
      calls.ghJson.push(args);
      const next = queue.length > 1 ? queue.shift() : queue[0];
      if (next === HANG) return new Promise(() => {});
      if (next instanceof Error) throw next;
      return next;
    }
    return base(args);
  };
  let clock = 0;
  const sleeps = [];
  runtime.now = () => clock;
  runtime.sleep = async (ms) => { sleeps.push(ms); clock += ms; };
  runtime.gateEvidenceWait = { intervalMs, timeoutMs };
  return { runtime, calls, sleeps };
}

test("gate_evidence_run waits for an in-progress run that then succeeds, one run list per poll", async () => {
  const { runtime, calls, sleeps } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "queued", null)], [RUN(2, "completed", "success")]]);
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.equal(runListCalls(calls).length, 3);
  assert.deepEqual(sleeps, [10, 10]);
  assert.deepEqual(runListCalls(calls)[0].slice(0, 9), ["run", "list", "--repo", "mfittko/dev-loops", "--workflow", "gate-evidence.yml", "--commit", HEAD, "--limit"]);
  assert.equal(runListCalls(calls)[0][9], "100");
});

test("gate_evidence_run reads the PR view again after a wait and takes the wait before the other reads", async () => {
  const { runtime, calls } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "success")]]);
  await mergePr(baseOptions(), runtime);
  // One view is one plain read and one read for each list field, so neighbours collapse.
  const order = calls.ghJson.map((a) => (a[0] === "run" ? "run" : a[0] === "pr" ? "view" : "other"))
    .filter((kind, i, all) => kind !== "view" || all[i - 1] !== "view");
  assert.deepEqual(order.slice(0, 4), ["view", "run", "run", "view"]);
});

test("gate_evidence_run ignores a cancelled run newer than a success", async () => {
  const { runtime, calls } = withRunReads([[RUN(9, "completed", "cancelled"), RUN(8, "completed", "success")]]);
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.equal(runListCalls(calls).length, 1);
});

test("gate_evidence_run passes when every run is cancelled (branch protection still guards the status at merge)", async () => {
  const { runtime } = withRunReads([[RUN(9, "completed", "cancelled"), RUN(8, "completed", "cancelled")]]);
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
});

test("gate_evidence_run waits while any run is active, even next to a completed failure", async () => {
  const { runtime, sleeps } = withRunReads([[RUN(6, "completed", "failure"), RUN(7, "queued", null)], [RUN(6, "completed", "failure"), RUN(7, "completed", "success")]]);
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
  assert.deepEqual(sleeps, [10]);

  // An older run 6 is active while the newer run 7 already failed: the wait still happens, then run 7 refuses.
  const older = withRunReads([[RUN(6, "in_progress", null), RUN(7, "completed", "failure")], [RUN(6, "completed", "success"), RUN(7, "completed", "failure")]]);
  await assert.rejects(() => mergePr(baseOptions(), older.runtime), /gate_evidence_run \(.*run 7 /);
  assert.deepEqual(older.sleeps, [10]);
});

test("gate_evidence_run treats a repo without the workflow (HTTP 404) as not applicable", async () => {
  const { runtime } = withRunReads([Object.assign(new Error("gh run list failed: HTTP 404: workflow gate-evidence.yml not found on the default branch"), { code: "GH_API_ERROR" })]);
  const result = await mergePr(baseOptions(), runtime);
  assert.equal(result.merged, true);
});

const OK_ROLLUP = { status: "COMPLETED", conclusion: "SUCCESS" };
const gateStatus = (state) => ({ state, context: "gate-evidence" });
const RECONCILE_CMD = "dev-loops-run --repo-root <checkout> scripts/github/reconcile-gate-evidence-status.mjs --repo mfittko/dev-loops --pr 5";
// Replaces the Nth (1-based) PR view with `patch`, so a test can move the head, the body or the status between reads.
// A view starts with its check-rollup read; the read of the other fields follows and gets the same patch.
function withViewPatches(runtime, patches) {
  const base = runtime.ghJson;
  let views = 0;
  runtime.ghJson = async (args) => {
    const result = await base(args);
    if (args[0] !== "pr" || args[1] !== "view") return result;
    if (args.at(-1) === "headRefOid,statusCheckRollup") views += 1;
    return patches[views] ? { ...result, ...patches[views] } : result;
  };
}
// The refusal's reason and its `recovery` field must carry the same recovery text.
function assertRecovery(error, { reasonPattern, recoveryPattern }) {
  const failure = error.mergePrFailure;
  assert.equal(failure.failures[0].precondition, "gate_evidence_run");
  assert.match(failure.failures[0].reason, reasonPattern);
  assert.match(failure.recovery, recoveryPattern);
  assert.ok(failure.failures[0].reason.endsWith(failure.recovery), "the reason ends with the recovery text");
  return true;
}

test("gate_evidence_run refuses when the head changed during the wait and writes one stderr line", async () => {
  const { runtime } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "success")]]);
  withViewPatches(runtime, { 2: { headRefOid: "f".repeat(40) } });
  let written = "";
  runtime.stderr = { write: (chunk) => { written += chunk; } };
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => {
    assert.match(error.message, /gate_evidence_run \(the head changed from .* while waiting/);
    return assertRecovery(error, { reasonPattern: /the head changed from/, recoveryPattern: /^call merge-pr again to re-gate the new head$/ });
  });
  assert.equal(written.split("\n").filter(Boolean).length, 1);
  assert.match(written, /run 2/);
});

test("gate_evidence_run fails closed on any other GitHub error and on a payload without a run list", async () => {
  const boom = withRunReads([Object.assign(new Error("gh run list failed: HTTP 502"), { code: "GH_API_ERROR" })]);
  await assert.rejects(() => mergePr(baseOptions(), boom.runtime), /HTTP 502/);
  assert.equal(mergeCalls(boom.calls).length, 0);
  const odd = withRunReads([{ runs: [] }]);
  await assert.rejects(() => mergePr(baseOptions(), odd.runtime), /workflow_runs/);
});

test("gate_evidence_run refuses a failed run with the exact reconcile command and the fail-closed exit", async () => {
  const { runtime, calls } = withRunReads([[RUN(1, "completed", "success"), RUN(77, "completed", "failure")]], { prView: { statusCheckRollup: [OK_ROLLUP, gateStatus("FAILURE")] } });
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => {
    assert.match(error.message, /gate_evidence_run \(.*run 77.*completed as failure.*reconcile-gate-evidence-status\.mjs --repo mfittko\/dev-loops --pr \d+.*call merge-pr again/);
    assert.doesNotMatch(error.message, /gh run rerun|edit the/);
    assert.ok(error.mergePrFailure.recovery.includes(`run \`${RECONCILE_CMD}\``));
    return assertRecovery(error, { reasonPattern: /run 77/, recoveryPattern: /evidence-not-satisfied-fail-closed, run merge-pr with --check and fix the other failures it lists/ });
  });
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run names a rerun of a plainly failed run when the head has no gate-evidence status", async () => {
  const { runtime, calls } = withRunReads([[RUN(77, "completed", "failure")]]);
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => {
    assert.doesNotMatch(error.message, /reconcile-gate-evidence-status/);
    return assertRecovery(error, { reasonPattern: /run 77.*failure/, recoveryPattern: /^rerun it with `gh run rerun 77 --repo mfittko\/dev-loops`, then call merge-pr again/ });
  });
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run names the lost-run recovery, never a rerun, for a startup_failure run without a gate-evidence status", async () => {
  const { runtime, calls } = withRunReads([[RUN(77, "completed", "startup_failure")]]);
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => {
    assert.doesNotMatch(error.message, /gh run rerun|reconcile-gate-evidence-status/);
    return assertRecovery(error, { reasonPattern: /run 77.*startup_failure/, recoveryPattern: /^the run cannot be rerun, so start a new run with a gate-verdict event for the head.*lost-run recovery.*, then call merge-pr again/ });
  });
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run names the run approval for public-fork runs and the lost-run recovery otherwise for an action_required run", async () => {
  const { runtime } = withRunReads([[RUN(78, "completed", "action_required")]]);
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => assertRecovery(error, { reasonPattern: /run 78.*action_required/, recoveryPattern: /^approve a public-fork run with `gh api -X POST repos\/mfittko\/dev-loops\/actions\/runs\/78\/approve`, or otherwise start a new run with a gate-verdict event.*lost-run recovery/ }));
});

test("gate_evidence_run merges with a newest skipped or neutral run", async () => {
  for (const conclusion of ["skipped", "neutral"]) {
    const { runtime } = withRunReads([[RUN(3, "completed", "failure"), RUN(4, "completed", conclusion)]]);
    assert.equal((await mergePr(baseOptions(), runtime)).merged, true, conclusion);
  }
});

test("gate_evidence_run refuses a first-read timeout with no known run and the recovery to call again", async () => {
  const { runtime, calls } = withRunReads([HANG], { timeoutMs: 50 });
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => assertRecovery(error, { reasonPattern: /the Gate evidence run read for head .* timed out after \d+s; call merge-pr again$/, recoveryPattern: /^call merge-pr again$/ }));
  assert.equal(mergeCalls(calls).length, 0);
  // The client's 60 s request limit, shortened here, ends the read long before the wait deadline.
  const limited = withRunReads([HANG]);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const bounds = spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 60_000 ? 50 : ms));
  try {
    await assert.rejects(() => mergePr(baseOptions(), limited.runtime), (error) => assertRecovery(error, { reasonPattern: /the Gate evidence run read for head .* timed out at the 60 s request limit; call merge-pr again$/, recoveryPattern: /^call merge-pr again$/ }));
  } finally {
    bounds.mockRestore();
  }
});

test("gate_evidence_run stops waiting when the next poll would start after the deadline, even with read latency", async () => {
  const { runtime, sleeps } = withRunReads([[RUN(9, "in_progress", null)]], { intervalMs: 10, timeoutMs: 35 });
  // Each read takes 4 ms: polls start at 0, 14 and 28; the poll at 28 ends at 32, and 32 + 10 > 35 refuses without a third sleep.
  let latency = 0;
  const now = runtime.now;
  runtime.now = () => now() + latency;
  const list = runtime.ghJson;
  runtime.ghJson = async (args, opts) => {
    const result = await list(args, opts);
    if (args[0] === "run" && args[1] === "list") latency += 4;
    return result;
  };
  await assert.rejects(() => mergePr(baseOptions(), runtime), /run 9 .*still in_progress/);
  assert.deepEqual(sleeps, [10, 10]);
});

test("gate_evidence_run judges a failed run against a status read after the run list, in both directions", async () => {
  // A stale success before the list does not clear a run that failed and posted failure after the first view.
  const stale = withRunReads([[RUN(7, "completed", "failure")]], { prView: { statusCheckRollup: [OK_ROLLUP, gateStatus("SUCCESS")] } });
  withViewPatches(stale.runtime, { 2: { statusCheckRollup: [OK_ROLLUP, gateStatus("FAILURE")] } });
  await assert.rejects(() => mergePr(baseOptions(), stale.runtime), /gate_evidence_run \(.*run 7 /);
  assert.equal(mergeCalls(stale.calls).length, 0);
  // A reconcile rerun that posted success after the first view clears the refusal.
  const fresh = withRunReads([[RUN(7, "completed", "failure")]], { prView: { statusCheckRollup: [OK_ROLLUP, gateStatus("FAILURE")] } });
  withViewPatches(fresh.runtime, { 2: { statusCheckRollup: [OK_ROLLUP, gateStatus("SUCCESS")] } });
  assert.equal((await mergePr(baseOptions(), fresh.runtime)).merged, true);
});

test("gate_evidence_run keeps a changed-head refusal when a failed run meets a success status", async () => {
  // Waited: the run fails after the wait, the head moved and the new head's status is success.
  const waited = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "failure")]]);
  withViewPatches(waited.runtime, { 2: { headRefOid: "f".repeat(40), statusCheckRollup: [OK_ROLLUP, gateStatus("SUCCESS")] } });
  await assert.rejects(() => mergePr(baseOptions(), waited.runtime), (error) => assertRecovery(error, { reasonPattern: /the head changed from .* while waiting/, recoveryPattern: /re-gate the new head/ }));
  assert.equal(mergeCalls(waited.calls).length, 0);
  // No wait: the failed run alone triggers the re-read, and the moved head still refuses.
  const direct = withRunReads([[RUN(7, "completed", "failure")]]);
  withViewPatches(direct.runtime, { 2: { headRefOid: "f".repeat(40), statusCheckRollup: [OK_ROLLUP, gateStatus("SUCCESS")] } });
  await assert.rejects(() => mergePr(baseOptions(), direct.runtime), (error) => assertRecovery(error, { reasonPattern: /the head changed from .* while reading the Gate evidence run/, recoveryPattern: /re-gate the new head/ }));
  assert.equal(mergeCalls(direct.calls).length, 0);
});

test("gate_evidence_run refuses on a wall-clock timeout without suggesting a rerun of the active run", async () => {
  const { runtime, calls } = withRunReads([[RUN(88, "in_progress", null)]], { intervalMs: 10, timeoutMs: 30 });
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => {
    assert.match(error.message, /gate_evidence_run \(.*run 88.*still in_progress after 0s?; wait for it to complete, then call merge-pr again/);
    assert.doesNotMatch(error.message, /gh run rerun/);
    return assertRecovery(error, { reasonPattern: /run 88 .*in_progress after/, recoveryPattern: /^wait for it to complete, then call merge-pr again$/ });
  });
  assert.equal(runListCalls(calls).length, 4);
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run waits with the shipped 15 s interval and refuses after the shipped 540 s deadline", async () => {
  const { runtime, calls, sleeps } = withRunReads([[RUN(9, "in_progress", null)]]);
  runtime.gateEvidenceWait = {};
  const bounds = spyOn(AbortSignal, "timeout");
  let timeouts;
  try {
    await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => assertRecovery(error, { reasonPattern: /run 9 .*still in_progress after 540s/, recoveryPattern: /wait for it to complete/ }));
    // Each client request also takes its own 60 s bound.
    timeouts = bounds.mock.calls.map(([ms]) => ms).filter((ms) => ms !== 60_000);
  } finally {
    bounds.mockRestore();
  }
  assert.equal(sleeps.length, 36);
  assert.ok(sleeps.every((ms) => ms === 15_000));
  assert.equal(runListCalls(calls).length, 37);
  // Each read is bounded by the remaining deadline; the last poll starts at the deadline and keeps a usable bound.
  const remaining = Array.from({ length: 36 }, (_, poll) => 540_000 - poll * 15_000);
  assert.deepEqual(timeouts, [...remaining.filter((ms) => ms !== 60_000), 5_000]);
});

test("gate_evidence_run re-checks the spike marker after the PR re-read of a failed run without a wait", async () => {
  const { runtime, calls } = withRunReads([[RUN(7, "completed", "failure")]]);
  withViewPatches(runtime, { 2: { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" } });
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.failures[0].precondition, "spike_pr");
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run aborts a hung run read at the remaining deadline and refuses with the last active run", async () => {
  const { runtime, calls } = withRunReads([[RUN(66, "in_progress", null)], HANG], { intervalMs: 1, timeoutMs: 400 });
  runtime.sleep = async () => {};
  const started = Date.now();
  await assert.rejects(() => mergePr(baseOptions(), runtime), (error) => assertRecovery(error, { reasonPattern: /the Gate evidence run read for head .* timed out after \d+s \(last active run 66\)/, recoveryPattern: /^wait for it to complete/ }));
  assert.ok(Date.now() - started < 5000, "the hung read was aborted at the deadline");
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run checks the spike marker again after a wait and never merges", async () => {
  const { runtime, calls } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "success")]]);
  withViewPatches(runtime, { 2: { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" } });
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.failures[0].precondition, "spike_pr");
  assert.equal(mergeCalls(calls).length, 0);
});

test("gate_evidence_run loads the merge policy again after a wait and refuses a humanMergeOnly set during it", async () => {
  const { runtime, calls } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "success")]]);
  const base = runtime.loadConfig;
  let loads = 0;
  runtime.loadConfig = async (arg) => {
    loads += 1;
    const config = await base(arg);
    return loads === 1 ? config : { ...config, config: { ...config.config, autonomy: { humanMergeOnly: true } } };
  };
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.humanMergeOnly, true);
  assert.equal(loads, 2);
  assert.equal(mergeCalls(calls).length, 0);
  // A config that becomes invalid during the wait refuses too.
  const bad = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "success")]]);
  let badLoads = 0;
  const badBase = bad.runtime.loadConfig;
  bad.runtime.loadConfig = async (arg) => { badLoads += 1; return badLoads === 1 ? badBase(arg) : { config: {}, errors: [{ path: ".devloops", message: "gates: unknown key" }, { path: "<merged>", layer: "merged", message: "Config validation failed: x" }] }; };
  const badThrew = await mergePr(baseOptions(), bad.runtime).catch((e) => e);
  assert.equal(badThrew.mergePrFailure.configError, true);
  assert.match(badThrew.message, /\.devloops: gates: unknown key/);
  assert.match(badThrew.message, /\.devloops or \.pi\/dev-loop\/defaults: Config validation failed: x/);
  assert.match(badThrew.message, /fix the named file on branch \S+, run `git fetch origin \S+`, then call merge-pr again/);
  assert.equal(mergeCalls(bad.calls).length, 0);
});

test("gate_evidence_run loads the merge policy again after a run read with no wait and refuses a humanMergeOnly set during it", async () => {
  const { runtime, calls } = withRunReads([[RUN(2, "completed", "success")]]);
  const base = runtime.loadConfig;
  let loads = 0;
  runtime.loadConfig = async (arg) => {
    loads += 1;
    const config = await base(arg);
    return loads === 1 ? config : { ...config, config: { ...config.config, autonomy: { humanMergeOnly: true } } };
  };
  const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.humanMergeOnly, true);
  assert.equal(loads, 2);
  assert.equal(mergeCalls(calls).length, 0);
});

test("a spike PR refuses at spike_pr before the config checks, under humanMergeOnly and with a config error", async () => {
  const spike = { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" };
  const human = makeRuntime({ humanMergeOnly: true, prView: spike });
  const threw = await mergePr(baseOptions(), human.runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.failures[0].precondition, "spike_pr");
  assert.equal(threw.mergePrFailure.humanMergeOnly, undefined);
  const broken = makeRuntime({ prView: spike });
  broken.runtime.loadConfig = async () => ({ config: {}, errors: ["broken"] });
  const result = await mergePr(baseOptions({ check: true }), broken.runtime);
  assert.equal(result.check, true);
  assert.equal(result.failures[0].precondition, "spike_pr");
  const real = await mergePr(baseOptions(), broken.runtime).catch((e) => e);
  assert.equal(real.mergePrFailure.failures[0].precondition, "spike_pr");
});

test("main writes the gate_evidence_run refusal JSON as the last stderr line after a wait line", async () => {
  const { runtime } = withRunReads([[RUN(2, "in_progress", null)], [RUN(2, "completed", "failure")]], { prView: { statusCheckRollup: [OK_ROLLUP, gateStatus("FAILURE")] } });
  const err = captureStream();
  runtime.stderr = err;
  const code = await main(["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization"], { ...runtime, stdout: captureStream() });
  assert.notEqual(code, 0);
  const lines = err.get().split("\n").filter(Boolean);
  assert.match(lines[0], /^merge-pr: waiting for Gate evidence run 2/);
  const refusal = JSON.parse(lines[lines.length - 1]);
  assert.equal(refusal.failures[0].precondition, "gate_evidence_run");
  assert.ok(refusal.failures[0].reason.endsWith(refusal.recovery));
});

test("gate_evidence_run keeps a run with a missing status active until the timeout", async () => {
  const { runtime } = withRunReads([[{ databaseId: 3, conclusion: null }]], { intervalMs: 10, timeoutMs: 20 });
  await assert.rejects(() => mergePr(baseOptions(), runtime), /run 3 .*is still an unknown status/);
});

test("--check reads the runs once, never sleeps, and collects an active run with the other failures", async () => {
  const { runtime, calls, sleeps } = withRunReads([[RUN(5, "in_progress", null)]]);
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko" }), runtime);
  assert.equal(result.check, true);
  assert.equal(result.ok, false);
  assert.deepEqual(sleeps, []);
  assert.equal(runListCalls(calls).length, 1);
  assert.ok(result.failures.some((f) => f.precondition === "gate_evidence_run" && /run 5 .*in_progress/.test(f.reason)));
  assert.ok("mergeClass" in result && "approvalPath" in result && "sizeClass" in result);
});

test("--check collects a failed run as a gate_evidence_run entry", async () => {
  const { runtime } = withRunReads([[RUN(6, "completed", "failure")]]);
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko" }), runtime);
  assert.ok(result.failures.some((f) => f.precondition === "gate_evidence_run" && /run 6 .*failure/.test(f.reason)));
});

test("--check returns spike_pr alone when the PR re-read of a failed run finds the spike marker", async () => {
  const { runtime, calls } = withRunReads([[RUN(7, "completed", "failure")]]);
  withViewPatches(runtime, { 2: { body: "spike\n\n<!-- dev-loops:spike-pr no-merge -->\n" } });
  const result = await mergePr(baseOptions({ check: true, humanApprovedBy: "mfittko" }), runtime);
  assert.equal(result.check, true);
  assert.deepEqual(result.failures.map((f) => f.precondition), ["spike_pr"]);
  assert.equal(mergeCalls(calls).length, 0);
});

// ghJson maps a null exit code to GH_TIMEOUT only when the spawn timer killed the child; any other signal death keeps its stderr in GH_API_ERROR.
test("ghJson reports GH_TIMEOUT only for the spawn timer's kill, not for other signal deaths or a plain failure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ghjson-signal-"));
  const stub = async (name, body) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  // Only the hung stub needs the short bound; the self-exiting stubs get a generous one so a slow start cannot trip the timer.
  const run = (ghCommand, timeoutMs = 10000) => defaultGhJson(["run", "list"], { ghCommand, env: process.env, label: "gh run list", timeoutMs }).catch((e) => e);
  try {
    assert.equal((await run(await stub("hung", "exec sleep 30"), 300)).code, "GH_TIMEOUT");
    const forms = { sigterm: ["kill -TERM $$", "killed-by-term"], sigkill: ["kill -KILL $$", "killed-by-kill"], exit1: ["exit 1", "plain-failure"] };
    for (const [name, [action, text]] of Object.entries(forms)) {
      const error = await run(await stub(name, `echo ${text} >&2\n${action}`));
      assert.equal(error.code, "GH_API_ERROR", name);
      assert.match(error.message, new RegExp(`gh run list failed: ${text}`), name);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Merge-owner guard. The consume is a stub, or the real one bound to a temporary approval directory: no case runs the default consume.
async function withGrantEnv(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pr-merge-owner-"));
  const env = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(root, "merge-approvals") };
  const dir = path.join(env.DEVLOOPS_APPROVAL_DIR, "merge-owner");
  try {
    await fn({
      dir,
      env,
      grant: () => askMergeApproval.writeMergeOwnerGrant("node scripts/github/merge-pr.mjs mfittko/dev-loops 5", env),
      consumeGrant: (opts) => askMergeApproval.consumeMergeOwnerGrant({ ...opts, argv: ["mfittko/dev-loops", "5"] }, env),
      left: () => readdirSync(dir).length,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function ownerRuntime(marker, extra = {}, facts = {}) {
  const made = makeRuntime(facts);
  Object.assign(made.runtime, { env: { ...TEST_ENV, ...marker }, consumeGrant: () => false }, extra);
  return made;
}

const OWNER_ARGV = ["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko", "--standing-authorization"];

for (const marker of [{ CLAUDECODE: "1" }, { [NATIVE_PI_SESSION_MARKER]: "s1" }]) {
  test(`merge_owner_required refuses a run without a grant before the first gh read (${Object.keys(marker)[0]})`, async () => {
    const { runtime, calls } = ownerRuntime(marker);
    const stderr = captureStream();
    assert.equal(await main(OWNER_ARGV, { ...runtime, stderr, stdout: captureStream() }), 1);
    const failure = JSON.parse(stderr.get());
    assert.equal(failure.ok, false);
    assert.equal(failure.merged, false);
    assert.equal(failure.failures.length, 1);
    assert.equal(failure.failures[0].precondition, "merge_owner_required");
    assert.ok(failure.failures[0].reason);
    for (const part of [/subagent stops and hands back/, /its own Bash command that names scripts\/github\/merge-pr\.mjs/, /runs the script twice.*without a grant/, /literal arguments \(no variable, substitution, glob, subshell or wrapper with options\)/, /starts within 30 seconds.*missing or older/, /missing or older/, /update or enable the dev-loops plugin, or run the merge in a terminal/, /Outside Claude Code and Pi, the operator runs the merge in a terminal/]) {
      assert.match(failure.recovery, part);
    }
    assert.deepEqual([calls.ghJson, calls.runChild], [[], []]);
  });
}

test("the merge run passes no env to the consume, so the process.env override never reaches it", async () => {
  await withGrantEnv(async (g) => {
    g.grant();
    const keys = ["DEVLOOPS_APPROVAL_TEST_MODE", "DEVLOOPS_APPROVAL_DIR"];
    const saved = keys.map((k) => process.env[k]);
    Object.assign(process.env, g.env);
    const seen = [];
    try {
      const { runtime } = ownerRuntime({ CLAUDECODE: "1" }, { consumeGrant: (...args) => { seen.push(args); return false; } });
      await assert.rejects(mergePr(baseOptions(), runtime), /merge_owner_required/);
    } finally {
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, 1);
    assert.deepEqual(Object.keys(seen[0][0]), ["now"]);
    assert.equal(g.left(), 1);
  });
});

test("a drain merge with one fresh grant merges and leaves no grant", async () => {
  await withGrantEnv(async (g) => {
    g.grant();
    const { runtime } = ownerRuntime({ CLAUDECODE: "1" }, { consumeGrant: g.consumeGrant });
    assert.equal((await mergePr(baseOptions(), runtime)).merged, true);
    assert.equal(g.left(), 0);
  });
});

test("two refused runs at one head each consume their own grant", async () => {
  await withGrantEnv(async (g) => {
    g.grant();
    g.grant();
    for (const left of [1, 0]) {
      const { runtime } = ownerRuntime({ CLAUDECODE: "1" }, { consumeGrant: g.consumeGrant }, { prView: { mergeable: "CONFLICTING" } });
      const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
      assert.ok(threw.mergePrFailure.failures.some((f) => f.precondition === "mergeable"), threw.message);
      assert.equal(g.left(), left);
    }
  });
});

test("--check needs no grant, spends a fresh one and ignores an unusable grant directory", async () => {
  await withGrantEnv(async (g) => {
    const run = (consumeGrant) => mergePr(baseOptions({ check: true }), ownerRuntime({ CLAUDECODE: "1" }, { consumeGrant }).runtime);
    assert.equal((await run(g.consumeGrant)).check, true);
    g.grant();
    await run(g.consumeGrant);
    assert.equal(g.left(), 0);
    assert.equal((await run(() => { throw new Error("loose"); })).check, true);
  });
});

test("an unusable grant directory refuses with the directory recovery", async () => {
  await withGrantEnv(async (g) => {
    g.grant();
    chmodSync(g.dir, 0o755);
    const { runtime, calls } = ownerRuntime({ CLAUDECODE: "1" }, { consumeGrant: g.consumeGrant });
    const threw = await mergePr(baseOptions(), runtime).catch((e) => e);
    assert.equal(threw.mergePrFailure.failures[0].precondition, "merge_owner_required");
    assert.match(threw.mergePrFailure.recovery, /merge-owner or set it to mode 0700/);
    assert.deepEqual(calls.ghJson, []);
  });
});

test("without a marker only a verified native Codex child is refused, with the hand-back recovery", async () => {
  const context = (status) => ({ consumeGrant: () => { throw new Error("no consume without a marker"); }, resolveCodexContext: () => ({ status }) });
  const threw = await mergePr(baseOptions(), ownerRuntime({}, context("valid")).runtime).catch((e) => e);
  assert.equal(threw.mergePrFailure.failures[0].precondition, "merge_owner_required");
  assert.match(threw.mergePrFailure.recovery, /^a subagent stops and hands back.*orchestrator merges$/);
  assert.equal((await mergePr(baseOptions(), ownerRuntime({}, context("rejected")).runtime)).merged, true);
  assert.equal((await mergePr(baseOptions({ check: true }), ownerRuntime({}, context("valid")).runtime)).check, true);
});

// ---- merge.requireCi:false (MERGE-PRECOND-REQUIRED item 2) ----
const ARTIFACT_REL = `tmp/gate-context/mfittko-dev-loops/pr-5/pre_approval_gate-${HEAD}.validation.json`;
const PASSING_ARTIFACT = { ok: true, allPassed: true, repo: "mfittko/dev-loops", pr: 5, headSha: HEAD, profile: "targeted", suites: [{ name: "test", exitCode: 0 }] };
const NO_CHECKS = [];
const QUEUED = [{ __typename: "CheckRun", name: "build", status: "QUEUED", conclusion: "" }];
const CANCELLED = [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "CANCELLED" }];
const FAILED = [{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" }];

/** A temp git repo as the merge cwd; `artifact` is an object, raw text, or null for none. `linked` writes it into a linked worktree; `mainArtifact` is then a second copy in the main checkout. */
async function withCiWaiver({ rollup = NO_CHECKS, artifact = PASSING_ARTIFACT, linked = false, mainArtifact = null, requireCi = false } = {}, fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), "merge-ci-waiver-"));
  try {
    const main_ = path.join(root, "main");
    await mkdir(main_);
    runGitFixture(main_, ["init", "-q", "-b", "main"]);
    runGitFixture(main_, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base"]);
    let holder = main_;
    if (linked) {
      holder = path.join(root, "lane");
      runGitFixture(main_, ["worktree", "add", "-q", "--detach", holder]);
    }
    for (const [dir, content] of [[holder, artifact], [main_, mainArtifact]]) {
      if (content === null) continue;
      await mkdir(path.dirname(path.join(dir, ARTIFACT_REL)), { recursive: true });
      await writeFile(path.join(dir, ARTIFACT_REL), typeof content === "string" ? content : JSON.stringify(content));
    }
    const make = () => {
      const made = makeRuntime({ prView: { statusCheckRollup: rollup }, configExtra: requireCi === null ? {} : { merge: { requireCi } } });
      made.runtime.cwd = main_;
      return made;
    };
    return await fn(make);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const ciFailure = (result) => result.failures.find((f) => f.precondition === "ci_green");
const refusalOf = (runtime) => mergePr(baseOptions(), runtime).then(() => assert.fail("expected a refusal"), (e) => e.mergePrFailure);

test("default config: no checks and a passing artifact refuses with ci_green and no ciRequirement", async () => {
  await withCiWaiver({ requireCi: null }, async (make) => {
    const result = await mergePr(baseOptions({ check: true }), make().runtime);
    assert.equal(ciFailure(result).reason, "CI is not green on the current head (status=none); for a repository without a CI workflow, set merge.requireCi: false and validation.mode: local in .devloops; merge.requireCi: false counts when the PR base branch holds it, and validation.mode: local counts when the default branch holds it");
    assert.equal("ciRequirement" in result, false);
    assert.equal("ciRequirement" in (await refusalOf(make().runtime)), false);
  });
});

test("default config: a failed or queued check refuses without the settings advice", async () => {
  for (const [rollup, status] of [[FAILED, "failure"], [QUEUED, "pending"]]) {
    await withCiWaiver({ rollup, requireCi: null }, async (make) => {
      const result = await mergePr(baseOptions({ check: true }), make().runtime);
      assert.equal(ciFailure(result).reason, `CI is not green on the current head (status=${status})`);
    });
  }
});

test("merge.requireCi:false: a passing artifact satisfies ci_green from the main checkout or a linked worktree", async () => {
  for (const linked of [false, true]) {
    await withCiWaiver({ linked }, async (make) => {
      const result = await mergePr(baseOptions({ check: true }), make().runtime);
      assert.equal(result.ok, true, JSON.stringify(result.failures));
      assert.equal(result.ciRequirement, "waived_by_config");
    });
  }
});

test("merge.requireCi:false: a passing artifact in one linked checkout passes beside a failing one in another", async () => {
  const failing = { ...PASSING_ARTIFACT, ok: false, allPassed: false, suites: [{ name: "test", exitCode: 1 }] };
  await withCiWaiver({ linked: true, mainArtifact: failing }, async (make) => {
    const result = await mergePr(baseOptions({ check: true }), make().runtime);
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.ciRequirement, "waived_by_config");
  });
});

test("merge.requireCi:false: a real run merges with no checks, a queued check or a cancelled check", async () => {
  for (const rollup of [NO_CHECKS, QUEUED, CANCELLED]) {
    await withCiWaiver({ rollup }, async (make) => {
      const { runtime, calls } = make();
      const result = await mergePr(baseOptions(), runtime);
      assert.equal(result.merged, true);
      assert.equal(result.ciRequirement, "waived_by_config");
      assert.equal(mergeCalls(calls).length, 1);
    });
  }
});

test("merge.requireCi:false: a failed check, also beside a pending one, still refuses", async () => {
  // An unreadable rollup makes the typed read of the PR fail, so no waiver is reached.
  for (const rollup of [FAILED, [...FAILED, ...QUEUED]]) {
    await withCiWaiver({ rollup }, async (make) => {
      const result = await mergePr(baseOptions({ check: true }), make().runtime);
      assert.equal(ciFailure(result).reason, "CI is not green on the current head (status=failure)");
      assert.equal("ciRequirement" in result, false);
      assert.equal("ciRequirement" in (await refusalOf(make().runtime)), false);
    });
  }
});

test("merge.requireCi:false: green CI passes without an artifact and reports no ciRequirement", async () => {
  await withCiWaiver({ rollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], artifact: null }, async (make) => {
    const result = await mergePr(baseOptions(), make().runtime);
    assert.equal(result.merged, true);
    assert.equal("ciRequirement" in result, false);
  });
});

test("merge.requireCi:false: a missing artifact refuses with the resolve-validation recovery command", async () => {
  for (const rollup of [NO_CHECKS, QUEUED]) {
    await withCiWaiver({ rollup, artifact: null }, async (make) => {
      const checked = await mergePr(baseOptions({ check: true }), make().runtime);
      const refused = await refusalOf(make().runtime);
      for (const result of [checked, refused]) {
        const { reason } = ciFailure(result);
        assert.equal("ciRequirement" in result, false);
        assert.ok(reason.includes(HEAD), reason);
        assert.match(reason, /validation\.mode: local/);
        const command = reason.match(/run `dev-loops-run --repo-root <checkout> cli\/index\.mjs gate resolve-validation ([^`]+)`/)[1];
        assert.deepEqual(parseResolveValidationArgs(command.split(" ")), parseResolveValidationArgs(
          ["--profile", "auto", "--repo", "mfittko/dev-loops", "--pr", "5", "--gate", "pre_approval_gate", "--head-sha", HEAD, "--base", "main"],
        ));
      }
    });
  }
});

test("merge.requireCi:false: a failed, incomplete, unrun or foreign artifact refuses with the same recovery", async () => {
  const bad = {
    failed: { ...PASSING_ARTIFACT, ok: false, allPassed: false, suites: [{ name: "test", exitCode: 1 }] },
    notAllPassed: { ...PASSING_ARTIFACT, allPassed: false },
    notOk: { ...PASSING_ARTIFACT, ok: false },
    failedSuite: { ...PASSING_ARTIFACT, suites: [{ name: "a", exitCode: 0 }, { name: "b", exitCode: 1 }] },
    incomplete: { ...PASSING_ARTIFACT, ok: false, status: "incomplete", allPassed: false, suites: [] },
    notConfigured: { ...PASSING_ARTIFACT, status: "not_configured", allPassed: false, suites: [] },
    ciAuthoritative: { ...PASSING_ARTIFACT, authority: "ci-authoritative", suites: [] },
    noSuites: { ...PASSING_ARTIFACT, suites: undefined },
    noProfile: { ...PASSING_ARTIFACT, profile: undefined },
    unreadable: "{not json",
    nullDocument: "null",
    otherRepo: { ...PASSING_ARTIFACT, repo: "other/repo" },
    otherPr: { ...PASSING_ARTIFACT, pr: 6 },
    otherHead: { ...PASSING_ARTIFACT, headSha: "0".repeat(40) },
  };
  for (const [label, artifact] of Object.entries(bad)) {
    await withCiWaiver({ artifact }, async (make) => {
      const result = await mergePr(baseOptions({ check: true }), make().runtime);
      assert.match(ciFailure(result)?.reason ?? "", /gate resolve-validation --profile auto/, label);
      assert.equal("ciRequirement" in result, false, label);
    });
  }
});

// ---- replaced workflow runs ----
const checkRuntime = (overrides) => {
  const made = makeRuntime(overrides);
  return { ...made, check: () => mergePr(baseOptions({ check: true }), made.runtime) };
};
const RUNNING_RUNS = [workflowRun({ conclusion: "success" }), workflowRun({ id: 2, run_number: 2, status: "in_progress", conclusion: null })];

test("a cancelled run that a later green run replaced passes ci_green, with the run list read first", async () => {
  const { check, calls } = checkRuntime({ prView: { statusCheckRollup: toRollup(REPLACED_CHECK_RUNS) }, workflowRuns: REPLACED_RUNS });
  const result = await check();
  assert.equal(ciFailure(result), undefined, JSON.stringify(result.failures));
  assert.deepEqual(calls.ciReads, [`repos/mfittko/dev-loops/actions/runs?head_sha=${HEAD}&per_page=100`, "headRefOid,statusCheckRollup"]);
});

test("a cancelled check that the later green run skipped still refuses", async () => {
  const rollup = toRollup(REPLACED_CHECK_RUNS).filter((entry) => entry.conclusion !== "FAILURE")
    .map((entry) => (entry.name.includes("shard 1/2") && entry.conclusion === "SUCCESS" ? { ...entry, conclusion: "SKIPPED" } : entry));
  const result = await checkRuntime({ prView: { statusCheckRollup: rollup }, workflowRuns: REPLACED_RUNS }).check();
  assert.equal(ciFailure(result).reason, "CI is not green on the current head (status=none); for a repository without a CI workflow, set merge.requireCi: false and validation.mode: local in .devloops; merge.requireCi: false counts when the PR base branch holds it, and validation.mode: local counts when the default branch holds it");
});

test("a green old run beside an unfinished run refuses, naming the run and the recovery", async () => {
  const result = await checkRuntime({ workflowRuns: RUNNING_RUNS }).check();
  const reason = `CI is not green on the current head (status=pending); workflow run 2 at head ${HEAD} is unfinished; recovery: wait for the run, or cancel it when it never starts`;
  assert.equal(ciFailure(result).reason, reason);
  // A queued run that already shows its own queued check is named too.
  const queued = { name: "verify", status: "QUEUED", conclusion: "", detailsUrl: "https://github.com/mfittko/dev-loops/actions/runs/2/job/1" };
  const runs = [workflowRun({ conclusion: "success" }), workflowRun({ id: 2, run_number: 2, status: "queued", conclusion: null })];
  assert.equal(ciFailure(await checkRuntime({ prView: { statusCheckRollup: [queued] }, workflowRuns: runs }).check()).reason, reason);
});

test("a head that moved before the second rollup read refuses", async () => {
  const result = await checkRuntime({ ciSecondRead: { headRefOid: "f".repeat(40) } }).check();
  assert.equal(ciFailure(result).reason, "CI status rollup unavailable");
});

test("an unreadable run list counts every check and follows the Actions check suites", async () => {
  const suite = (status) => ({ code: 0, stdout: JSON.stringify({ check_suites: [{ app: { slug: "github-actions" }, status }] }) });
  const FAIL = [{ status: "COMPLETED", conclusion: "FAILURE" }];
  const cases = [
    ["failed check", FAIL, suite("completed"), /status=failure/],
    ["unfinished suite", undefined, suite("in_progress"), /status=pending/],
    ["unreadable suites", undefined, { code: 1, stdout: "" }, /status=pending/],
    ["completed suites", undefined, suite("completed"), null],
    ["no Actions suite", undefined, { code: 0, stdout: '{"check_suites":[]}' }, null],
  ];
  for (const runList of [{ code: 1, stdout: "" }, { code: 0, stdout: '{"unexpected":true}' }]) {
    for (const [label, statusCheckRollup, suites, expected] of cases) {
      const { runtime, check } = checkRuntime(statusCheckRollup ? { prView: { statusCheckRollup } } : {});
      const base = runtime.runChild;
      runtime.runChild = async (cmd, args, env) => {
        if (String(args.at(-1)).includes("/actions/runs?")) return runList;
        return String(args.at(-1)).includes("/check-suites?") ? suites : base(cmd, args, env);
      };
      const failure = ciFailure(await check());
      if (expected) assert.match(failure?.reason ?? "", expected, label);
      else assert.equal(failure, undefined, label);
    }
  }
});

test("merge.requireCi:false: a failed check that only an unfinished run replaces is not waived", async () => {
  await withCiWaiver({ rollup: toRollup(REPLACED_CHECK_RUNS.filter((run) => run.conclusion === "failure")) }, async (make) => {
    const { runtime } = make();
    const base = runtime.runChild;
    const runs = [workflowRun(), workflowRun({ id: 2, run_number: 2, status: "queued", conclusion: null })];
    runtime.runChild = async (cmd, args, env) => (String(args.at(-1)).includes("/actions/runs?")
      ? { code: 0, stdout: JSON.stringify({ workflow_runs: runs }) }
      : base(cmd, args, env));
    const result = await mergePr(baseOptions({ check: true }), runtime);
    assert.match(ciFailure(result).reason, /status=pending\); workflow run 2 /);
    assert.equal("ciRequirement" in result, false);
  });
});

test("merge.requireCi:false: a failed check of the second rollup read that the run rule drops is not waived", async () => {
  await withCiWaiver({}, async (make) => {
    const { runtime } = make();
    const base = runtime.runChild;
    const read = runtime.ghJson;
    const failed = toRollup(REPLACED_CHECK_RUNS.filter((run) => run.conclusion === "failure"));
    const runs = [workflowRun(), workflowRun({ id: 2, run_number: 2, status: "queued", conclusion: null })];
    runtime.runChild = async (cmd, args, env) => (String(args.at(-1)).includes("/actions/runs?")
      ? { code: 0, stdout: JSON.stringify({ workflow_runs: runs }) }
      : base(cmd, args, env));
    let runsRead = false;
    const answered = runtime.runChild;
    runtime.runChild = async (cmd, args, env) => { runsRead ||= String(args.at(-1)).includes("/actions/runs?"); return answered(cmd, args, env); };
    runtime.ghJson = async (args) => (runsRead && args.at(-1) === "headRefOid,statusCheckRollup" ? { headRefOid: HEAD, statusCheckRollup: failed } : read(args));
    const result = await mergePr(baseOptions({ check: true }), runtime);
    assert.match(ciFailure(result).reason, /status=pending\); workflow run 2 /);
    assert.equal("ciRequirement" in result, false);
  });
});

test("merge.requireCi comes from the PR base, not from the checkout", async () => {
  for (const [base, checkout] of [[false, true], [true, false]]) {
    await withCiWaiver({}, async (make) => {
      const { runtime } = make();
      const config = (requireCi) => ({ autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 0 }, merge: { requireCi } });
      runtime.readDevloopsSource = () => ({ ok: true, raw: JSON.stringify(config(base)), path: ".devloops.json" });
      runtime.loadConfig = async ({ devloopsOverride }) => ({ config: devloopsOverride ? JSON.parse(devloopsOverride.raw) : config(checkout), errors: [] });
      const result = await mergePr(baseOptions({ check: true }), runtime);
      assert.equal(result.ciRequirement, base ? undefined : "waived_by_config");
      assert.equal(Boolean(ciFailure(result)), base);
    });
  }
});

test("usage text lists merge_owner_required and the null approvalPath of a signed Codex recovery", async () => {
  const stdout = captureStream();
  await main(["--help"], { stdout });
  assert.match(stdout.get(), /merge_owner_required \(/);
  assert.match(stdout.get(), /Under signed enforcement in Codex, approvalPath is\s+also null/);
});

// The late checks, per check and per path: the recorded failure and recovery of each.
const LATE = [
  ["adr_tripwire", (runtime) => { runtime.evaluateAdrTripwire = async () => ({ outcome: "block", reasons: ["no record"] }); },
    `the ADR tripwire blocks at head ${HEAD}: no record`],
  ["secret_scan", (runtime) => { runtime.readMergeDiff = () => { throw new Error("git diff exploded"); }; },
    'the secret scan could not run: git diff exploded; remove the credential and rotate it, or add a same-line "secret-scan:allow <reason>" marker for a public value'],
  ["operator_path_commit", (runtime) => { runtime.checkOperatorPathCommits = () => ({ reason: "owned paths", recovery: "ask the operator" }); },
    "owned paths", "ask the operator"],
  ["base_not_integrated", (runtime) => { runtime.isAncestor = () => false; },
    `head ${HEAD} does not contain origin/main (GATE-EXEC-BASE-REFRESH); merge origin/main into the branch, push, and re-run the gate round at the new head`],
];
const lateRefusal = (precondition, reason, recovery) => ({
  error: `Merge preconditions not satisfied: ${precondition} (${recovery ? `${reason}; ${recovery}` : reason})`,
  ok: false, merged: false, repo: "mfittko/dev-loops", pr: 5, headSha: HEAD, approvedBy: "mfittko", mergeClass: "drain",
  failures: [{ precondition, reason }], ...(recovery ? { recovery } : {}),
});
const lateRuntime = (rows) => {
  const { runtime, calls } = makeRuntime();
  for (const [, fail] of rows) fail(runtime);
  return { runtime, calls };
};

test.each(LATE)("late check %s: --check and the merge name the same failure and recovery", async (precondition) => {
  const row = LATE.filter((entry) => entry[0] === precondition);
  const [, , reason, recovery] = row[0];
  const checked = await mergePr(baseOptions({ check: true }), lateRuntime(row).runtime);
  assert.deepEqual(checked.failures, [{ precondition, reason: recovery ? `${reason}; ${recovery}` : reason }]);
  const { runtime, calls } = lateRuntime(row);
  const error = await mergePr(baseOptions(), runtime).catch((e) => e);
  assert.deepEqual({ error: error.message, ...error.mergePrFailure }, lateRefusal(precondition, reason, recovery));
  assert.equal(mergeCalls(calls).length, 0);
});

// The same merge call through both harness entries, per approval state: the entry writes the grant, the wrapper run answers.
const ENTRY_ARGV = ["--repo", "mfittko/dev-loops", "--pr", "5", "--human-approved-by", "mfittko"];
const ENTRY_COMMAND = `dev-loops-run scripts/github/merge-pr.mjs ${ENTRY_ARGV.join(" ")}`;
const ENTRY_ROOT = fileURLToPath(new URL("../../", import.meta.url));

const ENTRIES = {
  "Pi extension (source)": async (env) => {
    const events = new Map();
    registerExtension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) }, { approvalEnv: env });
    const answer = await events.get("tool_call")({ toolName: "bash", input: { command: ENTRY_COMMAND } }, { cwd: ENTRY_ROOT });
    return { denied: answer.block === true, marker: { [NATIVE_PI_SESSION_MARKER]: "s1" } };
  },
  "Claude Code hook": async (env) => {
    const run = spawnSync("node", [path.join(ENTRY_ROOT, ".claude", "hooks", "pre-tool-use-bash-gate.mjs")], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: ENTRY_COMMAND }, cwd: ENTRY_ROOT }), encoding: "utf8", env: { ...process.env, ...env },
    });
    assert.equal(run.status, 0, run.stderr);
    return { denied: run.stdout.includes('"deny"'), marker: { CLAUDECODE: "1" } };
  },
};

const APPROVALS = [
  ["for this head", { comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }] }, null],
  ["for an earlier head", { comments: [{ user: { login: "mfittko" }, body: `approve merge ${MERGE_BASE}` }] }, "merge_approval"],
  // The one approval that expires is the main-session merge grant.
  ["expired", { comments: [{ user: { login: "mfittko" }, body: `approve merge ${HEAD}` }] }, "merge_owner_required", 31_000],
  ["withdrawn", { reviews: [{ user: { login: "mfittko" }, state: "DISMISSED", commit_id: HEAD }] }, "merge_approval"],
];

describe.each(Object.keys(ENTRIES))("merge approval through the %s", (entry) => {
  test.each(APPROVALS)("approval %s", async (_state, facts, refusal, age = 0) => {
    await withGrantEnv(async (g) => {
      const { denied, marker } = await ENTRIES[entry](g.env);
      assert.equal(denied, false);
      assert.equal(g.left(), 1);
      const consumeGrant = ({ now }) => askMergeApproval.consumeMergeOwnerGrant({ now: now + age, argv: ENTRY_ARGV }, g.env);
      const { runtime, calls } = ownerRuntime(marker, { consumeGrant }, facts);
      const result = await mergePr(baseOptions({ standingAuthorization: false }), runtime).catch((e) => e);
      assert.equal(g.left(), 0);
      if (refusal === null) {
        assert.equal(result.merged, true, result.message);
        return;
      }
      assert.equal(result.mergePrFailure.failures[0].precondition, refusal, result.message);
      assert.match(result.message + result.mergePrFailure.recovery, {
        merge_approval: /approve merge/, merge_owner_required: /starts within 30 seconds/,
      }[refusal]);
      assert.deepEqual([mergeCalls(calls), calls.comments, calls.postMerge], [[], [], []]);
    });
  });
});

test("late checks: --check lists all four in order and the merge stops at each first one", async () => {
  const checked = await mergePr(baseOptions({ check: true }), lateRuntime(LATE).runtime);
  assert.deepEqual(checked.failures.map((f) => f.precondition), LATE.map((row) => row[0]));
  for (let first = 0; first < LATE.length; first += 1) {
    const error = await mergePr(baseOptions(), lateRuntime(LATE.slice(first)).runtime).catch((e) => e);
    assert.equal(error.mergePrFailure.failures[0].precondition, LATE[first][0]);
  }
});
