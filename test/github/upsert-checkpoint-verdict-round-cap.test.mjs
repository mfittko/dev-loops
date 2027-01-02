import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll as after, beforeAll as before, test } from "bun:test";
import { DEFAULT_TEST_PR_BODY, NO_APPROVAL_KEY_ENV, makeRoundGrantEnv, runIdFreeEnv, useGhBridge, withTempDir } from "../_helpers.mjs";
import { buildGrantQuestion } from "@dev-loops/core/github/ask-merge-approval";
import { prBodySha256 } from "../../scripts/github/_gate-context-reader.mts";
import { actFingerprintSet } from "../../scripts/github/_gate-rounds.mts";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { buildGateContextPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";

// GATE-EXEC-ROUND-CAP + GATE-EXEC-SOFT-CAP: the cap reads only the judged ledger and counts completed rounds. Past the cap round
// only a high act item from a security angle or a closed finding with a named human decision blocks;
// every other act item and medium defer/reject never block.

const HEAD = "abc1234000000000000000000000000000000000";
const priorHeads = ["1", "2", "3"].map((c) => c.repeat(40));

let gitStubDir = null;
let originalPath = null;
let repoRoot = null;
let capOffRoot = null;
before(async () => {
  gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-round-cap-gitstub-"));
  await writeFile(path.join(gitStubDir, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", "utf8");
  await chmod(path.join(gitStubDir, "git"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = [gitStubDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter);
  repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-round-cap-repo-"));
  await writeFile(path.join(repoRoot, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 4\n", "utf8");
  capOffRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-round-cap-off-"));
  await writeFile(path.join(capOffRoot, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 0\n", "utf8");
});
after(async () => {
  if (originalPath !== null) process.env.PATH = originalPath;
  for (const dir of [gitStubDir, repoRoot, capOffRoot]) if (dir) await rm(dir, { recursive: true, force: true });
});

const finding = (severity, judgeDisposition, extra = {}) => ({
  severity, angle: "correctness", summary: `${severity} finding judged ${judgeDisposition}`, judgeDisposition, judgeRationale: "test rationale", ...extra,
});

async function writeLedger(tempDir, { overallVerdict = "findings_present", findings, name = "ledger.json", gate = "draft_gate", head = HEAD, executionMode }) {
  const ledgerPath = path.join(tempDir, name);
  const ledger = {
    repo: "owner/repo", pr: 17, gate, headSha: head,
    verdict: "findings_present", overallVerdict, loggedAt: "2026-10-25T00:00:00.000Z", findings, executionMode,
  };
  if (overallVerdict === null) delete ledger.overallVerdict;
  await writeFile(ledgerPath, JSON.stringify(ledger), "utf8");
  return ledgerPath;
}

// Closed prior rounds of the PR under the root's tmp (the main-anchored ledger dir).
async function seedPrior(root, heads, { extraNames = [], unreadable = [], withAct = false } = {}) {
  const dir = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17");
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const [i, head] of heads.entries()) {
    await writeFile(path.join(dir, `draft_gate-${head}.json`), JSON.stringify({
      repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, findings: withAct ? [{ severity: "medium", summary: "open act", judgeDisposition: "act", judgeFix: "fix it", file: "a.mjs", line: 1 }] : [],
    }), "utf8");
  }
  for (const head of unreadable) await writeFile(path.join(dir, `draft_gate-${head}.json`), "{not json", "utf8");
  for (const name of extraNames) await writeFile(path.join(dir, name), "[]", "utf8");
}

const makeRunChild = (...args) => useGhBridge(stubRunChild(...args));
function stubRunChild(posted, { isDraft = true, state = "OPEN", calls = [], body = DEFAULT_TEST_PR_BODY, conclusion = "SUCCESS", status = "COMPLETED", issueComments = [], head = HEAD, threads = [] } = {}) {
  const prJson = JSON.stringify({
    number: 17, state, isDraft, headRefOid: head, baseRefName: "main", baseRefOid: "b".repeat(40), body,
    closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status, conclusion, name: "ci" }],
  }) + "\n";
  return async (cmd, args = [], _env, stdin = "") => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
    const a = args.join(" ");
    if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '[{"workflow_runs":[]}]', stderr: "" };
    if (a.includes("pulls/17/reviews") && a.includes("-X POST")) {
      posted.push(String(stdin ?? ""));
      return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
    }
    if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
    if (a.includes("api") && a.includes("user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("graphql") && a.includes("reviewThreads")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":' + JSON.stringify(threads) + '}}}}}\n', stderr: "" };
    if (a.includes("graphql")) return { code: 0, stdout: '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}\n', stderr: "" };
    if (a.includes("issues/17/comments")) return { code: 0, stdout: JSON.stringify(issueComments.length ? [issueComments] : []) + "\n", stderr: "" };
    if (a.includes("pulls/17/reviews")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("pulls/17/files")) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state") && !a.includes("statusCheckRollup")) return { code: 0, stdout: JSON.stringify({ headRefOid: head }) + "\n", stderr: "" };
    if (a.includes("--json") && a.includes("files") && !a.includes("statusCheckRollup")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
    if (a.includes("--json")) return { code: 0, stdout: prJson, stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
}

// The poster env of a test with no grant: the approval directory is absent, so a host approval directory is never read.
const keylessEnv = () => ({ ...runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ...NO_APPROVAL_KEY_ENV });

async function post(extraArgs, { root = repoRoot, noSummary = false, env = keylessEnv(), issueComments = [] } = {}) {
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD,
    "--findings-summary", "round cap test", "--next-action", "follow the verdict", "--inline-reason", "round cap test",
    "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 0, question: 0, nit: 0 }),
    ...extraArgs,
  ];
  const posted = [];
  try {
    const options = parseUpsertCheckpointVerdictCliArgs(args);
    if (noSummary) options.findingsSummary = undefined;
    const result = await upsertCheckpointVerdict(options, {
      env, ghCommand: "gh", repoRoot: root, runChild: makeRunChild(posted, { issueComments }),
    });
    return { result, body: posted.join("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), recovery: error?.recovery };
  }
}

const verdictOf = (out) => /\*\*Verdict:\*\* (\w+)/.exec(out.body ?? "")?.[1];

// Round 4 of a cap of 4 (three closed prior rounds), judged ledger as the only input.
async function pastCap(tempDir, findings, { extraArgs = [], overallVerdict = "findings_present" } = {}) {
  await seedPrior(repoRoot, priorHeads);
  return post(["--findings-ledger", await writeLedger(tempDir, { findings, overallVerdict }), ...extraArgs]);
}

test("the choke point refuses every draft_gate input shape except the judged ledger, one row per shape", async () => {
  await withTempDir(async (tempDir) => {
    const flat = path.join(tempDir, "flat.json");
    await writeFile(flat, JSON.stringify([{ severity: "low", summary: "flat finding", angle: "correctness" }]), "utf8");
    const resurfacing = path.join(tempDir, "resurfacing.json");
    await writeFile(resurfacing, JSON.stringify([{ severity: "low", summary: "again", angle: "correctness", judgeDisposition: "act", resurfaces: "0123456789abcdef" }]), "utf8");
    // A ledger file without overallVerdict (JSON drops the undefined value).
    const noVerdictLedger = await writeLedger(tempDir, { overallVerdict: null, findings: [finding("low", "reject")], name: "no-verdict.json" });
    const judged = await writeLedger(tempDir, { overallVerdict: "clean", findings: [finding("low", "reject")] });
    const rows = [
      ["flat --findings-json", ["--verdict", "findings_present", "--findings-json", flat], /refusing --findings-json/],
      ["--findings-json with resurfaces", ["--verdict", "findings_present", "--findings-json", resurfacing], /refusing --findings-json/],
      ["verdict-only findings_present", ["--verdict", "findings_present"], /refusing a post without --findings-ledger/],
      ["verdict-only blocked", ["--verdict", "blocked"], /refusing a post without --findings-ledger/],
      ["--findings-file", ["--verdict", "findings_present", "--findings-file", flat], /refusing a post without --findings-ledger.*--findings-file/],
      ["ledger without overallVerdict", ["--verdict", "findings_present", "--findings-ledger", noVerdictLedger], /without overallVerdict/],
    ];
    for (const [name, args, pattern] of rows) {
      for (const priorCount of [0, 3]) {
        await seedPrior(repoRoot, priorHeads.slice(0, priorCount));
        const out = await post(args);
        assert.match(out.error ?? "", pattern, `${name} with ${priorCount} prior round(s)`);
        assert.equal(out.body, undefined, `${name} posts nothing`);
      }
    }
    await seedPrior(repoRoot, priorHeads);
    // An inline clean post with no findings flag, or only --findings-summary (the reconcile-draft-gate shape),
    // holds no finding and stays accepted; a fan-out one does not, and an inline clean post carrying
    // --findings-file is refused.
    assert.equal(verdictOf(await post(["--verdict", "clean"], { noSummary: true })), "clean");
    assert.equal(verdictOf(await post(["--verdict", "clean", "--execution-mode", "inline_single_agent"])), "clean");
    assert.match((await post(["--verdict", "clean", "--execution-mode", "fanout_fanin"])).error, /refusing a post without --findings-ledger/);
    assert.match((await post(["--verdict", "clean", "--execution-mode", "inline_single_agent", "--findings-file", flat])).error, /refusing a post without --findings-ledger/);
    const ok = await post(["--findings-ledger", judged]);
    assert.equal(ok.error, undefined);
    assert.equal(verdictOf(ok), "clean", "the valid judged ledger posts");
  }, { prefix: "dev-loops-round-cap-shapes-" });
});

test("with maxReviewRounds 0 the legacy shapes post as before", async () => {
  await withTempDir(async (tempDir) => {
    const out = await post(["--verdict", "findings_present"], { root: capOffRoot });
    assert.equal(out.error, undefined);
    await seedPrior(capOffRoot, priorHeads);
    const high = await writeLedger(tempDir, { findings: [finding("high", "act")] });
    const pastCapOff = await post(["--findings-ledger", high], { root: capOffRoot });
    assert.equal(verdictOf(pastCapOff), "findings_present");
  }, { prefix: "dev-loops-round-cap-off-" });
});

test("the structured findings path posts a defer target and a reason holding an issue id past the issue-id guard", async () => {
  await withTempDir(async (tempDir) => {
    const findingsPath = path.join(tempDir, "findings.json");
    await writeFile(findingsPath, JSON.stringify([
      { angle: "correctness", verdict: "findings_present", findings: [
        { severity: "low", summary: "deferred low", judgeDisposition: "defer", judgeReason: "tracked in #123 already", followUpIssueNumber: 77 },
      ] },
    ]), "utf8");
    const out = await post([
      "--verdict", "findings_present", "--findings-json", findingsPath,
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }),
    ], { root: capOffRoot });
    assert.equal(out.error, undefined);
    assert.match(out.body, /judge: _`defer`_ \(follow-up 77\) - tracked in 123 already/);
    assert.doesNotMatch(out.body, /#(?:123|77)/);
  }, { prefix: "dev-loops-round-cap-structured-ids-" });
});

// Past the cap round (round 5 of cap 4) only a high act item from a security angle blocks.
const pastCapRound = (tempDir, findings, opts) => seedPrior(repoRoot, [...priorHeads, "4".repeat(40)]).then(async () => post(["--findings-ledger", await writeLedger(tempDir, { findings }), ...(opts?.extraArgs ?? [])]));

test("past the cap a security high act item composes blocked with round_cap_reached, and a non-security high goes to the fixer", async () => {
  await withTempDir(async (tempDir) => {
    for (const angle of ["threat-model", "security", "renderer-security-delta-at-abc1234"]) {
      const out = await pastCapRound(tempDir, [finding("high", "act", { angle })]);
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), "blocked", angle);
      assert.match(out.body, /round_cap_reached/);
    }
    const explicit = await pastCapRound(tempDir, [finding("high", "act", { angle: "threat-model" })], { extraArgs: ["--verdict", "findings_present"] });
    assert.match(explicit.error, /--verdict "findings_present"/);
    for (const angle of ["holistic", "correctness"]) {
      const out = await pastCapRound(tempDir, [finding("high", "act", { angle })]);
      assert.equal(verdictOf(out), "findings_present", angle);
      assert.doesNotMatch(out.body, /round_cap_reached/);
    }
  }, { prefix: "dev-loops-round-cap-new-" });
});

test("past the cap a new medium act item without judgeFix keeps findings_present", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, [finding("medium", "act")]);
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "findings_present");
    assert.doesNotMatch(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-new-medium-" });
});

