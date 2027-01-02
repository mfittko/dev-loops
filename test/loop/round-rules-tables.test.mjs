// Two tables of the round rules. Every cell of round-rules-tables.json is the real output of the named function.
// `closureByReader`: kind of closed act item by reader, also for readers that ignore closures.
// `mergeCheckRefusals`: refusals of `buildPreMergeGateCheck`, plus `config_load_failed` of the merge check's config read.
// A kind a reader has no input for leaves its answer at the open one. No input for a coordinator decline: fixer admission, fixer work order,
// body-only retirement and rerun selection, round-cap operator clear, cap brakes, judge work order. No closure input at all: the "ignores closures" rows.
// No row runs the fan-out emitter: its row calls `isBodyOnlyRerun` with the closures the emitter passes.
// No row covers the refusal texts of `approve merge` comments that fail signature or freshness checks; `detect-checkpoint-evidence.test.mjs` owns them.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { summarizeGateReviewCommentMarkers } from "@dev-loops/core/github/gate-verdict-comment";
import { listOpenActItems } from "@dev-loops/core/loop/gate-fanin";
import { composeRoundVerdict } from "@dev-loops/core/loop/gate-verdict";

import { buildCarryForwardPlanPath, buildGateArtifactPath, buildGateContextPath, buildLogPath, prBodyReadSuffix } from "../../scripts/github/_gate-artifact-paths.mts";
import { prBodySha256 } from "../../scripts/github/_gate-context-reader.mts";
import { operatorClearsCapStop, resolveCapRound, resolveScopedFinalRound } from "../../scripts/github/_gate-round-cap.mts";
import { isBodyOnlyRerun, listPriorActItems, readClosedPriorRoundLogs } from "../../scripts/github/_gate-rounds.mts";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { bodyOnlySupersededDigest } from "../../scripts/github/_stale-round-retirement.mts";
import { buildFanoutEnforcement, buildPreMergeGateCheck } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { closeGateFindings } from "../../scripts/github/close-gate-findings.mts";
import { parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, resolveDeferredGateThreads, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { openItemsBeforeBaseMerge, unionMustRerunAngles } from "../../scripts/github/write-gate-context.mts";
import { resolveBodyOnlyRetire, resolveCapBrakes, resolveDraftOpenActList, resolveLowOnlyDraftExit } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { admitFixerItems } from "../../scripts/loop/_fixer-admission.mts";
import { emitFixerWorkOrder } from "../../scripts/loop/emit-fixer-work-order.mts";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mts";
import { closedFingerprints, rejectedFingerprints } from "../../scripts/loop/_operator-focus.mts";
import { writeFixerDelivery } from "../_fixer-delivery.mjs";
import { DEFAULT_TEST_PR_BODY, addLocalOrigin, initGitFixture, mergeBaseBranch, runGitFixture, runIdFreeEnv, trustCommentFixtures, useGhBridge } from "../_helpers.mjs";
import { deliverJudge, seedJudgeSources, writeVerdictAfterPull } from "./_judge-delivery-fixture.mjs";

const EXPECTED_URL = new URL("./round-rules-tables.json", import.meta.url);
const expected = async (name) => JSON.parse(await readFile(EXPECTED_URL, "utf8"))[name];

const REPO = "owner/repo";
const PR = 17;
const LOGGED_AT = "2026-09-23T00:00:00.000Z";
const REPLIED_AT = "2026-09-24T00:00:00.000Z";
const HEAD = "abc1234".padEnd(40, "0");
const FIXED = "f1".repeat(20);
// The approval check reads the test directory, never the key directory of the account.
const NO_KEY_ENV = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(os.tmpdir(), "dev-loops-round-rules-no-key") };

const ACT = { severity: "medium", angle: "correctness", summary: "retry loop never backs off", judgeDisposition: "act" };
const LOW = { severity: "low", angle: "correctness", summary: "rename x", file: "src/x.mjs", line: 3, judgeDisposition: "act" };
const BODY = { severity: "medium", angle: "pr-description", summary: "body lacks a section", judgeDisposition: "act", remedyKind: "pr_body" };

const KINDS = { open: {}, deferred: { decision: "defer" }, rejected: { decision: "reject: not real" }, declined: { declined: true } };
const focusOf = ({ decision }) => ({ items: decision ? [{ fingerprint: fingerprintFinding(ACT), decision }] : [] });

const ledger = (gate, headSha, findings, over = {}) => JSON.stringify({ repo: REPO, pr: PR, gate, headSha, verdict: "findings_present", overallVerdict: "findings_present", loggedAt: LOGGED_AT, findings, ...over });
const writeLog = async (root, gate, headSha, findings, over) => {
  const file = buildLogPath({ repo: REPO, pr: PR, gate, headSha, tmpRoot: path.join(root, "tmp") });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, ledger(gate, headSha, findings, over));
};
const writeFocus = async (dir, kind) => {
  if (!kind.decision) return undefined;
  const file = path.join(dir, "focus.json");
  await writeFile(file, JSON.stringify(focusOf(kind)));
  return file;
};

