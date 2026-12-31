#!/usr/bin/env node
import { buildParseError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { markPrReady } from "./_draft-transition.mts";
import { fetchDraftGateEvidence } from "./_round-ledger.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { findBlockingTitleMarkers } from "@dev-loops/core/loop/pr-title-markers";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { evaluateAdrTripwire } from "../loop/_adr-tripwire.mts";
import { verifyPolicyChangeApproval, policyChangeApprovalRefusal } from "./_policy-change-approval.mts";
import { evaluateCommentDiscipline as realEvaluateCommentDiscipline } from "../loop/check-comment-discipline.mts";
import { extractSliceRef } from "@dev-loops/core/github/issue-references";
import { validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/pr-body-spec";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { hasSpikePrMarker, spikePrRefusal } from "./_spike-pr-marker.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL } from "./_comment-trust-config.mts";
import { buildDecisionHandoff } from "./_signed-decision-handoff.mts";

// The ready flip is the fail-closed point for these two checks (ADR 4129); `pr create` only warns.
export const COMMENT_DISCIPLINE_RECOVERY = "run `dev-loops-run --repo-root <checkout> scripts/loop/emit-worker-work-order.mjs --role developer --harness <claude|pi|codex> --repo <owner/name> --pr <n> --instruction-file <path>` with a correction that names the flagged lines, dispatch its pointer, then rerun the ready flip";
export const PR_BODY_SPEC_RECOVERY = "run `dev-loops-run --repo-root <checkout> cli/index.mjs pr edit --repo <owner/name> --pr <n> --body-file <file>` so the body carries the sections named in the error (skeleton: skills/dev-loop/templates/pr-body.md), then rerun the ready flip";

const USAGE = `Usage: ready-for-review.mjs --repo <owner/name> --pr <number>
Wrapper around gh pr ready that enforces gate-evidence validation and the
fail-closed PR size budget (gates.size): a block outcome (an evidence failure:
config errors, an ambiguous diff, a missing full diff or a t1/t3 pattern that
drops to zero) prevents the draft exit. An escalate outcome (every size
crossing, including a diff whose size is unavailable) does not block; it is
recorded on the result and needs a fresh head-pinned operator approval at merge.
There is no size waiver flag.

For a tracker-backed PR (one or more closing issue references), also enforces
the PR-description contract on the PR's own body (Acceptance criteria +
Definition of done checklists, an explicit Non-goals section, and a
Closes #N/Fixes #N reference; issue #1863) — no waiver surface for this
check.

Also enforces the fail-closed ADR tripwire (issue #1867): a PR touching a
decision-shaped surface (the trigger list is in
skills/docs/decision-record-contract.md) must add/update a
docs/decisions/NNNN-*.md record or carry \`adr-tripwire:allow <reason>\` in
its PR body. The waiver is
body-derived, so no flag surface exists or is needed.

Also enforces the fail-closed comment-discipline guard
(LOCAL-COMMENT-DISCIPLINE, issue #2054): a newly added runtime-source comment
citing issue-number chronology or over the design-essay threshold blocks unless
it carries the inline \`comment-discipline:allow\` marker; diff-scoped and
added-lines-only, so it never flags pre-existing comments.

Also refuses a PR whose body carries the \`dev-loops:spike-pr no-merge\` marker
line (ADR 0293); no waiver surface exists.

${JQ_OUTPUT_USAGE}`;
const parseError = (message: string) => buildParseError(USAGE)(message);
const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

/** A parsed call: the parser refused a missing repo or number. */
type ReadyRequest = OutputOptions & { repo: string; pr: number };
interface Seams {
  repoRoot?: string;
  runChild?: typeof runChild;
  evaluatePrSizeBudget?: typeof realEvaluatePrSizeBudget;
  evaluateAdrTripwire?: typeof evaluateAdrTripwire;
  verifyPolicyChangeApproval?: typeof verifyPolicyChangeApproval;
  evaluateCommentDiscipline?: typeof realEvaluateCommentDiscipline;
  coordinationSnapshotRoot?: string;
}
interface Gh {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  runChild: typeof runChild;
}
type Check = { bucket?: unknown; state?: unknown };
type Breakdown = { question?: number; nit?: number; other?: number; unreadable?: unknown[] };
const PR_VIEW_QUERY = `query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { id, isDraft, headRefOid, baseRefOid, baseRefName, state, mergeStateStatus, title, body, closingIssuesReferences(first:10){ nodes{ number } } } } }`;

export function parseReadyForReviewCliArgs(argv: readonly string[]): ReadyRequest {
  const { repo, pr, help, ...rest } =
    parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  // `as`: a help run has no repo and number, and the runner reads only `help` from it.
  const opts = { repo: undefined, pr: undefined, ...rest, help: false } as unknown as ReadyRequest;
  if (help) return { ...opts, help };
  opts.repo = repo?.trim() as string;
  if (pr !== undefined) opts.pr = parsePrNumber(pr, parseError);
  if (!opts.repo || opts.pr === undefined) throw parseError("ready-for-review requires --repo and --pr");
  parseRepoSlug(opts.repo);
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
export function describeUnresolvedGateThreadReasons(breakdown: Breakdown | null | undefined, fallbackCount: number) {
  const question = breakdown?.question ?? 0;
  const nit = breakdown?.nit ?? 0;
  const other = breakdown?.other ?? 0;
  const unreadable = breakdown?.unreadable ?? [];
  const reasons = [];
  if (unreadable.length > 0) {
    reasons.push(
      `${unreadable.length} thread(s) with a finding marker that cannot be read (review comment ${unreadable.join(", ")}): correct that marker line in the comment on GitHub, then the close that the same-head clean gate verdict post runs through the dev-loop gate route can close the thread`,
    );
  }
  if (question > 0) {
    reasons.push(
      `${question} question thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route reject-closes a question the judge rejected, answered or not (citing the judge's rejection rationale); a question the judge deferred (ADR 0345) is closed by that same close, as is a question the judge disposed act with an evidence-only remedy, or with a pr_body remedy once the PR-body edit is applied; a question act thread that the next clean gate verdict post after a new PR commit does not raise again is closed by the fixed-act close, and any other judge-disposed act question stays open until a judge rerun at the current head changes its disposition; a question whose judge disposition is ambiguous or unrecorded needs an operator decision`,
    );
  }
  if (nit > 0) {
    // A nit is never closed from severity or round alone: close-gate-findings
    // closes it on a judge reject, a judge defer, an evidence-only judge act,
    // or the fixed-act close (a judge act nit whose fix was pushed and which
    // the next clean gate verdict post after a new PR commit does not raise again; gate-review-sub-loop-contract.md,
    // NON_DEFECT_SEVERITIES in gate-fanin.mts). An unjudged nit needs a judge rerun.
    reasons.push(
      `${nit} open nit thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has rejected or deferred it (or disposed it act with an evidence-only remedy); a fixed act nit closes through the fixed-act close at the next clean gate verdict post after a new PR commit; an unjudged nit needs a judge rerun, except a pr_body act thread, which that close closes after the PR-body edit once the PR body differs, checkbox state ignored`,
    );
  }
  if (other > 0) {
    // A judge-rejected or judge-deferred medium or low, and an evidence-only
    // judge act, is closed by the close of the same-head clean gate verdict post (ADR 0144). An
    // act thread closes through the fixed-act close at the next clean gate verdict post after a
    // new PR commit once its fix is pushed; an unjudged thread needs a judge rerun. Only a
    // judge-rejected high is cleared by neither remedy and stays on the
    // operator path.
    reasons.push(
      `${other} open defect thread(s) (high/medium/low): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes it once the judge has deferred or rejected a medium or low (ADR 0144), disposed it act with an evidence-only remedy, or disposed it act with a pr_body remedy once the PR-body edit is applied (the fixed-act close of a fixed act thread runs at the next clean gate verdict post after a new PR commit; a gate fix pass resolves no thread); an unjudged thread needs a judge rerun; a judge-rejected high is cleared by neither and needs an operator decision`,
    );
  }
  if (reasons.length === 0) {
    // The caller (fetchDraftGateEvidence) only supplies a zero-everywhere
    // breakdown on a fail-closed (-1) read, which is refused earlier with its
    // own distinct message — this is a defensive fallback for a breakdown
    // that somehow undercounts the reported total, never expected in normal
    // operation.
    reasons.push(`${fallbackCount} unresolved gate-authored review thread(s): the close that the same-head clean gate verdict post runs through the dev-loop gate route closes the defer, reject, evidence-only and pr_body threads; the fixed-act close runs at the next clean gate verdict post after a new PR commit`);
  }
  return reasons.join("; ");
}

async function fetchPrState({ repo, pr }: { repo: string; pr: number }, { env, ghCommand, runChild: runChildImpl }: Gh) {
  const [owner, name] = repo.split("/");
  const r = await runGhJson(["api", "graphql", "-f", `query=${PR_VIEW_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], { env, ghCommand, runChild: runChildImpl });
  const d = r?.data?.repository?.pullRequest;
  if (!d) throw new Error(`Could not fetch PR #${pr}`);
  const closingIssues = (d.closingIssuesReferences?.nodes ?? [])
    .map((n: { number?: number } | null) => n?.number)
    .filter((n: unknown): n is number => Number.isInteger(n) && (n as number) > 0);
  return { id: d.id, isDraft: d.isDraft === true, headRefOid: typeof d.headRefOid === "string" ? d.headRefOid.trim() : null, baseRefOid: d.baseRefOid, baseRefName: typeof d.baseRefName === "string" ? d.baseRefName.trim() : null, state: typeof d.state === "string" ? d.state.trim() : null, mergeStateStatus: typeof d.mergeStateStatus === "string" ? d.mergeStateStatus.trim() : null, title: typeof d.title === "string" ? d.title : null, body: typeof d.body === "string" ? d.body : "", closingIssues };
}

export function normalizeCheckBucket(check: Check = {}) {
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

export async function fetchCiStatus({ repo, pr }: { repo: string; pr: number }, { env, ghCommand, runChild: runChildImpl }: Gh) {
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

// `skipCiPrecondition` is a runtime-only seam (no CLI flag on this script):
// restore-ready.mjs calls readyForReview() directly with it set, so the CI
// precondition can never be skipped through this script's own CLI surface.
export async function readyForReview(options: { repo: string; pr: number }, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild: runChildImpl = runChild, evaluatePrSizeBudget = realEvaluatePrSizeBudget, evaluateAdrTripwire: evaluateAdrTripwireFn = evaluateAdrTripwire, verifyPolicyChangeApproval: verifyPolicyChangeApprovalFn = verifyPolicyChangeApproval, evaluateCommentDiscipline: evaluateCommentDisciplineFn = realEvaluateCommentDiscipline, skipCiPrecondition = false, coordinationSnapshotRoot }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string; skipCiPrecondition?: boolean } = {}) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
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
  // path. Only an evidence failure (`block`) refuses; `escalate` proceeds and
  // needs a fresh head-pinned merge approval (MERGE-ASK-APPROVAL).
  if (!prState.baseRefName) throw new Error(`Could not resolve PR #${options.pr} base branch`);
  const sizeBudget = await evaluatePrSizeBudget({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
  });
  if (sizeBudget.outcome === "block") {
    throw new Error(`PR #${options.pr} blocked by size budget: ${sizeBudget.reasons.join("; ")}`);
  }
  // Fail-closed ADR tripwire (issue #1867): a PR touching a decision-shaped
  // surface (trigger list: skills/docs/decision-record-contract.md) must
  // add/update a docs/decisions/NNNN-*.md record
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
    const blocked = new Error(`PR #${options.pr} blocked by the ADR tripwire: ${adrTripwire.reasons.join("; ")}`);
    const recovery = `Per ADR-OVER-WAIVER (skills/docs/decision-record-contract.md), add a docs/decisions/NNNN-*.md record to the PR, or get an operator adr-tripwire:allow line for a deliberate no-ADR case; then run ${skipCiPrecondition === true ? "node <dev-loops-package-root>/scripts/github/restore-ready.mjs" : "node <dev-loops-package-root>/cli/index.mjs pr ready-for-review"} --repo ${options.repo} --pr ${options.pr}`;
    throw Object.assign(blocked, { recovery });
  }
  // A PR that changes the .devloops standingAuthorizations block also needs a
  // fresh head-pinned human approval, even with its decision record present.
  const policyApproval: { satisfied: boolean; approvedBy?: string; reason?: string | null; codexRecovery?: string } = await verifyPolicyChangeApprovalFn(
    { repo: options.repo, pr: options.pr, headSha, adrTripwire },
    { env, ghCommand, runChild: runChildImpl },
  );
  if (!policyApproval.satisfied) {
    const error = new Error(policyChangeApprovalRefusal({ pr: options.pr, headSha, approval: policyApproval }));
    if (policyApproval.codexRecovery) {
      Object.assign(error, { approvalHandoff: buildDecisionHandoff({
        repo: options.repo, pr: options.pr, operation: "ready", headSha, baseSha: prState.baseRefOid,
        owner: policyApproval.approvedBy, title: prState.title, sizeClass: sizeBudget.outcome, recovery: policyApproval.codexRecovery,
      }) });
    }
    throw error;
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
    throw Object.assign(new Error(`PR #${options.pr} blocked by comment discipline: ${commentDiscipline.reasons.join("; ")}`), { recovery: COMMENT_DISCIPLINE_RECOVERY });
  }
  // Fail-closed PR-description contract for a TRACKER-BACKED PR (issue #1863):
  // mirrors pre-pr-ready-gate.mjs's guard on the raw `gh pr ready` path — no
  // waiver surface for this check (a stripped-down PR
  // description is never an acceptable trade-off). `null` (not run) for an
  // issue-less PR — that path stays validate-pr-body-spec's existing
  // --no-issue job, unchanged.
  const sliceRef = extractSliceRef(prState.body);
  const specIssues = prState.closingIssues.length > 0 ? prState.closingIssues : (sliceRef?.keyword === "Refs" ? [sliceRef.issue] : []);
  const prBodySpec = specIssues.length > 0
    ? validateTrackerBackedPrBodySpec({ body: prState.body, closingIssues: specIssues })
    : null;
  if (prBodySpec && !prBodySpec.ok) {
    throw Object.assign(new Error(`PR #${options.pr} ${prState.closingIssues.length > 0 ? "closes" : "links"} ${specIssues.map((n: number) => `#${n}`).join(", ")} but its own body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e: { code: string }) => e.code).join(", ")}); the PR body must independently carry Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #N/Fixes #N reference (or a Refs #N [slice: <id>] line).`), { recovery: PR_BODY_SPEC_RECOVERY });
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
  await markPrReady({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild: runChildImpl, repoRoot, coordinationSnapshotRoot });
  return { ok: true, action: "marked_ready", repo: options.repo, pr: options.pr, headSha, draftGateSatisfied: gateHeadClean && gate.unresolvedGateThreadCount === 0, unresolvedGateThreadCount: gate.unresolvedGateThreadCount, sizeBudget, adrTripwire, prBodySpec };
}

const SHELL: CommandShell<ReadyRequest, Awaited<ReturnType<typeof readyForReview>>, Seams> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: parseReadyForReviewCliArgs,
  operate: (options, context) => readyForReview(options, context),
  formatError: (error) => {
    const { approvalHandoff, message } = (error ?? {}) as { approvalHandoff?: unknown; message?: string };
    return approvalHandoff
      ? JSON.stringify({
        ok: false, error: message, approvalHandoff,
        recovery: "Follow the instructions in approvalHandoff.text, then retry the ready preflight.",
      })
      : TRUST_REFUSAL.formatError(error);
  },
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