test("below the cap the same new act item keeps findings_present", async () => {
  await withTempDir(async (tempDir) => {
    await seedPrior(repoRoot, priorHeads.slice(0, 2));
    const out = await post(["--findings-ledger", await writeLedger(tempDir, { findings: [finding("high", "act")] })]);
    assert.equal(verdictOf(out), "findings_present");
    assert.doesNotMatch(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-below-" });
});

for (const severity of ["low", "nit"]) {
  test(`past the cap an all-${severity} act list raises no round_cap_reached blocker`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await pastCap(tempDir, [finding(severity, "act"), { ...finding(severity, "act"), summary: "second" }]);
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), "findings_present");
      assert.doesNotMatch(out.body, /round_cap_reached/);
    }, { prefix: "dev-loops-round-cap-lownit-" });
  });
}

test("past the cap a mixed round (one medium, two lows) keeps findings_present", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, [finding("medium", "act"), { ...finding("low", "act"), summary: "a" }, { ...finding("low", "act"), summary: "b" }]);
    assert.equal(verdictOf(out), "findings_present");
    assert.doesNotMatch(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-mixed-" });
});

test("past the cap a low defer and a nit reject post clean", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, [finding("low", "defer", { followUpDraft: { title: "t", body: "b" } }), finding("nit", "reject")], { overallVerdict: "clean" });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-round-cap-closed-" });
});

for (const [name, findings] of [
  ["a high defer", [finding("high", "defer", { followUpDraft: { title: "t", body: "b" } })]],
  ["a missing disposition", [{ severity: "low", angle: "correctness", summary: "unjudged" }]],
]) {
  test(`past the cap ${name} joins the blocker as severity_disagreement`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await pastCap(tempDir, findings, { overallVerdict: "clean" });
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), "blocked");
      assert.match(out.body, /severity_disagreement/);
    }, { prefix: "dev-loops-round-cap-disagree-" });
  });
}