async function withRepo(fn) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "dev-loops-round-rules-")));
  try {
    initGitFixture(dir, { branch: "main" });
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const context = ({ declined }, headSha = HEAD) => ({
  repo: REPO, pr: PR, currentHeadSha: headSha, prData: {},
  resolvedGateThreads: declined ? [{ fps: [fingerprintFinding(ACT)], repliedAt: [Date.parse(REPLIED_AT)] }] : [],
});

const detectorList = (gate) => (kind) => withRepo(async (dir) => {
  await writeLog(dir, gate, HEAD, [ACT]);
  const list = await resolveDraftOpenActList(context(kind), { repoRoot: dir, cap: 4, gate, deferred: closedFingerprints(focusOf(kind)) });
  return list === null ? "null" : `open ${list.openActCount}${list.deferredAll ? ", deferredAll" : ""}${list.operatorClosed ? ", operatorClosed" : ""}`;
});

const lowOnlyExit = (kind) => withRepo(async (dir) => {
  const findings = [LOW, ACT];
  await writeLog(dir, "draft_gate", HEAD, findings);
  await writeFixerDelivery(dir, { repo: REPO, pr: PR, reviewed: HEAD, fixed: FIXED, actList: findings });
  const runChild = useGhBridge(async (_cmd, args) => (args.join(" ").includes("/compare/") ? { code: 0, stdout: '{"status":"ahead"}\n', stderr: "" } : { code: 1, stdout: "", stderr: `unexpected: ${args.join(" ")}` }));
  const exit = await resolveLowOnlyDraftExit(
    { ...context(kind, FIXED), prData: { isDraft: true }, gateEvidence: { draftGate: { verdict: "findings_present", headSha: HEAD } } },
    { repoRoot: dir, deferred: closedFingerprints(focusOf(kind)), runtime: { runChild, ghCommand: "gh", env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }) } },
  );
  return typeof exit === "string" || exit === null ? String(exit) : "exit";
});

const bot = { login: "gate-bot", __typename: "User" };
const ROWS_BODY = ["## Acceptance criteria", "", "- [ ] alpha row", "", "## Definition of done", "", "- [ ] gamma row", "", "## Non-goals", "", "- none", ""].join("\n");

const json = (value) => ({ code: 0, stdout: `${typeof value === "string" ? value : JSON.stringify(value)}\n`, stderr: "" });

/** One gate-authored thread of `finding`; a decline resolves it with a reply. */
const gateThread = ({ declined }, finding = ACT) => ({
  id: "PRRT_1", isResolved: Boolean(declined), isOutdated: false, path: "src/db.mjs", line: 1,
  comments: { nodes: [
    { id: "C1", databaseId: 1, body: `${buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: "correctness", round: 1 })}\n**${finding.severity}** (\`correctness\`): ${finding.summary}`, authorAssociation: "OWNER", author: bot },
    ...(declined ? [{ id: "C2", databaseId: 2, body: "<!-- dev-loops:declined -->\nNot changed: does not reproduce.", createdAt: REPLIED_AT, authorAssociation: "OWNER", author: bot }] : []),
  ] },
});
const threadPage = (nodes) => json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });

/** A clean pre_approval_gate post over a ledger whose one act item names the row `alpha row`; `openThread` adds its gate thread, unresolved unless declined. */
const posterCleanPost = (kind, { openThread = false } = {}) => withRepo(async (dir) => {
  await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 0\n");
  // A real commit as head and base: the size budget reads a git diff.
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  const act = { ...ACT, judgeCriterion: "alpha row" };
  const ledgerPath = path.join(dir, "ledger.json");
  await writeFile(ledgerPath, ledger("pre_approval_gate", head, [act], { verifiedItems: ["alpha row", "gamma row"], provenance: { distinctReviewers: 1, perAngle: [{ angle: "acceptance-criteria", reviewer: "reviewer-ac" }] } }));
  await writeLog(dir, "pre_approval_gate", head, [act]);
  const threads = openThread || kind.declined ? [gateThread(kind, act)] : [];
  const operatorFocusFile = await writeFocus(dir, kind);
  let body = ROWS_BODY;
  const draftComment = renderGateReviewCommentBody({ gate: "draft_gate", headSha: head, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review", executionMode: "fanout_fanin" });
  const reviews = [1, 2, 3, 4, 5].map((i) => ({ author: { login: "copilot-pull-request-reviewer[bot]" }, state: "COMMENTED", submittedAt: `2026-06-01T20:0${i}:00Z`, commit: { oid: `${i}`.repeat(40) } }));
  const runChild = useGhBridge(async (cmd, args = []) => {
    const a = args.join(" ");
    if (cmd === "git") return json("");
    if (args[0] === "pr" && args[1] === "edit") {
      body = args.includes("--body") ? args[args.indexOf("--body") + 1] : await readFile(args[args.indexOf("--body-file") + 1], "utf8");
      return json("");
    }
    if (args.includes("baseRefOid,labels")) return json({ baseRefOid: head, labels: [] });
    if (args[0] === "issue" && args[1] === "view") return json({ body: args[2] === String(PR) ? body : "## Acceptance criteria\n\n- [x] done\n" });
    if (a.includes("issues/17/comments")) return json(trustCommentFixtures([{ id: 91, body: draftComment, html_url: "https://github.com/owner/repo/pull/17#issuecomment-91", updated_at: "2026-06-01T19:55:00Z" }]));
    if (a.includes("pulls/17/reviews") && a.includes("-X POST")) return json({ id: 101, html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-101" });
    if (a.includes("requested_reviewers")) return json({ users: [], teams: [] });
    if (a.includes("/actions/runs?head_sha=")) return json([{ workflow_runs: [] }]);
    if (a.includes("api") && a.includes("user")) return json({ login: "gate-bot" });
    if (a.includes("/replies")) return json({ id: 9, html_url: "https://github.com/owner/repo/pull/17#discussion_r9" });
    if (a.includes("resolveReviewThread")) return json({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } });
    if (a.includes("graphql")) return threadPage(threads);
    if (a.includes("pulls/17/reviews") || a.includes("pulls/17/files")) return json([]);
    if (a.includes("--json")) return json({ number: PR, state: "OPEN", isDraft: false, headRefOid: head, body, closingIssuesReferences: [{ number: 900 }], reviews, statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
    return json({});
  });
  try {
    await upsertCheckpointVerdict({
      repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: head, verdict: "clean", findingsSummary: "closed act items", nextAction: "await final human approval",
      findingsLedger: ledgerPath, executionMode: "inline_single_agent", inlineReason: "table", operatorFocusFile,
    }, { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "", ...NO_KEY_ENV }), ghCommand: "gh", repoRoot: dir, runChild });
    return `posted, ${body.includes("- [x] alpha row") ? "row ticked" : "row held"}`;
  } catch (error) {
    return /contradicts/.test(error.message) ? "refused, contradicts open act item" : /GATE-EXEC-[A-Z-]+ refuses/.exec(error.message)?.[0] ?? error.message;
  }
});

const CONFIG = { gates: { requireFanoutEvidence: false, draft: { required: true }, preApproval: { required: true } } };
const cleanEvidence = () => ({
  repo: REPO, pr: PR, currentHeadSha: HEAD,
  draftGate: { visible: true, verdict: "clean" },
  preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: HEAD, sizeOutcome: "pass", sizeTouchesT1: false },
});

const mergeCheck = (kind) => withRepo(async (dir) => {
  await writeLog(dir, "pre_approval_gate", HEAD, [ACT], { executionMode: "fanout_fanin" });
  const enforcement = await buildFanoutEnforcement({
    repo: REPO, pr: String(PR), currentHeadSha: HEAD, draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha: HEAD, executionMode: "fanout_fanin" },
    config: CONFIG, cwd: dir, rejectedActFps: rejectedFingerprints(focusOf(kind)),
  });
  const { failures } = buildPreMergeGateCheck(cleanEvidence(), 0, null, enforcement, { env: NO_KEY_ENV });
  return failures.length === 0 ? "accepted" : `refused, ${enforcement.actList.open.items.length} open`;
});

const carriedBeforeBaseMerge = (kind, findings) => withRepo(async (dir) => {
  runGitFixture(dir, ["switch", "-q", "-c", "feature"]);
  runGitFixture(dir, ["commit", "-q", "--allow-empty", "-m", "work"]);
  const from = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  mergeBaseBranch(dir);
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  runGitFixture(dir, ["update-ref", "refs/remotes/origin/main", "base"]);
  await writeLog(dir, "draft_gate", from, findings);
  const operatorFocusFile = await writeFocus(dir, kind);
  return openItemsBeforeBaseMerge({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head, operatorFocusFile }, { repoRoot: dir, prBase: "main", coordination: context(kind, head) });
});
const baseMergeCarry = async (kind) => {
  const carried = await carriedBeforeBaseMerge(kind, [ACT]);
  return carried === null ? "null" : `open ${carried.items.length}`;
};
// A second open item beside the closed one, and the Copilot body finding, which is never carried.
const baseMergeCarriedItems = async (kind) => (await carriedBeforeBaseMerge(kind, [ACT, LOW, { ...ACT, angle: "copilot-body", summary: "copilot body" }])).items.map((item) => item.summary).join("; ");

// The retirement takes operator decisions only; a coordinator decline has no parameter there.
const bodyOnlyRetire = (kind) => bodyOnlySupersededDigest({ prBodySha256: "a".repeat(64), findings: [BODY, ACT] }, "b".repeat(64), closedFingerprints(focusOf(kind))) === null ? "keeps the refusal" : "retires";

const FPS = (findings) => findings.map((f) => ({ ...f, fingerprint: fingerprintFinding(f) }));
const LOW_ACT = { ...ACT, severity: "low" }; // same fingerprint as ACT, so the same closures apply

const threadGh = (threads, comments = []) => useGhBridge(async (cmd, args = []) => {
  const a = args.join(" ");
  if (cmd === "git") return json("");
  if (a.includes("resolveReviewThread")) return json({ data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } });
  if (a.includes("reviewThreads")) return threadPage(threads);
  if (a.includes("/replies")) return json({ id: 9, html_url: "https://github.com/owner/repo/pull/17#discussion_r9" });
  if (a.includes("/compare/")) return json({ status: "ahead" });
  if (a.includes("issues/17/comments")) return json(trustCommentFixtures(comments));
  if (a.includes("pulls/17/reviews")) return json([]);
  if (a === "api user" || a.startsWith("api user ")) return json({ login: "gate-bot" });
  if (a.startsWith("pr view")) return json({ body: "", closingIssuesReferences: [] });
  return json([]);
});
const ghRuntime = (runChild) => ({ env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "", ...NO_KEY_ENV }), ghCommand: "gh", runChild });

