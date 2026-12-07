#!/usr/bin/env node
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mjs";
import { parsePrNumber, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { deletePrGateCoordinationSnapshot } from "../loop/detect-pr-gate-coordination-state.mjs";
import { fetchDraftGateEvidence } from "./_gate-finding-surface.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { findBlockingTitleMarkers } from "@dev-loops/core/loop/pr-title-markers";
import { syncBoardStatus as realSyncBoardStatus, loadStateColumnMap, LOGICAL_COLUMN } from "@dev-loops/core/loop/queue-board-sync";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "../loop/check-size-budget.mjs";
import { evaluateAdrTripwire } from "../loop/check-adr-tripwire.mjs";
import { verifyPolicyChangeApproval, policyChangeApprovalRefusal } from "./_policy-change-approval.mjs";
import { evaluateCommentDiscipline as realEvaluateCommentDiscipline } from "../loop/check-comment-discipline.mjs";
import { extractSliceRef, validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/issue-refinement-artifact";
import { sanitizeInline } from "./post-gate-findings.mjs";
import { findOperatorOwnedLineRefusal } from "@dev-loops/core/github/operator-owned-lines";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { hasSpikePrMarker, spikePrRefusal } from "./_spike-pr-marker.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";

const USAGE = `Usage: ready-for-review.mjs --repo <owner/name> --pr <number> [--waive-size-budget --reason <text> [--approved-by <human>]]
Wrapper around gh pr ready that enforces gate-evidence validation and the
fail-closed PR size budget (gates.size): a block outcome prevents the draft
exit unless waived. Waiver-eligible block triggers — whole-PR logic LOC over
default.waiverLoc (or t3.waiverLoc when every logic LOC is in t3), or a T1 slice over t1.sliceHardLoc — accept
--waive-size-budget; whole-PR logic LOC over absoluteHardLoc, non-empty config
errors[], an ambiguous diff, or a substantially-unclassified diff are
unwaivable block triggers, never bypassed by --waive-size-budget. An escalate
outcome does not block but is recorded on the result for a later phase to act on.

--waive-size-budget requires --reason <text> naming the justification; a
T1-slice waiver additionally requires --approved-by <human> naming a human
approver (an unwaivable block — absoluteHardLoc, config errors, ambiguous, or
substantially-unclassified — is never waivable, no matter these flags).
The waiver comment record also refuses an operator-owned line (OPERATOR-OWNED-LINE)
through the registry; --reason is sanitized inline, so it cannot form one.

For a tracker-backed PR (one or more closing issue references), also enforces
the PR-description contract on the PR's own body (Acceptance criteria +
Definition of done checklists, an explicit Non-goals section, and a
Closes #N/Fixes #N reference; issue #1863) — no waiver surface for this
check.

Also enforces the fail-closed ADR tripwire (issue #1867): a PR touching a
decision-shaped surface (skills/docs/*-contract.md, the shared gate config,
or a rule-modality reversal) must add/update a docs/decisions/NNNN-*.md
record or carry \`adr-tripwire:allow <reason>\` in its PR body. The waiver is
body-derived, so no flag surface exists or is needed.

Also enforces the fail-closed comment-discipline guard
(LOCAL-COMMENT-DISCIPLINE, issue #2054): a newly added runtime-source comment
citing issue-number chronology or over the design-essay threshold blocks unless
it carries the inline \`comment-discipline:allow\` marker; diff-scoped and
added-lines-only, so it never flags pre-existing comments.

Also refuses a PR whose body carries the \`dev-loops:spike-pr no-merge\` marker
line (ADR 0293); no waiver surface exists.

${JQ_OUTPUT_USAGE}`;
const parseError = buildParseError(USAGE);
const PR_VIEW_QUERY = `query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { id, isDraft, headRefOid, baseRefName, state, mergeStateStatus, title, body, closingIssuesReferences(first:10){ nodes{ number } } } } }`;

export function parseReadyForReviewCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "waive-size-budget": { type: "boolean" },
      reason: { type: "string" },
      "approved-by": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const opts = { help: false, repo: undefined, pr: undefined, waiveSizeBudget: false, reason: null, approvedBy: null };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { opts.help = true; return opts; }
    if (token.name === "repo") { opts.repo = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "pr") { opts.pr = parsePrNumber(requireTokenValue(token, parseError), parseError); continue; }
    if (token.name === "waive-size-budget") { opts.waiveSizeBudget = true; continue; }
    if (token.name === "reason") { opts.reason = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "approved-by") { const v = requireTokenValue(token, parseError).trim(); opts.approvedBy = v === "" ? null : v; continue; }
    if (matchJqOutputToken(token, opts, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!opts.repo || opts.pr === undefined) throw parseError("ready-for-review requires --repo and --pr");
  parseRepoSlug(opts.repo);
  if (opts.waiveSizeBudget && !opts.reason) throw parseError("--waive-size-budget requires --reason <text>");
  return opts;
}

// ADR 0088: names only remedies that can actually clear each reported blocking
// reason — the count alone ("run the disposition pass + fixer triage") was
// wrong for a judge-rejected question: neither the disposition pass
// (selectDispositionTargets never selects a question) nor fixer triage (a
// judge-rejected finding never enters the fixer's act list, by design — see
// close-gate-findings.mjs's reject-close pass) can clear that count. A
// `question` bucket splits from every other gate-authored severity because
// the two need genuinely different remedies. Exported for direct assertion
// (the refusal text is asserted per blocking reason).
export function describeUnresolvedGateThreadReasons(breakdown, fallbackCount) {
  const question = breakdown?.question ?? 0;
  const nit = breakdown?.nit ?? 0;
  const other = breakdown?.other ?? 0;
  const reasons = [];
  if (question > 0) {
    reasons.push(
      `${question} question thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route reject-closes a question the judge rejected, answered or not (citing the judge's rejection rationale); a question the judge deferred (ADR 0345) is closed by that same close, as is a question the judge disposed act with an evidence-only remedy, or with a pr_body remedy once the PR-body edit is applied; a question act thread that the next clean gate verdict post does not raise again is closed by the fixed-act close, and any other judge-disposed act question stays open until a judge rerun at the current head changes its disposition; a question whose judge disposition is ambiguous or unrecorded needs an operator decision`,
    );
  }
  if (nit > 0) {
    // A nit is never closed from severity or round alone: close-gate-findings
    // closes it on a judge reject, a judge defer, an evidence-only judge act,
    // or the fixed-act close (a judge act nit whose fix was pushed and which
    // the next clean gate verdict post does not raise again; gate-review-sub-loop-contract.md,
    // NON_DEFECT_SEVERITIES in gate-fanin.mjs). An unjudged nit needs a judge rerun.
    reasons.push(
      `${nit} open nit thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has rejected or deferred it (or disposed it act with an evidence-only remedy); a fixed act nit closes through the fixed-act close at the next clean gate verdict post; an unjudged nit needs a judge rerun, except a pr_body act thread, which that close closes after the PR-body edit once the live body digest differs`,
    );
  }
  if (other > 0) {
    // A judge-rejected or judge-deferred medium or low, and an evidence-only
    // judge act, is closed by the close of the same-head clean gate verdict post (ADR 0144). An
    // act thread closes through the fixed-act close at that post once
    // its fix is pushed; an unjudged thread needs a judge rerun. Only a
    // judge-rejected high is cleared by neither remedy and stays on the
    // operator path.
    reasons.push(
      `${other} open defect thread(s) (high/medium/low): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has deferred or rejected a medium or low (ADR 0144), disposed it act with an evidence-only remedy, or disposed it act with a pr_body remedy once the PR-body edit is applied (the fixed-act close of a fixed act thread runs at the next clean gate verdict post at a newer head; a gate fix pass resolves no thread); an unjudged thread needs a judge rerun, except a pr_body act thread, which that close closes after the PR-body edit once the live body digest differs; a judge-rejected high is cleared by neither and needs an operator decision`,
    );
  }
  if (reasons.length === 0) {
    // The caller (fetchDraftGateEvidence) only supplies a zero-everywhere
    // breakdown on a fail-closed (-1) read, which is refused earlier with its
    // own distinct message — this is a defensive fallback for a breakdown
    // that somehow undercounts the reported total, never expected in normal
    // operation.
    reasons.push(`${fallbackCount} unresolved gate-authored review thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes the defer, reject, evidence-only and pr_body threads; the fixed-act close runs at the next clean gate verdict post at a newer head`);
  }
  return reasons.join("; ");
}

async function fetchPrState({ repo, pr }, { env, ghCommand, runChild: runChildImpl }) {
  const [owner, name] = repo.split("/");
  const r = await runGhJson(["api", "graphql", "-f", `query=${PR_VIEW_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], { env, ghCommand, runChild: runChildImpl });
  const d = r?.data?.repository?.pullRequest;
  if (!d) throw new Error(`Could not fetch PR #${pr}`);
  const closingIssues = (d.closingIssuesReferences?.nodes ?? [])
    .map((n) => n?.number)
    .filter((n) => Number.isInteger(n) && n > 0);
  return { id: d.id, isDraft: d.isDraft === true, headRefOid: typeof d.headRefOid === "string" ? d.headRefOid.trim() : null, baseRefName: typeof d.baseRefName === "string" ? d.baseRefName.trim() : null, state: typeof d.state === "string" ? d.state.trim() : null, mergeStateStatus: typeof d.mergeStateStatus === "string" ? d.mergeStateStatus.trim() : null, title: typeof d.title === "string" ? d.title : null, body: typeof d.body === "string" ? d.body : "", closingIssues };
}

export function normalizeCheckBucket(check = {}) {
  const bucket = typeof check.bucket === "string" ? check.bucket.trim().toLowerCase() : "";
  if (bucket) return bucket;
  const state = typeof check.state === "string" ? check.state.trim().toLowerCase() : "";
  if (["success", "passed", "pass"].includes(state)) return "pass";
  if (["skipped", "skipping"].includes(state)) return "skipping";
  if (["pending", "queued", "in_progress", "waiting", "requested", "expected", "action_required"].includes(state)) return "pending";
  if (["failure", "failed", "fail", "error", "timed_out", "startup_failure"].includes(state)) return "fail";
  if (["cancel", "cancelled", "canceled"].includes(state)) return "cancel";
  return state || "unknown";
}

export async function fetchCiStatus({ repo, pr }, { env, ghCommand, runChild: runChildImpl }) {
  const result = await runChildImpl(ghCommand, ["pr", "checks", String(pr), "--repo", repo, "--json", "bucket,state,name,workflow"], env);
  if (result.code !== 0 && result.code !== 1 && result.code !== 8) throw new Error(`gh pr checks failed`);
  const stdout = result.stdout.trim();
  if (!stdout) return { status: "none" };
  const payload = parseJsonText(stdout);
  if (!Array.isArray(payload)) return { status: "none" };
  const checks = payload.map(c => ({ bucket: normalizeCheckBucket(c) }));
  const blocking = checks.filter(c => !["pass","skipping"].includes(c.bucket));
  return { status: blocking.length === 0 ? "success" : "blocked", blockingSummary: blocking.length > 0 ? `Blocking: ${blocking.map(c=>c.bucket).join(", ")}` : null };
}

// Minimal, standalone record of a granted size-budget waiver on the PR — NOT
// the checkpoint-verdict surface (upsert-checkpoint-verdict.mjs): that
// contract has no tier/outcome/waiver fields yet (phase 3 formalizes them).
// Posting here only when the waiver actually mattered (t1Valid/defaultValid)
// keeps a `--waive-size-budget` pass-through on an under-budget PR silent.
function renderSizeBudgetWaiverCommentBody({ headSha, sizeBudget, reason, approvedBy }) {
  const tier = sizeBudget.waiver.t1Valid ? "t1" : "default";
  const lines = [
    "## Size-budget waiver granted",
    "",
    `- **head SHA:** ${headSha}`,
    `- **tier:** ${tier}`,
    `- **justification:** ${sanitizeInline(reason)}`,
    `- **approved by:** ${approvedBy == null ? "n/a (default-tier waiver)" : sanitizeInline(approvedBy)}`,
    `- **whole-PR logic LOC:** ${sizeBudget.wholeLogicLoc}`,
    "",
    "_Minimal standalone record — phase 3 folds tier/outcome/waiver into the checkpoint-verdict contract._",
  ];
  return lines.join("\n");
}

async function postSizeBudgetWaiverComment({ repo, pr, headSha, sizeBudget, reason, approvedBy }, { env, ghCommand, runChild: runChildImpl }) {
  const body = renderSizeBudgetWaiverCommentBody({ headSha, sizeBudget, reason, approvedBy });
  const refusal = findOperatorOwnedLineRefusal(body);
  if (refusal) throw new Error(refusal);
  const result = await runChildImpl(ghCommand, ["pr", "comment", String(pr), "--repo", repo, "--body", body], env);
  if (result.code !== 0) throw new Error(`Failed to post size-budget waiver record: ${result.stderr.trim() || `exit code ${result.code}`}`);
}

// `skipCiPrecondition` is a runtime-only seam (no CLI flag on this script):
// restore-ready.mjs calls readyForReview() directly with it set, so the CI
// precondition can never be skipped through this script's own CLI surface.
export async function readyForReview(options, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild: runChildImpl = runChild, syncBoardStatus = realSyncBoardStatus, evaluatePrSizeBudget = realEvaluatePrSizeBudget, evaluateAdrTripwire: evaluateAdrTripwireFn = evaluateAdrTripwire, verifyPolicyChangeApproval: verifyPolicyChangeApprovalFn = verifyPolicyChangeApproval, evaluateCommentDiscipline: evaluateCommentDisciplineFn = realEvaluateCommentDiscipline, skipCiPrecondition = false, coordinationSnapshotRoot } = {}) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot });
  const draftGateConfig = resolveGateConfig(config, "draft");
  const requireCi = draftGateConfig?.requireCi !== false && skipCiPrecondition !== true;
  const prState = await fetchPrState({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild: runChildImpl });
  const headSha = prState.headRefOid;
  if (!headSha) throw new Error(`Could not resolve head SHA`);
  if (!prState.isDraft) throw new Error(`PR #${options.pr} is not in draft state`);
  if (hasSpikePrMarker(prState.body)) throw new Error(spikePrRefusal(options.pr));
  const titleMarkers = findBlockingTitleMarkers(prState.title);
  if (titleMarkers.length > 0) throw new Error(`PR #${options.pr} cannot be marked ready: title contains merge-blocking marker(s): ${titleMarkers.join(", ")}. Remove them from the title first.`);
  const assertCiGreen = async () => { const ci = await fetchCiStatus({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild: runChildImpl }); if (ci.status === "blocked") throw new Error(`PR #${options.pr} has blocking CI checks`); if (ci.status !== "success") throw new Error(`PR #${options.pr} CI is not green`); };
  if (requireCi) await assertCiGreen();
  const gate = await fetchDraftGateEvidence({ repo: options.repo, pr: options.pr, headSha }, { env, ghCommand, runChild: runChildImpl, repoRoot });
  // A carried verdict (ADR 0186) was never CI-checked at the current head: restore-ready's CI skip does not hold for it.
  if (skipCiPrecondition === true && gate.draftGateMarker?.carriedFrom) await assertCiGreen();
  // skipCiPrecondition (restore-ready's seam) requires the STRICT marker
  // verdict (currentHeadClean), never the legacy plain-text fallback
  // (legacyHeadMatch, folded into effectiveHeadClean): currentHeadClean is an
  // exact full current-head-SHA match against a contract-complete `draft_gate`
  // marker verdict, while legacyHeadMatch is a prefix match on an abbreviated
  // SHA and is not contract-complete. Ordinary ready-for-review
  // (skipCiPrecondition=false) keeps accepting either.
  const gateHeadClean = skipCiPrecondition === true ? gate.currentHeadClean : gate.effectiveHeadClean;
  if (!gate.cleanEvidenceExists && !gateHeadClean) throw new Error(`No visible clean draft_gate evidence on ${headSha.slice(0,7)}`);
  if (!gateHeadClean) { const mv = gate.draftGateMarker?.visible; const mh = gate.draftGateMarker?.headSha; throw new Error(mv && mh ? `PR #${options.pr} draft_gate marker does not match current head ${headSha.slice(0,7)}. Re-run draft gate.` : `PR #${options.pr} draft_gate marker is missing or incomplete on current head ${headSha.slice(0,7)}. Re-run draft gate.`); }
  // #1585: a clean verdict is not enough — every gate-authored review thread
  // (high, medium, low, question, AND nit) must be resolved before the
  // PR leaves draft. The disposition pass (close-gate-findings) + fixer triage
  // own that; this assertion is the ready-for-review backstop that refuses to
  // mark ready while any gate-authored thread still dangles (the #1584 bug).
  if (gate.unresolvedGateThreadCount === -1) throw new Error(`PR #${options.pr} could not read review-thread state from GitHub; re-run when API connectivity is restored`);
  if (gate.unresolvedGateThreadCount !== 0) throw new Error(`PR #${options.pr} has ${gate.unresolvedGateThreadCount} unresolved gate-authored review thread(s): ${describeUnresolvedGateThreadReasons(gate.unresolvedGateThreadBreakdown, gate.unresolvedGateThreadCount)}`);
  // Fail-closed PR size budget (gates.size): the sole enforcement point plus
  // pre-pr-ready-gate.mjs's mirror of the same check on the raw `gh pr ready`
  // path. A waiver is only ever accepted here (never on the raw path) — see
  // --waive-size-budget above.
  if (!prState.baseRefName) throw new Error(`Could not resolve PR #${options.pr} base branch`);
  const sizeBudget = await evaluatePrSizeBudget({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
    waived: options.waiveSizeBudget === true,
    approvedBy: options.approvedBy ?? null,
  });
  if (sizeBudget.outcome === "block") {
    throw new Error(`PR #${options.pr} blocked by size budget: ${sizeBudget.reasons.join("; ")}`);
  }
  // Fail-closed ADR tripwire (issue #1867): a PR touching a decision-shaped
  // surface (skills/docs/*-contract.md, the shared gate config, or a
  // rule-modality reversal) must add/update a docs/decisions/NNNN-*.md record
  // or carry a valid `adr-tripwire:allow <reason>` waiver in its PR body. The
  // waiver is body-derived, so it is honored identically here and on
  // pre-pr-ready-gate.mjs's raw `gh pr ready` path — no flag surface.
  const adrTripwire = await evaluateAdrTripwireFn({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    prBody: prState.body,
    repoRoot,
  });
  if (adrTripwire.outcome === "block") {
    throw new Error(`PR #${options.pr} blocked by the ADR tripwire: ${adrTripwire.reasons.join("; ")}`);
  }
  // A PR that changes the .devloops standingAuthorizations block also needs a
  // fresh head-pinned human approval, even with its decision record present.
  const policyApproval = await verifyPolicyChangeApprovalFn(
    { repo: options.repo, pr: options.pr, headSha, adrTripwire },
    { env, ghCommand, runChild: runChildImpl },
  );
  if (!policyApproval.satisfied) {
    throw new Error(policyChangeApprovalRefusal({ pr: options.pr, headSha, approval: policyApproval }));
  }
  // Fail-closed comment-discipline guard (LOCAL-COMMENT-DISCIPLINE, #2054):
  // added-lines-only; blocks a newly added runtime comment that narrates
  // issue chronology or exceeds the design-essay threshold, unless the
  // comment carries the inline `comment-discipline:allow` escape marker.
  const commentDiscipline = await evaluateCommentDisciplineFn({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
  });
  if (commentDiscipline.outcome === "block") {
    throw new Error(`PR #${options.pr} blocked by comment discipline: ${commentDiscipline.reasons.join("; ")}`);
  }
  // Fail-closed PR-description contract for a TRACKER-BACKED PR (issue #1863):
  // mirrors pre-pr-ready-gate.mjs's guard on the raw `gh pr ready` path — no
  // waiver surface for this check (unlike size budget, a stripped-down PR
  // description is never an acceptable trade-off). `null` (not run) for an
  // issue-less PR — that path stays validate-pr-body-spec's existing
  // --no-issue job, unchanged.
  const sliceRef = extractSliceRef(prState.body);
  const specIssues = prState.closingIssues.length > 0 ? prState.closingIssues : (sliceRef?.keyword === "Refs" ? [sliceRef.issue] : []);
  const prBodySpec = specIssues.length > 0
    ? validateTrackerBackedPrBodySpec({ body: prState.body, closingIssues: specIssues })
    : null;
  if (prBodySpec && !prBodySpec.ok) {
    throw new Error(`PR #${options.pr} ${prState.closingIssues.length > 0 ? "closes" : "links"} ${specIssues.map((n) => `#${n}`).join(", ")} but its own body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e) => e.code).join(", ")}); the PR body must independently carry Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #N/Fixes #N reference (or a Refs #N [slice: <id>] line).`);
  }
  // restore-ready's seam (skipCiPrecondition) skipped CI, so the marker
  // verdict read above is the ONLY evidence the head is still clean; re-read
  // the head immediately before `gh pr ready` and refuse on a mismatch (a
  // push landed on the PR mid-run) rather than restoring ready on stale
  // evidence.
  if (skipCiPrecondition === true) {
    const recheck = await fetchPrState({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild: runChildImpl });
    if (recheck.headRefOid !== headSha) {
      throw new Error(`PR #${options.pr} head changed from ${headSha.slice(0,7)} to ${recheck.headRefOid ? recheck.headRefOid.slice(0,7) : "unknown"} since draft_gate evidence was read; refusing to restore ready. Re-run restore-ready.`);
    }
  }
  if (sizeBudget.waiver.t1Valid || sizeBudget.waiver.defaultValid) {
    await postSizeBudgetWaiverComment(
      { repo: options.repo, pr: options.pr, headSha, sizeBudget, reason: options.reason, approvedBy: options.approvedBy },
      { env, ghCommand, runChild: runChildImpl },
    );
  }
  const readyResult = await runChildImpl(ghCommand, ["pr", "ready", String(options.pr), "--repo", options.repo], env);
  if (readyResult.code !== 0) throw new Error(`gh pr ready failed: ${readyResult.stderr?.trim() || `exit code ${readyResult.code}`}`);
  await deletePrGateCoordinationSnapshot({ repo: options.repo, pr: options.pr }, { repoRoot, runChild: runChildImpl, coordinationSnapshotRoot });
  // #1069: couple the In-Progress board move to the ready transition. Best-effort
  // and NON-FATAL — a board failure must NEVER block or fail marking ready.
  let boardSync;
  try {
    const inProgressColumn = loadStateColumnMap(repoRoot).columnNames[LOGICAL_COLUMN.IN_PROGRESS];
    const targets = prState.closingIssues.length > 0 ? prState.closingIssues : [options.pr];
    boardSync = [];
    for (const target of targets) {
      boardSync.push(await syncBoardStatus(options.repo, repoRoot, target, inProgressColumn, env, {}));
    }
  } catch (err) {
    boardSync = [{ ok: true, skipped: true, reason: err?.message ?? "board sync failed" }];
  }
  return { ok: true, action: "marked_ready", repo: options.repo, pr: options.pr, headSha, draftGateSatisfied: gateHeadClean && gate.unresolvedGateThreadCount === 0, unresolvedGateThreadCount: gate.unresolvedGateThreadCount, sizeBudget, adrTripwire, prBodySpec, boardSync };
}

export async function main(argv = process.argv.slice(2), runtime = {}) {
  const options = parseReadyForReviewCliArgs(argv);
  if (options.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  const result = await readyForReview(options, runtime);
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseReadyForReviewCliArgs(process.argv.slice(2)).help);
  main().then(c => { process.exitCode = c; }).catch(e => { process.stderr.write(`${formatCliError(e)}\n`); process.exitCode = 1; });
}