test("past the cap a reasoned medium reject and a medium defer to another issue post clean with the judge reason shown", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, [
      finding("medium", "reject", { judgeReason: "reject-reason-text", summary: "rejected medium" }),
      finding("medium", "defer", { followUpIssueNumber: 99, judgeReason: "defer-reason-text", summary: "deferred medium" }),
    ], { overallVerdict: "clean" });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
    assert.doesNotMatch(out.body, /severity_disagreement/);
    assert.match(out.body, /judge: reject - reject-reason-text/);
    // The deferred medium sits in the visible body-only list, the rejected one in Details.
    assert.match(out.body.slice(0, out.body.indexOf("<details>")), /judge: _`defer`_ \(follow-up 99\) - defer-reason-text/);
  }, { prefix: "dev-loops-round-cap-final-medium-" });
});

test("past the cap a medium reject without a reason and a medium defer to the PR itself post clean", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, [finding("medium", "reject"), finding("medium", "defer", { followUpIssueNumber: 17 })], { overallVerdict: "clean" });
    assert.equal(verdictOf(out), "clean");
    assert.doesNotMatch(out.body, /severity_disagreement/);
  }, { prefix: "dev-loops-round-cap-self-defer-" });
});

test("the count reads the ledger's own gate-findings root, so a relocated --tmp-root still reaches the cap", async () => {
  await withTempDir(async (tempDir) => {
    const root = path.join(tempDir, "relocated");
    await seedPrior(repoRoot, []); // the default root holds no prior ledger
    await seedPrior(root, [...priorHeads, "4".repeat(40)]);
    const dir = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17");
    const ledger = await writeLedger(dir, { findings: [finding("high", "act", { angle: "threat-model" })], name: `draft_gate-${HEAD}.json` });
    const out = await post(["--findings-ledger", ledger]);
    assert.equal(verdictOf(out), "blocked");
    assert.match(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-relocated-" });
});

test("an inline clean post with a bare-array-written ledger carrying overallVerdict succeeds under the cap", async () => {
  await withTempDir(async (tempDir) => {
    const out = await post(["--verdict", "clean", "--findings-ledger", await writeLedger(tempDir, { overallVerdict: "clean", findings: [] })]);
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-round-cap-inline-ledger-" });
});

test("the count includes an unreadable in-range ledger and ignores sidecars", async () => {
  await withTempDir(async (tempDir) => {
    const ledger = await writeLedger(tempDir, { findings: [finding("high", "act", { angle: "threat-model" })] });
    const sidecars = priorHeads.flatMap((h) => [`draft_gate-${h}.act-list.json`, `draft_gate-${h}.judged-ledger.json`]);
    await seedPrior(repoRoot, priorHeads, { extraNames: sidecars });
    assert.equal(verdictOf(await post(["--findings-ledger", ledger])), "findings_present", "3 rounds plus sidecars is the cap round 4, not past it");
    await seedPrior(repoRoot, priorHeads, { unreadable: ["4".repeat(40)] });
    assert.equal(verdictOf(await post(["--findings-ledger", ledger])), "blocked", "an unreadable in-range ledger is the fourth prior round, so the security high is past the cap");
  }, { prefix: "dev-loops-round-cap-count-" });
});

test("four rounds before the old cutoff still put a security high past the cap", async () => {
  await withTempDir(async (tempDir) => {
    const dir = path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-17");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const rounds = [
      ["1", "clean", "2026-10-24T10:10:17.964Z"], ["2", "clean", "2026-10-25T21:31:53.080Z"],
      ["3", "findings_present", "2026-10-25T22:04:19.514Z"], ["4", "clean", "2026-10-25T22:32:10.233Z"],
    ];
    for (const [c, verdict, loggedAt] of rounds) {
      await writeFile(path.join(dir, `draft_gate-${c.repeat(40)}.json`), JSON.stringify({
        repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: c.repeat(40), verdict, loggedAt, findings: [],
      }), "utf8");
    }
    const out = await post(["--findings-ledger", await writeLedger(tempDir, { findings: [finding("high", "act", { angle: "security" })] })]);
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "blocked");
    assert.match(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-replay-" });
});

// Operator-cleared cap round: the writer reads the focus file through the same operatorClearsCapStop predicate as the router.
const capPriorHeads = ["1", "2", "3", "4", "5", "6"].map((c) => c.repeat(40));
const capActs = [
  { severity: "medium", summary: "first medium act", judgeDisposition: "act", judgeFix: "fix one", files: ["a.mjs"], line: 1 },
  { severity: "medium", summary: "second medium act", judgeDisposition: "act", judgeFix: "fix two", files: ["b.mjs"], line: 2 },
  { severity: "low", summary: "third low act", judgeDisposition: "act", judgeFix: "fix three", files: ["c.mjs"], line: 3 },
];

async function seedCapRound(tempDir, { decided }) {
  await seedPrior(repoRoot, capPriorHeads);
  const capLog = path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-17", `draft_gate-${capPriorHeads.at(-1)}.json`);
  const log = JSON.parse(await readFile(capLog, "utf8"));
  log.findings = capActs;
  await writeFile(capLog, JSON.stringify(log), "utf8");
  const fingerprints = actFingerprintSet(log);
  assert.equal(fingerprints.length, 3);
  const focus = path.join(tempDir, "focus.json");
  await writeFile(focus, JSON.stringify({ items: fingerprints.slice(0, decided).map((fingerprint) => ({ fingerprint, decision: "act" })) }), "utf8");
  return { focus, fingerprints, ledger: await writeLedger(tempDir, { overallVerdict: "clean", findings: [] }) };
}

test("a clean ledger past the scoped final round posts when the operator focus file covers every cap-round act fingerprint", async () => {
  await withTempDir(async (tempDir) => {
    const { focus, ledger } = await seedCapRound(tempDir, { decided: 3 });
    const out = await post(["--verdict", "clean", "--findings-ledger", ledger, "--operator-focus-file", focus]);
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-round-cap-focus-clear-" });
});

// GATE-EXEC-CAP-BRAKES: a signed operator grant of exactly one round lets the draft post and the pre_approval post run past the ceiling.
const grantRuntimeEnv = (grantEnv) => ({ ...runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: grantEnv.DEVLOOPS_APPROVAL_DIR });

test("a draft_gate post past the ceiling is accepted for the granted round only, and the next round is refused with the same env", async () => {
  await withTempDir(async (tempDir) => {
    const { focus, ledger } = await seedCapRound(tempDir, { decided: 0 });
    const { env: grantEnv, grant } = makeRoundGrantEnv();
    const env = grantRuntimeEnv(grantEnv);
    const args = ["--verdict", "clean", "--findings-ledger", ledger, "--operator-focus-file", focus];
    const facts = { gate: "draft_gate", round: 7, repo: "owner/repo", pr: 17, headSha: HEAD };
    const refused = await post(args, { env });
    assert.match(refused.error, /round_cap_reached: this would be draft_gate round 7 and the ceiling is 6/);
    assert.equal(refused.error.includes(buildGrantQuestion(facts)), false, "the message names the template; the recovery fills the question");
    assert.ok(refused.recovery.includes(`\`${buildGrantQuestion(facts)}\``));
    // Only round 7 is signed: the one env holds no record for round 8.
    grant(facts);
    const granted = await post(args, { env });
    assert.equal(granted.error, undefined);
    assert.equal(verdictOf(granted), "clean");
    // The next round (one more closed round) is refused again with that env until the next grant.
    await seedPrior(repoRoot, [...capPriorHeads, "7".repeat(40)]);
    const next = await post(args, { env });
    assert.match(next.error, /round 8 /);
    assert.ok(next.recovery.includes(`\`${buildGrantQuestion({ ...facts, round: 8 })}\``));
  }, { prefix: "dev-loops-round-cap-grant-draft-" });
});

test("a pre_approval_gate post past the ceiling is accepted for the granted round only, and the next round is refused with the same env", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act", { judgeFix: "add the guard" });
    const { env: grantEnv, grant } = makeRoundGrantEnv();
    const env = grantRuntimeEnv(grantEnv);
    const round = (priors) => postPreApprovalRound(tempDir, [act], 0, { priorAct: true, env, setup: async () => ({ head: HEAD, priors }) });
    const facts = { gate: "pre_approval_gate", round: 5, repo: "owner/repo", pr: 17, headSha: HEAD };
    const refused = await round([...priorHeads, extraPriors[0]]);
    assert.match(refused.error, /round_cap_reached: this would be pre_approval_gate round 5/);
    assert.ok(refused.recovery.includes(`\`${buildGrantQuestion(facts)}\``));
    grant(facts);
    const granted = await round([...priorHeads, extraPriors[0]]);
    assert.equal(granted.error, undefined);
    const next = await round([...priorHeads, ...extraPriors]);
    assert.match(next.error, /round_cap_reached: this would be pre_approval_gate round 6/);
    assert.ok(next.recovery.includes(`\`${buildGrantQuestion({ ...facts, round: 6 })}\``));
  }, { prefix: "dev-loops-round-cap-grant-pre-" });
});

// GATE-EXEC-CAP-BRAKES: past the ceiling every refusal is the same operator decision at any round count (cap+3, cap+4, cap+10), with a hook key and without one.
const grantHeads = (n) => Array.from({ length: n }, (_, i) => (i + 1).toString(16).padStart(2, "0").repeat(20));
for (const [gate, cap] of [["draft_gate", 4], ["pre_approval_gate", 2]]) {
  for (const offset of [3, 4, 10]) {
    const round = cap + offset;
    test(`${gate} round cap+${offset} is refused with the filled grant question and the keyless exit, with and without the hook key`, async () => {
      await withTempDir(async (tempDir) => {
        const { env: keyedGrantEnv, grant } = makeRoundGrantEnv();
        // A record for round 1 makes the key exist while no record matches this round.
        grant({ gate, round: 1, repo: "owner/repo", pr: 17, headSha: HEAD });
        const act = finding("medium", "act", { judgeFix: "add the guard" });
        let refuse;
        if (gate === "draft_gate") {
          const seeded = offset === 3 ? await seedCapRound(tempDir, { decided: 0 }) : { focus: null, ledger: (await seedPrior(repoRoot, grantHeads(round - 1)), await writeLedger(tempDir, { overallVerdict: "clean", findings: [] })) };
          refuse = (env) => post(["--verdict", "clean", "--findings-ledger", seeded.ledger, ...(seeded.focus ? ["--operator-focus-file", seeded.focus] : [])], { env });
        } else {
          refuse = (env) => postPreApprovalRound(tempDir, [act], 0, { priorAct: true, env, setup: async () => ({ head: HEAD, priors: grantHeads(round - 1) }) });
        }
        for (const env of [grantRuntimeEnv(keyedGrantEnv), keylessEnv()]) {
          const out = await refuse(env);
          assert.match(out.error, new RegExp(`round_cap_reached: this would be ${gate} round ${round} and the ceiling is ${cap + 2}`));
          assert.match(out.recovery, /^stop: report_blocked with blockedOn operator_decision \(round_cap_reached\)/);
          assert.ok(out.recovery.includes(`\`${buildGrantQuestion({ gate, round, repo: "owner/repo", pr: 17, headSha: HEAD })}\``), out.recovery);
          assert.match(out.recovery, /Keyless exit: .*`gates\.<draft\|preApproval>\.maxReviewRounds`/);
          assert.equal(/passes an operator focus file/.test(out.recovery), offset === 3, "the focus-file exit stays at cap+3 only");
        }
      }, { prefix: "dev-loops-round-cap-refusals-" });
    });
  }
}

test("3652: a clean ledger posts when its only open act item has a defer decision in the operator focus file", async () => {
  await withTempDir(async (tempDir) => {
    const act = { ...capActs[0], angle: "correctness" };
    const ledger = await writeLedger(tempDir, { overallVerdict: "findings_present", findings: [act] });
    const [fingerprint] = actFingerprintSet({ findings: [act] });
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint, decision: "defer" }] }), "utf8");
    const out = await post(["--verdict", "clean", "--findings-ledger", ledger, "--operator-focus-file", focus], { root: capOffRoot });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-defer-clean-" });
});

for (const [name, decided] of [["no focus file", null], ["a focus file that misses one act fingerprint", 2]]) {
  test(`a clean ledger past the scoped final round refuses round_cap_reached with ${name}, and the recovery names the fingerprints`, async () => {
    await withTempDir(async (tempDir) => {
      const { focus, fingerprints, ledger } = await seedCapRound(tempDir, { decided: decided ?? 0 });
      const options = parseUpsertCheckpointVerdictCliArgs([
        "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--verdict", "clean", "--findings-summary", "s", "--next-action", "n", "--inline-reason", "r", "--findings-ledger", ledger,
        ...(decided === null ? [] : ["--operator-focus-file", focus]),
      ]);
      const error = await upsertCheckpointVerdict(options, { env: keylessEnv(), ghCommand: "gh", repoRoot, runChild: makeRunChild([]) }).catch((e) => e);
      assert.match(error.message, /round_cap_reached/);
      assert.match(error.recovery, /^stop: report_blocked with blockedOn operator_decision \(round_cap_reached\)/);
      assert.match(error.recovery, /--operator-focus-file/);
      for (const fingerprint of fingerprints) assert.ok(error.recovery.includes(fingerprint));
    }, { prefix: "dev-loops-round-cap-focus-refuse-" });
  });
}

test("the round after the one more scoped round is refused again, even with a covering focus file", async () => {
  await withTempDir(async (tempDir) => {
    const heads = [...priorHeads, ...extraPriors, "6".repeat(40), "7".repeat(40)];
    await seedPrior(repoRoot, heads, { withAct: true });
    const log = JSON.parse(await readFile(path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-17", `draft_gate-${heads[0]}.json`), "utf8"));
    const fingerprints = actFingerprintSet(log);
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: fingerprints.map((fingerprint) => ({ fingerprint, decision: "act" })) }), "utf8");
    const options = parseUpsertCheckpointVerdictCliArgs([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--verdict", "clean", "--findings-summary", "s", "--next-action", "n", "--inline-reason", "r",
      "--findings-ledger", await writeLedger(tempDir, { overallVerdict: "clean", findings: [] }), "--operator-focus-file", focus,
    ]);
    const error = await upsertCheckpointVerdict(options, { env: keylessEnv(), ghCommand: "gh", repoRoot, runChild: makeRunChild([]) }).catch((e) => e);
    assert.match(error.message, /round_cap_reached/);
    assert.match(error.message, /round 8 /);
    for (const fingerprint of fingerprints) assert.ok(error.recovery.includes(fingerprint));
  }, { prefix: "dev-loops-round-cap-refused-again-" });
});

const focusArgs = (gate) => ["--repo", "owner/repo", "--pr", "17", "--gate", gate, "--head-sha", HEAD, "--verdict", "clean", "--findings-summary", "s", "--next-action", "n", "--inline-reason", "r", "--operator-focus-file", "focus.json"];
test("--operator-focus-file is accepted on --gate pre_approval_gate and refused on --gate review", () => {
  assert.equal(parseUpsertCheckpointVerdictCliArgs(focusArgs("pre_approval_gate")).operatorFocusFile, "focus.json");
  assert.throws(() => parseUpsertCheckpointVerdictCliArgs(focusArgs("review")), /--operator-focus-file applies only to a draft_gate or pre_approval_gate post/);
});

// ADR 0191 (#2937 S4a): the cap round fixes judge-specified remedies, the next round is the one closure round, a later round is refused.
const withFix = { judgeFix: "the remedy and the test to add" };
const pr2944Shape = () => [
  finding("medium", "act", { ...withFix, resurfaces: "64c4d8f93e0f7ffd" }),
  finding("medium", "act", withFix),
  { ...finding("low", "act", withFix), summary: "low act" },
  { ...finding("nit", "act", withFix), summary: "nit act" },
  { ...finding("medium", "defer", { ...withFix, followUpIssueNumber: 2940 }), summary: "deferred medium" },
];
const extraPriors = ["4", "5"].map((c) => c.repeat(40));

test("at the cap round judge-acted findings with a remedy compose findings_present, with no round_cap_reached", async () => {
  await withTempDir(async (tempDir) => {
    const out = await pastCap(tempDir, pr2944Shape());
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "findings_present");
    assert.doesNotMatch(out.body, /round_cap_reached/);
  }, { prefix: "dev-loops-round-cap-closure-cap-" });
});