const closePass = async (dir, kind, { field, log, comments, finding }) => {
  const ledgerPath = path.join(dir, "close-ledger.json");
  await writeFile(ledgerPath, log);
  const result = await closeGateFindings({ ledgerPath, operatorFocusFile: await writeFocus(dir, kind), allowedRefs: [] }, { ...ghRuntime(threadGh([gateThread(kind, finding)], comments)), repoRoot: dir });
  return `closed ${result[field] ?? 0}${result.dispositionFailures ? `, failures ${result.dispositionFailures.length}` : ""}`;
};
const evidenceOnlyClose = (kind) => withRepo((dir) => closePass(dir, kind, {
  field: "evidenceOnlyClosed", log: ledger("draft_gate", HEAD, [{ ...ACT, remedyKind: "evidence_only", judgeRationale: "r" }]),
}));
const fixedActClose = (kind) => withRepo(async (dir) => {
  const reviewed = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  runGitFixture(dir, ["commit", "-q", "--allow-empty", "-m", "fix"]);
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  await writeLog(dir, "draft_gate", reviewed, [{ ...ACT, judgeRationale: "r" }]);
  return closePass(dir, kind, { field: "fixedActClosed", log: ledger("draft_gate", head, [], { provenance: { perAngle: [{ angle: "correctness", reviewer: "r" }] } }) });
});
// The inline form of the pass: the round recorded the thread `not_addressed`.
const inlineFixedActClose = (kind) => withRepo(async (dir) => {
  await writeLog(dir, "draft_gate", HEAD, [{ ...ACT, judgeRationale: "r" }]);
  return closePass(dir, kind, { field: "fixedActClosed", log: ledger("draft_gate", FIXED, [], { executionMode: "inline_single_agent", verdict: "clean", priorItems: [{ id: "PRRT_1", status: "not_addressed" }] }) });
});
const convergedActClose =(kind) => withRepo(async (dir) => {
  await writeFixerDelivery(dir, { repo: REPO, pr: PR, reviewed: HEAD, fixed: FIXED, actList: [LOW_ACT], declined: kind.declined ? [fingerprintFinding(LOW_ACT)] : [] });
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: HEAD, verdict: "clean", findingsSummary: "none", nextAction: "mark ready for review", executionMode: "inline_single_agent", inlineReason: "table", converged: { fixerCommit: FIXED, deltaDigest: `sha256:${"a".repeat(64)}` } });
  return closePass(dir, kind, { field: "convergedActClosed", finding: LOW_ACT, log: ledger("draft_gate", HEAD, [LOW_ACT]), comments: [{ id: 91, body, html_url: "https://github.com/owner/repo/pull/17#issuecomment-91", updated_at: REPLIED_AT }] });
});
const deferredThreads = (kind) => withRepo(async (dir) => {
  const result = await resolveDeferredGateThreads({ ok: true, headSha: HEAD, reviewVerdict: "clean" }, { repo: REPO, pr: PR, gate: "draft_gate", operatorFocusFile: await writeFocus(dir, kind) }, ghRuntime(threadGh([gateThread(kind)])));
  return `resolved ${result.deferredThreadsResolved ?? 0}`;
});

const admission = async (kind) => {
  const parsed = FPS([ACT]);
  const { source } = await admitFixerItems({ repo: REPO, pr: PR, gate: "draft_gate", actListFile: "act.json", source: { read: {}, parsed }, guardFile: "act.json", guardParsed: parsed, capRoundHead: HEAD, operatorFocusRaw: kind.decision ? focusOf(kind) : null }, {});
  return `admitted ${source.parsed.length}`;
};
// One PR-body item (the closed one) and one code item: the work order lists the open PR-body items for the coordinator.
const fixerWorkOrder = (kind) => withRepo(async (dir) => {
  await writeFile(path.join(dir, ".gitignore"), "tmp/\n");
  runGitFixture(dir, ["add", "-A"]);
  runGitFixture(dir, ["commit", "-q", "-m", "ignore tmp"]);
  addLocalOrigin(dir);
  const wt = path.join(dir, "tmp", "worktrees", "wt");
  runGitFixture(dir, ["worktree", "add", "-q", "-b", "issue-1", wt]);
  const head = runGitFixture(wt, ["rev-parse", "HEAD"]).trim();
  const actListFile = path.join(dir, "tmp", "act.json");
  await writeFile(actListFile, JSON.stringify(FPS([{ ...ACT, remedyKind: "pr_body" }, { severity: "high", angle: "correctness", summary: "null deref", file: "src/a.mjs", line: 3, judgeDisposition: "act", siteQuery: "git grep -n deref -- src" }])));
  const posted = { id: 1, surface: "review", state: "COMMENTED", submitted_at: REPLIED_AT, updated_at: REPLIED_AT, user: { login: "operator", type: "User" }, author_association: "OWNER", body: `Gate review: draft_gate\nReviewed head SHA: ${head}\nVerdict: clean\nFindings summary: none\nNext action: mark ready for review` };
  const unit = await emitFixerWorkOrder({
    repo: REPO, pr: PR, headSha: head, phase: "full", actListFile, gate: "draft_gate", cwd: wt, operatorFocusFile: await writeFocus(dir, kind), executionIdentity: "f1-0000abcd",
    fetchPr: async () => ({ headRefName: "issue-1", headRefOid: head }), fetchVerdictMarkers: async ({ headSha }) => summarizeGateReviewCommentMarkers([posted], { headSha }),
  });
  return `${unit.workOrder.prBodyFingerprints?.length ?? 0} PR-body item(s)`;
});
const judgeOrder = (kind) => withRepo(async (dir) => {
  const sources = await seedJudgeSources(dir, { repo: REPO, pr: PR, headSha: HEAD });
  const { workOrder } = await emitJudgeWorkOrder({ ...sources, operatorFocusFile: await writeFocus(dir, kind) });
  return `deferred ${workOrder.operatorDeferred?.length ?? 0}, rejected ${workOrder.operatorRejected?.length ?? 0}`;
});