test("rounds cap+1 and cap+2 post as draft scoped rounds that go to the fixer, and a round past them is refused with round_cap_reached and the focus-file recovery (GATE-EXEC-CAP-BRAKES)", async () => {
  await withTempDir(async (tempDir) => {
    for (const priors of [[...priorHeads, extraPriors[0]], [...priorHeads, ...extraPriors]]) {
      await seedPrior(repoRoot, priors);
      const scoped = await post(["--findings-ledger", await writeLedger(tempDir, { findings: pr2944Shape() })]);
      assert.equal(scoped.error, undefined, "the scoped round is not refused");
      assert.equal(verdictOf(scoped), "findings_present", "a scoped round with non-security act items goes to the fixer, no operator question");
      assert.doesNotMatch(scoped.body, /round_cap_reached/);
    }
    await seedPrior(repoRoot, [...priorHeads, ...extraPriors, "6".repeat(40)], { withAct: true });
    const options = parseUpsertCheckpointVerdictCliArgs([
      "--repo", "owner/repo", "--pr", "17", "--gate", "draft_gate", "--head-sha", HEAD, "--findings-summary", "s", "--next-action", "n", "--inline-reason", "r",
      "--findings-ledger", await writeLedger(tempDir, { findings: pr2944Shape() }),
    ]);
    const posted = [];
    const error = await upsertCheckpointVerdict(options, { env: keylessEnv(), ghCommand: "gh", repoRoot, runChild: makeRunChild(posted) }).catch((e) => e);
    assert.match(error.message ?? "", /round_cap_reached.*round 7 .*ceiling is 6/);
    assert.match(error.recovery, /loop gate-coordination, write-gate-context\.mjs, upsert-checkpoint-verdict\.mjs and emit-fixer-work-order\.mjs/);
    assert.deepEqual(posted, [], "nothing is posted");
  }, { prefix: "dev-loops-round-cap-closure-next-" });
});

test("an inline clean draft_gate post with only --findings-summary is refused past the ceiling and accepted at the cap round (ADR 0208)", async () => {
  await seedPrior(repoRoot, [...priorHeads, ...extraPriors, "6".repeat(40)], { withAct: true });
  const refused = await post(["--verdict", "clean", "--execution-mode", "inline_single_agent"]);
  assert.match(refused.error ?? "", /round_cap_reached.*round 7 .*ceiling is 6/);
  assert.equal(refused.body, undefined, "nothing is posted");
  // No draft_gate verdict is posted at the head, so the converged post is not runnable: the refusal names the body-only rerun (GATE-EXEC-BODY-ONLY-RERUN).
  assert.match(refused.error ?? "", /rerun the round.*GATE-EXEC-BODY-ONLY-RERUN/);
  assert.doesNotMatch(refused.error ?? "", /--converged-json/);
  // A posted unconverged findings_present verdict at the head makes the converged post runnable: the refusal names it.
  const postedFindings = { ...visibleCleanDraft, body: visibleCleanDraft.body.replace("**Verdict:** clean", "**Verdict:** findings_present") };
  const withVerdict = await post(["--verdict", "clean", "--execution-mode", "inline_single_agent"], { issueComments: [postedFindings] });
  assert.match(withVerdict.error ?? "", /round_cap_reached.*--converged-json.*bodyOnly: true/);
  assert.doesNotMatch(withVerdict.error ?? "", /rerun the round/);
  // A posted findings_present verdict that already carries a converged block is not runnable again: the refusal names the rerun.
  const convergedFindings = { ...postedFindings, body: `${postedFindings.body}\n**Converged:** fixer \`${"c".repeat(40)}\` delta \`sha256:${"c".repeat(64)}\`` };
  const alreadyConverged = await post(["--verdict", "clean", "--execution-mode", "inline_single_agent"], { issueComments: [convergedFindings] });
  assert.match(alreadyConverged.error ?? "", /rerun the round.*GATE-EXEC-BODY-ONLY-RERUN/);
  assert.doesNotMatch(alreadyConverged.error ?? "", /--converged-json/);
  await seedPrior(repoRoot, priorHeads);
  assert.equal(verdictOf(await post(["--verdict", "clean", "--execution-mode", "inline_single_agent"])), "clean");
});

test("at the cap round a high act item goes to the fixer with or without judgeFix, a security high included", async () => {
  await withTempDir(async (tempDir) => {
    assert.equal(verdictOf(await pastCap(tempDir, [finding("high", "act")])), "findings_present");
    assert.equal(verdictOf(await pastCap(tempDir, [finding("high", "act", withFix)])), "findings_present");
    assert.equal(verdictOf(await pastCap(tempDir, [finding("high", "act", { ...withFix, angle: "threat-model" })])), "findings_present");
  }, { prefix: "dev-loops-round-cap-closure-nofix-" });
});

// ADR 0188 + ADR 0191: the judge-marked failOpen enters through --judge-verdict, is stamped on the ledger finding and read by pastCapBlockers.
async function judgedLedgerPath(raw, disposition) {
  const judgeVerdict = path.join(repoRoot, "judge-verdict.json");
  await writeFile(judgeVerdict, JSON.stringify({
    headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] },
    dispositions: [{ index: 0, title: "t", detail: "d", fix: "the remedy and the test to add", reason: "r", rationale: "why", failOpen: true, ...disposition }],
  }), "utf8");
  await writeGateFindingsLog({
    repo: "owner/repo", pr: 17, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", findings: JSON.stringify([raw]), judgeVerdict, tmpRoot: path.join(repoRoot, "tmp"),
  }, { repoRoot });
  return path.join(repoRoot, "tmp", "gate-findings", "owner-repo", "pr-17", `draft_gate-${HEAD}.json`);
}
const rawMedium = { severity: "medium", angle: "correctness", summary: "fail-open medium", disposition: "accepted-for-fix" };

test("a judge-marked failOpen medium rejected with a judgeReason past the cap blocks as severity_disagreement", async () => {
  await seedPrior(repoRoot, priorHeads);
  const out = await post(["--findings-ledger", await judgedLedgerPath(rawMedium, { disposition: "reject" })]);
  assert.equal(out.error, undefined);
  assert.equal(verdictOf(out), "blocked");
  assert.match(out.body, /severity_disagreement/);
});