/** A draft_gate converged post over the review at the reviewed head `head`. */
const convergedPost = async (dir, kind, { head, currentHead, findings, fixedHead, liveBody }) => {
  await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n  draft:\n    maxReviewRounds: 0\n");
  const ledgerPath = path.join(dir, "ledger.json");
  await writeFile(ledgerPath, ledger("draft_gate", head, findings, { verdict: "clean", overallVerdict: "clean" }));
  await writeLog(dir, "draft_gate", head, findings);
  const convergedPath = path.join(dir, "converged.json");
  await writeFile(convergedPath, JSON.stringify(fixedHead ? { fixerCommit: fixedHead } : { fixerCommit: currentHead, actList: [BODY], bodyOnly: true }));
  const review = { id: 55, state: "COMMENTED", submitted_at: LOGGED_AT, html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-55", user: { login: "gate-bot" }, commit_id: head, body: ["### Gate review: `draft_gate`", "", `**Reviewed head SHA:** \`${head}\``, "**Verdict:** findings_present", "**Findings summary:** x", "**Next action:** stay draft and fix"].join("\n") };
  const prView = { number: PR, state: "OPEN", isDraft: true, headRefOid: currentHead, baseRefName: "main", body: liveBody, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] };
  const threads = threadGh(kind.declined ? [gateThread(kind)] : []);
  const runChild = useGhBridge(async (cmd, args = [], env, stdin) => {
    const a = args.join(" ");
    if (a.includes("pulls/17/reviews/55") && a.includes("PUT")) return json({ id: 55, html_url: review.html_url });
    if (a.includes("pulls/17/reviews")) return json([review]);
    if (a.includes("requested_reviewers")) return json({ users: [], teams: [] });
    if (a.includes("/actions/runs?head_sha=")) return json([{ workflow_runs: [] }]);
    if (a.includes("baseRefOid,labels")) return json({ baseRefOid: "main", labels: [] });
    if (a.startsWith("pr view") && a.includes("--json")) return json(prView);
    return threads(cmd, args, env, stdin);
  });
  const argv = ["--repo", REPO, "--pr", String(PR), "--gate", "draft_gate", "--head-sha", head, "--findings-summary", "table", "--findings-ledger", ledgerPath,
    "--next-action", "mark ready for review", "--inline-reason", "table", "--findings-severity-counts", JSON.stringify({ high: 0, medium: 0, low: 1, question: 0, nit: 0 }), "--converged-json", convergedPath];
  const focus = await writeFocus(dir, kind);
  if (focus) argv.push("--operator-focus-file", focus);
  try {
    await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(argv), { ...ghRuntime(runChild), repoRoot: dir, checkBaseFreshness: async () => ({ ok: true, status: "base_current" }), countPrOwnCommits: async () => 0 });
    return "posted";
  } catch (error) {
    return `refused: ${error.message.split(/[:(]/)[0].trim()}`;
  }
};
const bodyOnlyPost = (kind) => withRepo(async (dir) => {
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  const id = { repo: REPO, pr: PR, gate: "draft_gate", headSha: head };
  const contextPath = path.join(dir, buildGateContextPath(id));
  await mkdir(path.dirname(contextPath), { recursive: true });
  await writeFile(contextPath, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(DEFAULT_TEST_PR_BODY) }] }));
  await writeFile(path.join(dir, buildGateArtifactPath({ ...id, suffix: prBodyReadSuffix(prBodySha256(DEFAULT_TEST_PR_BODY)) })), DEFAULT_TEST_PR_BODY);
  return convergedPost(dir, kind, { head, currentHead: head, findings: [BODY, ACT], liveBody: `${DEFAULT_TEST_PR_BODY}\nA real edit.` });
});
const lowOnlyPost = (kind) => withRepo(async (dir) => {
  await writeFixerDelivery(dir, { repo: REPO, pr: PR, reviewed: HEAD, fixed: FIXED, actList: [LOW, ACT] });
  return convergedPost(dir, kind, { head: HEAD, currentHead: FIXED, fixedHead: FIXED, findings: [LOW, ACT], liveBody: DEFAULT_TEST_PR_BODY });
});

const bodyRerunRound = (dir) => writeLog(dir, "draft_gate", HEAD, [BODY, ACT], { prBodySha256: prBodySha256("old body") });
const detectorRerun = (kind) => withRepo(async (dir) => {
  await bodyRerunRound(dir);
  const retire = await resolveBodyOnlyRetire({ repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { body: "new body", isDraft: true } }, { repoRoot: dir, operatorClosed: closedFingerprints(focusOf(kind)) });
  return retire === true ? "rerun" : String(retire);
});
const emitterRerun = (kind) => withRepo(async (dir) => {
  await bodyRerunRound(dir);
  return (await isBodyOnlyRerun({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }, { repoRoot: dir, bodySha256: prBodySha256("new body"), operatorClosed: closedFingerprints(focusOf(kind)) })) ? "rerun" : "no rerun";
});
const scopedRoundRerun = (kind) => withRepo(async (dir) => {
  // An earlier round puts the posted round past a cap of 1.
  await writeLog(dir, "draft_gate", "1".repeat(40), [ACT], { loggedAt: "2026-09-22T00:00:00.000Z" });
  await bodyRerunRound(dir);
  try {
    const round = await resolveScopedFinalRound({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD, prBody: "new body", operatorFocusFile: await writeFocus(dir, kind) }, { repoRoot: dir, config: { gates: { draft: { maxReviewRounds: 1 } } } });
    return round === null ? "full round" : "scoped round";
  } catch (error) {
    return `refused: ${error.message.split(/[:(.]/)[0].trim()}`;
  }
});
const capClear = (kind) => withRepo(async (dir) => {
  await writeLog(dir, "draft_gate", HEAD, [ACT]);
  const logs = await readClosedPriorRoundLogs({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }, { repoRoot: dir, includeLiveCurrentHead: true });
  return (await operatorClearsCapStop({ operatorFocusFile: await writeFocus(dir, kind) }, { repoRoot: dir, logs })) ? "cleared" : "not cleared";
});
const capBrakes = (kind) => withRepo(async (dir) => {
  await writeLog(dir, "draft_gate", HEAD, [ACT]);
  const facts = await resolveCapBrakes({ repo: REPO, pr: PR, currentHeadSha: HEAD, prData: { isDraft: true } }, { repoRoot: dir, config: {}, operatorFocusFile: await writeFocus(dir, kind), refreshBase: async () => ({ ok: true }) });
  return facts === null ? "null" : `items ${facts.items.length}${facts.operatorCleared ? ", operatorCleared" : ""}`;
});