test("a judge-marked failOpen act item with a judgeFix at the cap round goes to the closure fixer without a blocker", async () => {
  await seedPrior(repoRoot, priorHeads);
  const out = await post(["--findings-ledger", await judgedLedgerPath(rawMedium, { disposition: "act" })]);
  assert.equal(out.error, undefined);
  assert.equal(verdictOf(out), "findings_present");
  assert.doesNotMatch(out.body, /round_cap_reached/);
});


test("closureFromHeadOf, shared by the poster and resolveClosureRound, refuses a blank or non-string last head with one message", async () => {
  const { closureFromHeadOf } = await import("../../scripts/github/_gate-round-cap.mts");
  const message = /closure round reached but the latest closed prior round's head cannot be recovered/;
  for (const headSha of ["", "  ", 7, undefined]) assert.throws(() => closureFromHeadOf([{ headSha }]), message);
  assert.throws(() => closureFromHeadOf([]), message);
  assert.equal(closureFromHeadOf([{ headSha: ` ${"A".repeat(40)} ` }]), "a".repeat(40));
});

test("the closure round line renders a normalized full SHA and refuses a short, blank or missing head", () => {
  const line = (closureFromHead) => renderGateReviewCommentBody({ gate: "draft_gate", headSha: HEAD, repo: "o/r", verdict: "clean", closureFromHead });
  for (const [input, rendered] of [["a".repeat(40), "a".repeat(40)], ["b".repeat(64), "b".repeat(64)], [` ${"A".repeat(40)} `, "a".repeat(40)]]) {
    assert.match(line(input), new RegExp(`closure round: diff from ${rendered}\\b`));
  }
  for (const input of ["abc1234", "", "  ", null, undefined]) assert.doesNotMatch(line(input), /closure round: diff from/, String(input));
});

const visibleCleanDraft = { id: 98, user: { login: "gate-bot" }, author_association: "OWNER", body: `### Gate review: \`draft_gate\`\n\n**Reviewed head SHA:** \`${HEAD}\`\n**Verdict:** clean\n\n**Findings summary:** clean\n\n**Next action:** follow the verdict`, html_url: "https://github.com/owner/repo/pull/17#issuecomment-98", updated_at: "2026-05-30T17:00:00Z" };

// GATE-EXEC-CAP-BRAKES: pre_approval_gate has its own cap (default 2). At the cap round a high without a judgeFix blocks;
// a high with a judgeFix goes to the fixer. A scoped final round (count cap+1) sends every act item to the operator.
async function postPreApprovalRound(tempDir, findings, priorHeadCount, { setup, extraArgs = [], threads = [], liveLog = false, priorAct = false, env = keylessEnv(), executionMode } = {}) {
  const root = path.join(tempDir, "pre-cap-root");
  await mkdir(path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17"), { recursive: true });
  await writeFile(path.join(root, ".devloops"), "version: 1\nrefinement:\n  maxCopilotRounds: 0\ngates:\n  requireFanoutEvidence: false\n", "utf8");
  // `setup` builds a real git history under the root and returns the posted head and the closed prior heads.
  const { head, priors } = setup ? await setup(root) : { head: HEAD, priors: priorHeads.slice(0, priorHeadCount) };
  for (const [i, prior] of priors.entries()) {
    await writeFile(path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17", `pre_approval_gate-${prior}.json`), JSON.stringify({
      repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: prior, verdict: "findings_present", loggedAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`, findings: priorAct ? [{ severity: "medium", summary: "open act", judgeDisposition: "act", judgeFix: "fix it", file: "a.mjs", line: 1 }] : [],
    }), "utf8");
  }
  // A decline-closed item needs this head's live round log, which the thread reply must postdate.
  if (liveLog) await writeSealed(path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17", `pre_approval_gate-${head}.json`), JSON.stringify({ repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-09-23T00:00:00.000Z", findings }));
  const ledger = await writeLedger(tempDir, { findings, overallVerdict: findings.some((f) => f.judgeDisposition === "act") ? "findings_present" : "clean", gate: "pre_approval_gate", head, executionMode });
  const args = [
    "--repo", "owner/repo", "--pr", "17", "--gate", "pre_approval_gate", "--head-sha", head, "--findings-ledger", ledger,
    "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 0, question: 0, nit: 0 }), "--findings-summary", "pre cap", "--next-action", "follow the verdict", "--inline-reason", "pre cap", ...extraArgs,
  ];
  const posted = [];
  try {
    const result = await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env, ghCommand: "gh", repoRoot: root, runChild: makeRunChild(posted, { isDraft: false, head, issueComments: [{ ...visibleCleanDraft, body: visibleCleanDraft.body.replace(HEAD, head) }], threads }), checkBaseFreshness: async () => ({ ok: true, status: "base_current" }), evaluatePrSizeBudget: async () => ({ outcome: "pass", t1SliceLoc: 0 }) });
    return { result, body: posted.join("\n") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), recovery: error?.recovery };
  }
}

// GATE-EXEC-CAP-BRAKES: the poster passes the PR base to the round count, so a round forced by a base merge is the cap round, not the scoped final round.
test("pre_approval_gate cap: a round forced by a base merge is the cap round, so a medium act still goes to the fixer", async () => {
  const setup = async (root) => {
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } }).trim();
    const commit = async (file) => { await writeFile(path.join(root, file), file, "utf8"); git("add", file); git("commit", "-q", "-m", file); return git("rev-parse", "HEAD"); };
    git("init", "-q", "-b", "main");
    await commit("a.txt");
    git("checkout", "-q", "-b", "pr");
    const prHead = await commit("b.txt");
    git("checkout", "-q", "main");
    const main = await commit("c.txt");
    git("checkout", "-q", "pr");
    git("merge", "-q", "--no-ff", "-m", "merge main", "main");
    git("update-ref", "refs/remotes/origin/main", main);
    const merged = git("rev-parse", "HEAD");
    return { head: merged, priors: [priorHeads[0], prHead] };
  };
  // The file's PATH stub answers every git call with success and no output; this test needs the real git for the merge-forced check.
  const stubbedPath = process.env.PATH;
  process.env.PATH = originalPath;
  try {
    await withTempDir(async (tempDir) => {
      const out = await postPreApprovalRound(tempDir, [finding("medium", "act", { judgeFix: "add the guard" })], 0, { setup });
      assert.equal(out.error, undefined);
      // Without the PR base the merged head would be round 3 (the scoped final round) and the medium would block.
      assert.equal(verdictOf(out), "findings_present");
    }, { prefix: "dev-loops-pre-cap-forced-" });
  } finally {
    process.env.PATH = stubbedPath;
  }
});

test("pre_approval_gate refuses a post past the ceiling with round_cap_reached and the focus-file recovery, and still posts the scoped rounds cap+1 and cap+2", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act", { judgeFix: "add the guard" });
    // Cap 2: three closed prior rounds make round 4 (cap+2), still scoped.
    const scoped = await postPreApprovalRound(tempDir, [act], 3, { priorAct: true });
    assert.equal(scoped.error, undefined);
    assert.equal(verdictOf(scoped), "findings_present");
    // Four closed prior rounds make round 5 (cap+3): refused for the operator.
    const past = await postPreApprovalRound(tempDir, [act], 0, { priorAct: true, setup: async () => ({ head: HEAD, priors: [...priorHeads, extraPriors[0]] }) });
    assert.match(past.error ?? "", /round_cap_reached: this would be pre_approval_gate round 5 and the ceiling is 4 \(cap 2/);
    assert.match(past.error ?? "", /edit the PR body and rerun the round.*\(GATE-EXEC-BODY-ONLY-RERUN\)/);
    assert.doesNotMatch(past.error ?? "", /--converged-json/);
  }, { prefix: "dev-loops-pre-ceiling-" });
});

// Past the ceiling the pre_approval_gate poster accepts the body-only rerun of a retained PR-body round after a body edit, and refuses it when the body did not change.
test("past the ceiling the pre_approval_gate poster accepts the body-only rerun after a PR-body edit and refuses it when the body did not change", async () => {
  await withTempDir(async (tempDir) => {
    const bodyAct = { ...finding("medium", "act", { judgeFix: "edit the PR body" }), remedyKind: "pr_body", file: "README.md", line: 1 };
    const retainedBody = "the body the retained round read";
    for (const [reviewedBody, refused] of [[DEFAULT_TEST_PR_BODY, false], [retainedBody, true]]) {
      const setup = async (root) => {
        const dir = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17");
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `pre_approval_gate-${HEAD}.round-1.json`), JSON.stringify({ repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD, verdict: "findings_present", loggedAt: "2026-11-06T00:00:00.000Z", prBodySha256: prBodySha256(retainedBody), findings: [bodyAct] }), "utf8");
        const ctx = path.join(root, buildGateContextPath({ repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" }));
        await mkdir(path.dirname(ctx), { recursive: true });
        await writeFile(ctx, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(reviewedBody) }] }), "utf8");
        return { head: HEAD, priors: priorHeads };
      };
      const out = await postPreApprovalRound(tempDir, [finding("low", "reject")], 0, { setup });
      if (refused) assert.match(out.error ?? "", /^round_cap_reached: this would be pre_approval_gate round 5 and the ceiling is 4/);
      else {
        assert.equal(out.error, undefined, out.error);
        assert.ok(out.body, "the body-only rerun is posted");
      }
    }
  }, { prefix: "dev-loops-pre-bodyonly-rerun-" });
});

// Issue 4819: the retained mixed round is round cap+2. The rerun's stamped ledger keeps the poster at that round; an unstamped one is past the ceiling.
test("4819: past the scoped rounds the pre_approval_gate poster accepts the stamped body-only rerun of a mixed round and counts an unstamped ledger", async () => {
  await withTempDir(async (tempDir) => {
    const bodyAct = { ...finding("medium", "act", { judgeFix: "edit the PR body" }), remedyKind: "pr_body", file: "README.md", line: 1 };
    const codeAct = finding("medium", "act", { judgeFix: "add the guard" });
    for (const stamp of [true, false]) {
      const setup = async (root) => {
        const dir = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17");
        await mkdir(dir, { recursive: true });
        const base = { repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD };
        await writeFile(path.join(dir, `pre_approval_gate-${HEAD}.round-1.json`), JSON.stringify({ ...base, verdict: "findings_present", loggedAt: "2026-11-06T00:00:00.000Z", prBodySha256: prBodySha256("the old body"), findings: [bodyAct, codeAct] }), "utf8");
        await writeFile(path.join(dir, `pre_approval_gate-${HEAD}.json`), JSON.stringify({ ...base, verdict: "clean", loggedAt: "2026-11-07T00:00:00.000Z", prBodySha256: prBodySha256(DEFAULT_TEST_PR_BODY), findings: [], ...(stamp ? { bodyOnlyRerun: true } : {}) }), "utf8");
        return { head: HEAD, priors: priorHeads };
      };
      const out = await postPreApprovalRound(tempDir, [finding("low", "reject")], 0, { setup });
      if (stamp) assert.equal(out.error, undefined, out.error);
      else assert.match(out.error ?? "", /^round_cap_reached: this would be pre_approval_gate round 5 and the ceiling is 4/);
    }
  }, { prefix: "dev-loops-pre-mixed-rerun-" });
});

// Round cap+3, opened by the operator: the finished rerun posts. A later decision never turns an unstamped full round into a rerun.
test("4819: at cap+3 the pre_approval_gate poster posts the stamped rerun of a mixed list and refuses an unstamped round with a later decision", async () => {
  await withTempDir(async (tempDir) => {
    const bodyAct = { ...finding("medium", "act", { judgeFix: "edit the PR body" }), remedyKind: "pr_body", file: "README.md", line: 1 };
    const codeAct = { ...finding("medium", "act", { judgeFix: "add the guard" }), summary: "a code finding" };
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: actFingerprintSet({ findings: [codeAct] }).map((fingerprint) => ({ fingerprint, decision: "defer" })) }), "utf8");
    // Unstamped first: the stamped case seeds one more prior round into the same directory.
    for (const stamp of [false, true]) {
      const setup = async (root) => {
        const dir = path.join(root, "tmp", "gate-findings", "owner-repo", "pr-17");
        await mkdir(dir, { recursive: true });
        const base = { repo: "owner/repo", pr: 17, gate: "pre_approval_gate", headSha: HEAD };
        await writeFile(path.join(dir, `pre_approval_gate-${HEAD}.round-1.json`), JSON.stringify({ ...base, verdict: "findings_present", loggedAt: "2026-11-06T00:00:00.000Z", prBodySha256: prBodySha256("the old body"), findings: [bodyAct, codeAct] }), "utf8");
        await writeFile(path.join(dir, `pre_approval_gate-${HEAD}.json`), JSON.stringify({ ...base, verdict: "clean", loggedAt: "2026-11-07T00:00:00.000Z", prBodySha256: prBodySha256(DEFAULT_TEST_PR_BODY), findings: [], ...(stamp ? { bodyOnlyRerun: true } : {}) }), "utf8");
        return { head: HEAD, priors: stamp ? [...priorHeads, extraPriors[0]] : priorHeads };
      };
      const out = await postPreApprovalRound(tempDir, [finding("low", "reject")], 0, { setup, extraArgs: ["--operator-focus-file", focus] });
      if (stamp) assert.equal(out.error, undefined, out.error);
      else assert.match(out.error ?? "", /^round_cap_reached: this would be pre_approval_gate round 5 and the ceiling is 4/);
    }
  }, { prefix: "dev-loops-pre-mixed-cap3-" });
});

for (const [label, extra, severity] of [["high", {}, "high"], ["fail-open", { failOpen: true }, "medium"]]) {
  test(`4819: pre_approval_gate past the cap: a mixed list with a ${label} item the operator closed with every other item posts clean`, async () => {
    await withTempDir(async (tempDir) => {
      const bodyAct = { ...finding("medium", "act", { judgeFix: "edit the PR body" }), remedyKind: "pr_body", file: "README.md", line: 1 };
      const act = { ...finding(severity, "act", { judgeFix: "add the guard" }), summary: "a code finding", ...extra };
      const focus = path.join(tempDir, "focus.json");
      await writeFile(focus, JSON.stringify({ items: actFingerprintSet({ findings: [bodyAct, act] }).map((fingerprint) => ({ fingerprint, decision: "defer" })) }), "utf8");
      const out = await postPreApprovalRound(tempDir, [bodyAct, act], 2, { extraArgs: ["--operator-focus-file", focus] });
      assert.equal(out.error, undefined, out.error);
      assert.equal(verdictOf(out), "clean");
    }, { prefix: "dev-loops-pre-cap-mixed-closed-" });
  });
}

test("an operator-deferred act item on a ready PR posts clean on pre_approval_gate with the focus file", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act", { judgeFix: "add the guard" });
    const [fingerprint] = actFingerprintSet({ findings: [act] });
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint, decision: "defer" }] }), "utf8");
    const out = await postPreApprovalRound(tempDir, [act], 0, { extraArgs: ["--operator-focus-file", focus] });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-pre-defer-clean-" });
});

// Past the scoped final round (two closed prior rounds) an operator-closed or decline-closed act item raises no round_cap_reached blocker.
test("pre_approval_gate past the cap: an operator-deferred medium act item posts clean with the focus file", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act", { judgeFix: "add the guard" });
    const [fingerprint] = actFingerprintSet({ findings: [act] });
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint, decision: "defer" }] }), "utf8");
    const out = await postPreApprovalRound(tempDir, [act], 2, { extraArgs: ["--operator-focus-file", focus] });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-pre-cap-defer-" });
});

test("pre_approval_gate past the cap: a decline-closed medium act item posts clean", async () => {
  await withTempDir(async (tempDir) => {
    const act = finding("medium", "act", { judgeFix: "add the guard" });
    const thread = {
      id: "PRRT_1", isResolved: true, isOutdated: false, path: "src/db.mjs", line: 1,
      comments: { nodes: [
        { id: "C1", databaseId: 1, body: buildFindingMarker({ fp: fingerprintFinding(act), severity: "medium", angle: "correctness", round: 1 }), author: { login: "gate-bot", __typename: "User" } },
        { id: "C2", databaseId: 2, body: "<!-- dev-loops:declined -->\nNot changed: does not reproduce.", createdAt: "2026-09-24T00:00:00.000Z", author: { login: "gate-bot", __typename: "User" } },
      ] },
    };
    const out = await postPreApprovalRound(tempDir, [act], 2, { threads: [thread], liveLog: true });
    assert.equal(out.error, undefined);
    assert.equal(verdictOf(out), "clean");
  }, { prefix: "dev-loops-pre-cap-declined-" });
});

for (const [name, findings, priorCount, expected] of [
  ["round 1 ignores the cap: a high without a judgeFix stays findings_present", [finding("high", "act")], 0, "findings_present"],
  ["the cap round sends a high act to the fixer, with or without a judgeFix", [finding("high", "act")], 1, "findings_present"],
  ["the cap round composes findings_present for a question act (issue 3723)", [finding("question", "act")], 1, "findings_present"],
  ["the cap round sends a high act with a judgeFix to the fixer", [finding("high", "act", { judgeFix: "add the guard" })], 1, "findings_present"],
  ["the cap round sends a security high act to the fixer: the floor starts past it", [finding("high", "act", { judgeFix: "add the guard", angle: "threat-model" })], 1, "findings_present"],
  ["the cap round sends a medium act to the fixer", [finding("medium", "act", { judgeFix: "add the guard" })], 1, "findings_present"],
  ["scoped round cap+1 sends a medium act to the fixer", [finding("medium", "act", { judgeFix: "add the guard" })], 2, "findings_present"],
  ["scoped round cap+1 sends a non-security high act to the fixer", [finding("high", "act", { judgeFix: "add the guard" })], 2, "findings_present"],
  ["scoped round cap+1 blocks a security high act", [finding("high", "act", { judgeFix: "add the guard", angle: "threat-model" })], 2, "blocked"],
  ["scoped round cap+2 sends a medium act to the fixer", [finding("medium", "act", { judgeFix: "add the guard" })], 3, "findings_present"],
  ["scoped round cap+2 blocks a high act from a security angle", [finding("high", "act", { judgeFix: "add the guard", angle: "renderer-security" })], 3, "blocked"],
  ["a clean scoped round is the exit: it posts clean", [finding("low", "reject")], 2, "clean"],
]) {
  test(`pre_approval_gate cap: ${name}`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await postPreApprovalRound(tempDir, findings, priorCount);
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), expected);
      if (expected === "blocked") assert.match(out.body, /round_cap_reached/);
    }, { prefix: "dev-loops-pre-cap-" });
  });
}

// GATE-EXEC-SOFT-CAP: an inline round runs no judge, so its unjudged finding below a blocking severity never blocks.
const unjudged = (severity, extra = {}) => ({ severity, angle: "correctness", summary: `unjudged ${severity}`, ...extra });
async function inlineRound(tempDir, item, priorCount, executionMode = "inline_single_agent") {
  await seedPrior(repoRoot, [...priorHeads, "4".repeat(40)].slice(0, priorCount));
  return post(["--findings-ledger", await writeLedger(tempDir, { findings: [item], overallVerdict: "clean", executionMode: executionMode ?? undefined })]);
}

for (const [name, item, priorCount] of [
  ["medium at the cap round", unjudged("medium"), 3],
  ["low at the cap round", unjudged("low"), 3],
  ["nit at the cap round", unjudged("nit"), 3],
  ["question at the cap round", unjudged("question"), 3],
  ["low past the cap round", unjudged("low"), 4],
  ["security-angle medium at the cap round", unjudged("medium", { angle: "threat-model" }), 3],
  ["low below the cap (control)", unjudged("low"), 2],
]) {
  test(`an inline round with an unjudged ${name} posts clean`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await inlineRound(tempDir, item, priorCount);
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), "clean");
      assert.doesNotMatch(out.body, /severity_disagreement/);
    }, { prefix: "dev-loops-round-cap-inline-" });
  });
}

for (const [name, item, executionMode] of [
  ["an unjudged high of an inline round", unjudged("high"), "inline_single_agent"],
  ["a fail-open finding of an inline round", unjudged("medium", { failOpen: true }), "inline_single_agent"],
  // null leaves the field out of the ledger.
  ["an unjudged low of a ledger without executionMode", unjudged("low"), null],
]) {
  test(`at the cap round ${name} still posts blocked`, async () => {
    await withTempDir(async (tempDir) => {
      const out = await inlineRound(tempDir, item, 3, executionMode);
      assert.equal(out.error, undefined);
      assert.equal(verdictOf(out), "blocked");
      assert.match(out.body, /severity_disagreement/);
    }, { prefix: "dev-loops-round-cap-inline-block-" });
  });
}

test("a fan-out ledger with an unjudged finding is still refused at the cap round", async () => {
  await withTempDir(async (tempDir) => {
    const out = await inlineRound(tempDir, unjudged("low"), 3, "fanout_fanin");
    assert.match(out.error ?? "", /with no judgeDisposition/);
    assert.equal(out.body, undefined);
  }, { prefix: "dev-loops-round-cap-fanout-unjudged-" });
});

test("pre_approval_gate cap: an inline unjudged low posts clean, and a --findings-json finding without a disposition still blocks beside it", async () => {
  await withTempDir(async (tempDir) => {
    const inline = { executionMode: "inline_single_agent" };
    const alone = await postPreApprovalRound(tempDir, [unjudged("low")], 1, inline);
    assert.equal(alone.error, undefined);
    assert.equal(verdictOf(alone), "clean");
    const json = path.join(tempDir, "extra.json");
    await writeFile(json, JSON.stringify([{ severity: "low", angle: "correctness", summary: "from json" }]), "utf8");
    const beside = await postPreApprovalRound(tempDir, [unjudged("low")], 1, { ...inline, extraArgs: ["--findings-json", json] });
    assert.equal(beside.error, undefined);
    assert.equal(verdictOf(beside), "blocked");
    assert.match(beside.body, /from json \(severity_disagreement\)/);
    assert.doesNotMatch(beside.body, /unjudged low \(severity_disagreement\)/);
  }, { prefix: "dev-loops-pre-cap-inline-" });
});