// These readers take no closure input, except `nextAction`: the poster composes the verdict there, so a closed item reaches the next action.
const carriedAngles = () => withRepo(async (dir) => {
  await writeLog(dir, "draft_gate", "1".repeat(40), [ACT]);
  const plan = path.join(dir, buildCarryForwardPlanPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }));
  await mkdir(path.dirname(plan), { recursive: true });
  await writeFile(plan, JSON.stringify({ ok: true, repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD, mustRerun: [{ angle: "correctness" }] }));
  const { added, skipped } = await unionMustRerunAngles(["scope"], { repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }, { repoRoot: dir, config: { gates: { draft: { angles: [{ name: "correctness", enabled: false, prompt: "p" }] } } } });
  return `added ${added.length}, skipped ${skipped.length}`;
});
const logVerdict = () => withRepo(async (dir) => {
  await writeFile(path.join(dir, "ledger-in.json"), JSON.stringify({ overallVerdict: "clean", findings: [{ severity: "medium", angle: "correctness", summary: ACT.summary, disposition: "unjudged", clusterId: 0 }] }));
  const sources = await seedJudgeSources(dir, { repo: REPO, pr: PR, headSha: HEAD, findingsFile: "ledger-in.json" });
  useGhBridge(async (_cmd, args) => (args[0] === "pr" ? json({ body: "", closingIssuesReferences: [] }) : json(trustCommentFixtures([[]]))));
  const { plan } = await deliverJudge(dir, sources);
  const [judgeVerdict] = plan.workOrder.outputRefs;
  await writeVerdictAfterPull(judgeVerdict, JSON.stringify({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] }, dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "why" }] }));
  const { log } = await writeGateFindingsLog({ repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: HEAD, verdict: "clean", judgeVerdict, findingsFile: path.join(dir, "ledger-in.json"), tmpRoot: path.join(dir, "log") }, { repoRoot: dir });
  return log.verdict;
});
const nextAction = (kind) => withRepo(async (dir) => {
  await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: false\n");
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  const ledgerPath = path.join(dir, "ledger.json");
  await writeFile(ledgerPath, ledger("draft_gate", head, [ACT]));
  await writeLog(dir, "draft_gate", head, [ACT]); // the decline lookup reads it
  let posted = "";
  const threads = threadGh(kind.declined ? [gateThread(kind)] : []);
  const runChild = useGhBridge(async (cmd, args = [], env, stdin) => {
    const a = args.join(" ");
    if (a.includes("-X POST") && a.includes("pulls/17/reviews")) {
      posted = String(stdin);
      return json({ id: 101, html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-101" });
    }
    if (a.includes("requested_reviewers")) return json({ users: [], teams: [] });
    if (a.includes("/actions/runs?head_sha=")) return json([{ workflow_runs: [] }]);
    if (a.includes("pulls/17/files")) return json([]);
    if (a.includes("baseRefOid,labels")) return json({ baseRefOid: head, labels: [] });
    if (a.startsWith("issue view")) return json({ number: 900, body: "## AC / DoD matrix\n\n| Criterion | Evidence |\n|---|---|\n| it works | tests pass |\n\n## Non-goals\n\n- n/a\n" });
    if (a.startsWith("pr view")) return json({ number: PR, state: "OPEN", isDraft: true, headRefOid: head, baseRefName: "main", body: "Closes #900", closingIssuesReferences: [{ number: 900 }], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] });
    return threads(cmd, args, env, stdin);
  });
  await upsertCheckpointVerdict({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head, findingsSummary: "one act item", findingsLedger: ledgerPath, executionMode: "inline_single_agent", inlineReason: "table", operatorFocusFile: await writeFocus(dir, kind) }, { ...ghRuntime(runChild), repoRoot: dir });
  return /Next action:(?:\*\*)? ([a-z ]+)/.exec(posted)?.[1] ?? "not posted";
});
const priorActItems = () => withRepo(async (dir) => {
  await writeLog(dir, "draft_gate", "1".repeat(40), [ACT]);
  return `listed ${(await listPriorActItems({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }, { repoRoot: dir })).length}`;
});
const capRoundResidue = () => withRepo(async (dir) => {
  await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: 1\n");
  await writeLog(dir, "draft_gate", "1".repeat(40), [ACT]);
  await writeLog(dir, "draft_gate", "2".repeat(40), [ACT], { loggedAt: REPLIED_AT });
  const cap = await resolveCapRound({ repo: REPO, pr: PR, headSha: HEAD }, { repoRoot: dir });
  return cap === null ? "null" : `residue ${cap.residue.length}`;
});

const READERS = {
  "detector draft_gate open act list": detectorList("draft_gate"),
  "detector pre_approval_gate open act list": detectorList("pre_approval_gate"),
  "detector low-only draft exit": lowOnlyExit,
  "poster clean post and row tick": posterCleanPost,
  "merge check act list": mergeCheck,
  "context writer open items before a base merge": baseMergeCarry,
  "context writer items carried beside the closed one": baseMergeCarriedItems,
  "body-only round retirement": bodyOnlyRetire,
  "poster clean post over its unresolved gate thread": (kind) => posterCleanPost(kind, { openThread: true }),
  "poster closes deferred gate threads": deferredThreads,
  "poster body-only converged post": bodyOnlyPost,
  "poster low-only converged post": lowOnlyPost,
  "close pass: fixed act": fixedActClose,
  "close pass: fixed act, inline round": inlineFixedActClose,
  "close pass: converged act": convergedActClose,
  "close pass: evidence only": evidenceOnlyClose,
  "fixer admission": admission,
  "fixer work order": fixerWorkOrder,
  "judge work order": judgeOrder,
  "body-only rerun: detector": detectorRerun,
  "body-only rerun: fan-out emitter input": emitterRerun,
  "body-only rerun: scoped final round": scopedRoundRerun,
  "round-cap operator clear": capClear,
  "cap brakes": capBrakes,
  "ignores closures: carried angles": carriedAngles,
  "ignores closures: findings-log verdict": logVerdict,
  "poster next action": nextAction,
  "ignores closures: prior act items": priorActItems,
  "ignores closures: cap round residue": capRoundResidue,
  "ignores closures: review verdict": () => composeRoundVerdict("clean", [ACT]).verdict,
  "ignores closures: open act list": () => `open ${listOpenActItems([ACT]).length}`,
};

test("table: kind of closed act item by reader", async () => {
  const table = {};
  for (const [reader, read] of Object.entries(READERS)) {
    table[reader] = {};
    for (const [kind, closure] of Object.entries(KINDS)) table[reader][kind] = await read(closure);
  }
  assert.deepStrictEqual(table, await expected("closureByReader"));
}, 600_000);

const marker = (over = {}) => ({ ...cleanEvidence().preApprovalGateMarker, ...over });
const check = (over = {}) => ({ ...cleanEvidence(), ...over });
const escalated = (over = {}) => check({ preApprovalGateMarker: marker({ sizeOutcome: "escalate" }), reviews: [], comments: [], ...over });
const PROV = { distinctReviewers: 2, perAngle: [{ angle: "kiss", reviewer: "r1" }, { angle: "dry", reviewer: "r2" }] };
const gate = (over = {}) => ({ name: "draft_gate", executionMode: "fanout_fanin", ledgerExists: true, ledgerPath: "tmp/ledger.json", contextUnitBound: { bounds: [5], tiered: false }, ...over });
const enforce = (gateOver, over = {}) => ({ required: true, gates: [gate(gateOver)], ...over });
const provenance = (gateOver) => enforce(gateOver, { requireProvenance: true });
const actList = (over) => ({ required: false, gates: [], actList: { ledgerPath: "tmp/ledger.json", unreadable: null, open: null, unjudged: null, ...over } });
const unit = (name, ...angles) => ({ name, angles });
const SINGLES = [unit("kiss", "kiss"), unit("dry", "dry"), unit("scope", "scope")];
// One reviewer for two angles of one recorded group: two dispatch units, so only the pairing check can refuse it.
const shared = { distinctReviewers: 2, perAngle: [{ angle: "kiss", reviewer: "r1", group: "g" }, { angle: "dry", reviewer: "r1", group: "g" }, { angle: "scope", reviewer: "r2" }] };

const threeAngles = { distinctReviewers: 2, perAngle: [...PROV.perAngle, { angle: "scope", reviewer: "r1" }] };
const review = (state, login = "human") => ({ login, state, commit_id: HEAD, type: "User", trusted: true });

// Each row: the arguments of buildPreMergeGateCheck.
const REFUSALS = {
  "size budget, T1 touched on a pass outcome": [check({ preApprovalGateMarker: marker({ sizeTouchesT1: true }), reviews: [], comments: [] })],
  "size budget, approval beside CHANGES_REQUESTED": [escalated({ reviews: [review("APPROVED"), review("CHANGES_REQUESTED", "other")] })],
  "size budget, human approval": [escalated({ reviews: [review("APPROVED")] })],
  "skipped ledger check, no ledger and open act items": [check(), 0, null, { ...actList({ open: { path: "/w/tmp/ledger.json", items: [ACT] } }), required: true, gates: [gate({ ledgerExists: false })] }, NO_KEY_ENV, { skipFanoutLedgerCheck: true }],
  "skipped ledger check, inline verdict": [check(), 0, null, enforce({ executionMode: "inline_single_agent" }), NO_KEY_ENV, { skipFanoutLedgerCheck: true }],
  "accepted light inline verdict": [check(), 0, null, enforce({ executionMode: "inline_single_agent", scopeUnderThreshold: true, inlineReason: "small" }, { lightMode: true })],
  "reviewers below a floor above 2": [check(), 0, null, provenance({ provenance: threeAngles })],
  "accepted": [check()],
  "no clean draft_gate comment": [check({ draftGate: { visible: false } })],
  "malformed Converged marker": [check({ draftGate: { visible: true, verdict: "clean", converged: { malformed: true } } })],
  "no clean current-head pre_approval_gate comment": [check({ preApprovalGateMarker: marker({ headSha: "0".repeat(40) }) })],
  "size budget, reviews unreadable": [escalated({ reviewsReadFailed: true })],
  "size budget, no human approval": [escalated()],
  "inline verdict": [check(), 0, null, enforce({ executionMode: "inline_single_agent" })],
  "inline verdict with cause and light-track recovery": [check(), 0, null, enforce({ executionMode: "inline_single_agent", scopeCause: "too large", lightTrack: { granted: false, recovery: "ask for a grant" } })],
  "weakened mandatory angle": [check(), 0, null, enforce({ weakenedMandatory: [{ angle: "kiss", fields: ["prompt"], variants: ["Kiss"] }], ledgerExists: false })],
  "no ledger": [check(), 0, null, enforce({ ledgerExists: false })],
  "edited log": [check(), 0, null, enforce({ logEdited: true }, { editedLogs: ["draft_gate: <seal failure of the edited log>"] })],
  "provenance invalid": [check(), 0, null, provenance({ provenance: null })],
  "reviewers below the floor": [check(), 0, null, provenance({ provenance: { ...PROV, distinctReviewers: 1 } })],
  "one reviewer for two angles": [check(), 0, null, provenance({ provenance: shared, resolvedGroups: SINGLES })],
  "uncorroborated unit bound": [check(), 0, null, provenance({ provenance: { ...shared, unitBound: 8, dispatchUnits: SINGLES }, resolvedGroups: SINGLES })],
  "head fan-out settings below the base unit count": [check(), 0, null, provenance({ provenance: PROV, resolvedGroups: [unit("all", "kiss", "dry")], baseResolvedGroups: SINGLES })],
  "base per-angle mode": [check(), 0, null, provenance({ provenance: shared, resolvedGroups: [unit("a", "kiss", "dry"), unit("b", "scope")], baseResolvedGroups: SINGLES, basePerAngle: true })],
  "mandatory angles without provenance": [check(), 0, null, enforce({ mandatoryAngles: ["kiss"] })],
  "missing mandatory angle": [check(), 0, null, enforce({ mandatoryAngles: ["yagni"], provenance: PROV })],
  "angle outside the pool": [check(), 0, null, enforce({ anglePool: ["kiss"], provenance: PROV })],
  "angle outside the pool, warning mode": [check(), 0, null, enforce({ anglePool: ["kiss"], provenance: PROV }, { rejectForeignAngles: false })],
  "unreadable act list": [check(), 0, null, actList({ unreadable: { path: "/w/tmp/ledger.json" } })],
  "unjudged act list": [check(), 0, null, actList({ unjudged: { path: "/w/tmp/ledger.json", count: 2 } })],
  "open act items": [check(), 0, null, actList({ open: { path: "/w/tmp/ledger.json", items: [ACT] } })],
  "thread state unknown": [check(), -1],
  "unresolved threads": [check(), 2],
  "stale runner": [check(), 0, { ok: false, failures: ["<stale runner failure>"] }],
};

const refusalsOf = (evidence, threads = 0, stale = null, enforcement = null, env = NO_KEY_ENV, options = {}) => {
  const result = buildPreMergeGateCheck(evidence, threads, stale, enforcement, { env, ...options });
  return [...result.failures, ...(result.warnings ?? []).map((w) => `warning: ${w}`)];
};

/** A PR head whose .devloops does not parse: the merge check's config read refuses. */
const headConfigRefusal = () => withRepo(async (dir) => {
  await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  requireFanoutEvidence: true\n");
  runGitFixture(dir, ["add", "-A"]);
  runGitFixture(dir, ["commit", "-q", "-m", "good config"]);
  const base = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  await writeFile(path.join(dir, ".devloops"), "gates: [unterminated");
  runGitFixture(dir, ["commit", "-q", "-am", "broken config"]);
  const head = runGitFixture(dir, ["rev-parse", "HEAD"]).trim();
  runGitFixture(dir, ["checkout", "-q", base]);
  try {
    await buildFanoutEnforcement({ repo: REPO, pr: PR, currentHeadSha: head, draftGateMarker: { visible: false }, preApprovalGateMarker: { visible: true, headSha: head, executionMode: "fanout_fanin" }, config: { gates: { ...CONFIG.gates, requireFanoutEvidence: true } }, cwd: dir });
    return ["accepted"];
  } catch (error) {
    return [`${error.code}: ${error.recovery}`];
  }
});

test("table: refusals of the merge check with their recovery text", async () => {
  const table = Object.fromEntries(Object.entries(REFUSALS).map(([row, args]) => [row, refusalsOf(...args)]));
  // A Codex session with an approval key gets its own recovery text. The key is a throwaway file in a temp directory.
  await withRepo(async (dir) => {
    await writeFile(path.join(dir, ".key"), Buffer.alloc(32, 1), { mode: 0o600 });
    const env = { ...NO_KEY_ENV, DEVLOOPS_APPROVAL_DIR: dir, CODEX_THREAD_ID: "thread-1" };
    table["size budget, no human approval, Codex session"] = refusalsOf(escalated(), 0, null, null, env);
    table["size budget, CHANGES_REQUESTED, Codex session"] = refusalsOf(escalated({ reviews: [review("CHANGES_REQUESTED")] }), 0, null, null, env);
  });
  table["head config does not load"] = await headConfigRefusal();
  assert.deepStrictEqual(table, await expected("mergeCheckRefusals"));
});
