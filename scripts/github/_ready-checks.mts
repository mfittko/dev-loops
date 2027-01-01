// The one ordered list of the readiness checks: ready-for-review and pre-pr-ready-gate both run it.
import { parseJsonText } from "../_core-helpers.mts";
import type { runChild } from "../_cli-primitives.mts";
import { fetchDraftGateEvidence } from "./_round-ledger.mts";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { findBlockingTitleMarkers } from "@dev-loops/core/loop/pr-title-markers";
import { classifyPrChecks } from "@dev-loops/core/loop/copilot-ci-status";
import { evaluateAdrTripwire as realEvaluateAdrTripwire } from "../loop/_adr-tripwire.mts";
import { verifyPolicyChangeApproval as realVerifyPolicyChangeApproval, policyChangeApprovalRefusal } from "./_policy-change-approval.mts";
import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY } from "./_ready-recoveries.mts";
import { extractSliceRef } from "@dev-loops/core/github/issue-references";
import { validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/pr-body-spec";
import { hasSpikePrMarker, spikePrRefusal } from "./_spike-pr-marker.mts";
import { buildDecisionHandoff } from "./_signed-decision-handoff.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";

export const HANDOFF_RECOVERY = "Follow the instructions in approvalHandoff.text, then retry the ready preflight.";

interface Gh {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  runChild: typeof runChild;
}
type CiCheck = { bucket?: unknown; state?: unknown };
type Breakdown = { question?: number; nit?: number; other?: number; unreadable?: unknown[] };
const PR_VIEW_QUERY = `query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { isDraft, headRefOid, baseRefOid, baseRefName, title, body, closingIssuesReferences(first:10){ nodes{ number } } } } }`;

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

export function normalizeCheckBucket(check: CiCheck = {}) {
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
  const { status, blocking } = classifyPrChecks(payload.map(c => ({ name: c?.name, bucket: normalizeCheckBucket(c) })), { noChecks: "none" });
  return { status, blockingSummary: blocking.length > 0 ? `Blocking: ${blocking.map(c=>c.bucket).join(", ")}` : null };
}

/** A verdict of an evaluator that lives in a command module, which each command passes in. */
type Evaluation = { outcome: string; reasons: string[] };
type Range = { base: string; head: string; repoRoot: string };

export interface ReadySeams {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  repoRoot?: string;
  runChild?: typeof runChild;
  evaluatePrSizeBudget?: (input: Range) => Evaluation | Promise<Evaluation>;
  evaluateAdrTripwire?: typeof realEvaluateAdrTripwire;
  verifyPolicyChangeApproval?: typeof realVerifyPolicyChangeApproval;
  evaluateCommentDiscipline?: (input: Range) => Evaluation | Promise<Evaluation>;
  /** restore-ready's seam: no CI precondition, and only the strict marker verdict counts. */
  skipCiPrecondition?: boolean;
}

/** A refused check: the text, and what the command prints next to it. */
export type Refusal = { error: string; recovery?: string; approvalHandoff?: unknown; [field: string]: unknown };

/** The facts the passed checks read. A fact that was not read is absent. */
export interface Report {
  draftGateSatisfied?: boolean;
  unresolvedGateThreadCount?: number;
  draftGate?: unknown;
  draftGateMarker?: unknown;
  sizeBudget?: Evaluation;
  adrTripwire?: Awaited<ReturnType<typeof realEvaluateAdrTripwire>>;
  prBodySpec?: ReturnType<typeof validateTrackerBackedPrBodySpec> | null;
}

export async function fetchPrState({ repo, pr }: { repo: string; pr: number }, { env, ghCommand, runChild: runChildImpl }: Gh) {
  const [owner, name] = repo.split("/");
  const r = await runGhJson(["api", "graphql", "-f", `query=${PR_VIEW_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], { env, ghCommand, runChild: runChildImpl });
  const d = r?.data?.repository?.pullRequest;
  if (!d) throw new Error(`Could not fetch PR #${pr}`);
  const closingIssues: number[] = (d.closingIssuesReferences?.nodes ?? [])
    .map((n: { number?: number } | null) => n?.number)
    .filter((n: unknown): n is number => Number.isInteger(n) && (n as number) > 0);
  return { isDraft: d.isDraft === true, headRefOid: typeof d.headRefOid === "string" ? d.headRefOid.trim() : null, baseRefOid: d.baseRefOid, baseRefName: typeof d.baseRefName === "string" ? d.baseRefName.trim() : null, title: typeof d.title === "string" ? d.title : null, body: typeof d.body === "string" ? d.body : "", closingIssues };
}

interface Context {
  repo: string;
  pr: number;
  prState: Awaited<ReturnType<typeof fetchPrState>>;
  headSha: string;
  repoRoot: string;
  gh: Gh;
  requireCi: boolean;
  seams: Required<Pick<ReadySeams, "evaluatePrSizeBudget" | "evaluateAdrTripwire" | "verifyPolicyChangeApproval" | "evaluateCommentDiscipline" | "skipCiPrecondition">>;
  /** Set by draftGateVerdict for the checks that follow it. */
  gate?: Awaited<ReturnType<typeof fetchDraftGateEvidence>>;
  report: Report;
}

type ReadyCheck = (c: Context) => Refusal | null | Promise<Refusal | null>;

const refuse = (error: string, extra: object = {}): Refusal => ({ ...extra, error });

function baseBranch(c: Context) {
  if (!c.prState.baseRefName) throw new Error(`Could not resolve PR #${c.pr} base branch`);
  return `origin/${c.prState.baseRefName}`;
}

const draftState: ReadyCheck = (c) => (c.prState.isDraft ? null : refuse(`PR #${c.pr} is not in draft state`));

const spikeMarker: ReadyCheck = (c) => (hasSpikePrMarker(c.prState.body) ? refuse(spikePrRefusal(c.pr)) : null);

const titleMarkers: ReadyCheck = (c) => {
  const markers = findBlockingTitleMarkers(c.prState.title);
  return markers.length > 0 ? refuse(`PR #${c.pr} cannot be marked ready: title contains merge-blocking marker(s): ${markers.join(", ")}. Remove them from the title first.`) : null;
};

async function ciNotGreen(c: Context) {
  const ci = await fetchCiStatus({ repo: c.repo, pr: c.pr }, c.gh);
  if (ci.status === "blocked") return refuse(`PR #${c.pr} has blocking CI checks`);
  return ci.status === "success" ? null : refuse(`PR #${c.pr} CI is not green`);
}

const ciGreen: ReadyCheck = (c) => (c.requireCi ? ciNotGreen(c) : null);

function gateFields(c: Context, satisfied: boolean) {
  const gate = c.gate!;
  return { draftGateSatisfied: satisfied, unresolvedGateThreadCount: gate.unresolvedGateThreadCount, draftGate: gate.draftGate, draftGateMarker: gate.draftGateMarker };
}

const draftGateVerdict: ReadyCheck = async (c) => {
  const { skipCiPrecondition } = c.seams;
  const gate = await fetchDraftGateEvidence({ repo: c.repo, pr: c.pr, headSha: c.headSha }, { ...c.gh, repoRoot: c.repoRoot });
  c.gate = gate;
  // A carried verdict (ADR 0186) was never CI-checked at the current head: restore-ready's CI skip does not hold for it.
  if (skipCiPrecondition && gate.draftGateMarker?.carriedFrom) {
    const red = await ciNotGreen(c);
    if (red) return red;
  }
  // restore-ready requires the STRICT marker verdict (currentHeadClean: exact full
  // head SHA, contract-complete), never the legacy plain-text prefix match that
  // effectiveHeadClean also accepts.
  if (skipCiPrecondition ? gate.currentHeadClean : gate.effectiveHeadClean) return null;
  const shortSha = c.headSha.slice(0, 7);
  return refuse(gate.cleanEvidenceExists
    ? `PR #${c.pr} draft_gate evidence exists but does not match current head ${shortSha}. Re-run draft gate for the current head.`
    : `No visible clean draft_gate checkpoint verdict found on PR #${c.pr} for head ${shortSha}. Run the draft gate review and post a clean verdict before marking ready for review.`, gateFields(c, false));
};

// A clean verdict is not enough: every gate-authored review thread (any
// severity) must be resolved before the PR leaves draft.
const gateThreads: ReadyCheck = (c) => {
  const count = c.gate!.unresolvedGateThreadCount;
  if (count === -1) return refuse(`PR #${c.pr} could not read review-thread state from GitHub; re-run when API connectivity is restored`, gateFields(c, false));
  if (count !== 0) return refuse(`PR #${c.pr} has ${count} unresolved gate-authored review thread(s): ${describeUnresolvedGateThreadReasons(c.gate!.unresolvedGateThreadBreakdown, count)}`, gateFields(c, false));
  Object.assign(c.report, gateFields(c, true));
  return null;
};

// Only an evidence failure (`block`) refuses; `escalate` proceeds and needs a
// fresh head-pinned merge approval (MERGE-ASK-APPROVAL).
const sizeBudget: ReadyCheck = async (c) => {
  const result = await c.seams.evaluatePrSizeBudget({ base: baseBranch(c), head: c.headSha, repoRoot: c.repoRoot });
  c.report.sizeBudget = result;
  return result.outcome === "block" ? refuse(`PR #${c.pr} blocked by size budget: ${result.reasons.join("; ")}`) : null;
};

// The waiver is body-derived, so both commands honor it alike; no flag surface.
const adrTripwire: ReadyCheck = async (c) => {
  const result = await c.seams.evaluateAdrTripwire({ base: baseBranch(c), head: c.headSha, prBody: c.prState.body, repoRoot: c.repoRoot });
  c.report.adrTripwire = result;
  if (result.outcome !== "block") return null;
  const command = c.seams.skipCiPrecondition ? "node <dev-loops-package-root>/scripts/github/restore-ready.mjs" : "node <dev-loops-package-root>/cli/index.mjs pr ready-for-review";
  return refuse(`PR #${c.pr} blocked by the ADR tripwire: ${result.reasons.join("; ")}`, {
    recovery: `Per ADR-OVER-WAIVER (skills/docs/decision-record-contract.md), add a docs/decisions/NNNN-*.md record to the PR, or get an operator adr-tripwire:allow line for a deliberate no-ADR case; then run ${command} --repo ${c.repo} --pr ${c.pr}`,
  });
};

// A PR that changes the .devloops standingAuthorizations block also needs a
// fresh head-pinned human approval, even with its decision record present.
const policyApproval: ReadyCheck = async (c) => {
  const approval: { satisfied: boolean; approvedBy?: string; reason?: string | null; codexRecovery?: string } = await c.seams.verifyPolicyChangeApproval(
    { repo: c.repo, pr: c.pr, headSha: c.headSha, adrTripwire: c.report.adrTripwire! },
    c.gh,
  );
  if (approval.satisfied) return null;
  const extra = approval.codexRecovery
    ? {
      approvalHandoff: buildDecisionHandoff({
        repo: c.repo, pr: c.pr, operation: "ready", headSha: c.headSha, baseSha: c.prState.baseRefOid,
        owner: approval.approvedBy, title: c.prState.title, sizeClass: c.report.sizeBudget!.outcome, recovery: approval.codexRecovery,
      }),
    }
    : {};
  return refuse(policyChangeApprovalRefusal({ pr: c.pr, headSha: c.headSha, approval }), { policyApproval: approval, ...extra });
};

// Added-lines-only (LOCAL-COMMENT-DISCIPLINE).
const commentDiscipline: ReadyCheck = async (c) => {
  const result = await c.seams.evaluateCommentDiscipline({ base: baseBranch(c), head: c.headSha, repoRoot: c.repoRoot });
  return result.outcome === "block"
    ? refuse(`PR #${c.pr} blocked by comment discipline: ${result.reasons.join("; ")}`, { commentDiscipline: result, recovery: COMMENT_DISCIPLINE_RECOVERY })
    : null;
};

// The PR-description contract of a tracker-backed PR; `null` (not run) for an issue-less PR.
const prBodySpec: ReadyCheck = (c) => {
  const { closingIssues, body } = c.prState;
  const sliceRef = extractSliceRef(body);
  const specIssues = closingIssues.length > 0 ? closingIssues : (sliceRef?.keyword === "Refs" ? [sliceRef.issue] : []);
  const spec = specIssues.length > 0 ? validateTrackerBackedPrBodySpec({ body, closingIssues: specIssues }) : null;
  c.report.prBodySpec = spec;
  if (!spec || spec.ok) return null;
  return refuse(`PR #${c.pr} ${closingIssues.length > 0 ? "closes" : "links"} ${specIssues.map((n) => `#${n}`).join(", ")} but its own body fails the PR-description contract (validate-pr-body-spec: ${spec.errors.map((e: { code: string }) => e.code).join(", ")}); the PR body must independently carry Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #N/Fixes #N reference (or a Refs #N [slice: <id>] line).`, { recovery: PR_BODY_SPEC_RECOVERY });
};

// The order is behavior: the first refusal wins.
const READY_CHECKS: readonly ReadyCheck[] = [draftState, spikeMarker, titleMarkers, ciGreen, draftGateVerdict, gateThreads, sizeBudget, adrTripwire, policyApproval, commentDiscipline, prBodySpec];

/** Reads the PR and runs the checks up to the first refusal. Writes nothing. */
export async function runReadyChecks({ repo, pr }: { repo: string; pr: number }, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild: runChildImpl, evaluatePrSizeBudget, evaluateAdrTripwire = realEvaluateAdrTripwire, verifyPolicyChangeApproval = realVerifyPolicyChangeApproval, evaluateCommentDiscipline, skipCiPrecondition = false }: ReadySeams & Required<Pick<ReadySeams, "runChild" | "evaluatePrSizeBudget" | "evaluateCommentDiscipline">>) {
  // The settings are those of the repository root, also for a run from a subdirectory.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const gh = { env, ghCommand, runChild: runChildImpl };
  const prState = await fetchPrState({ repo, pr }, gh);
  const headSha = prState.headRefOid;
  if (!headSha) throw new Error(`Could not resolve head SHA`);
  const context: Context = {
    repo, pr, prState, headSha, repoRoot, gh,
    requireCi: resolveGateConfig(config, "draft")?.requireCi !== false && !skipCiPrecondition,
    seams: { evaluatePrSizeBudget, evaluateAdrTripwire, verifyPolicyChangeApproval, evaluateCommentDiscipline, skipCiPrecondition },
    report: {},
  };
  let refusal: Refusal | null = null;
  for (const check of READY_CHECKS) {
    refusal = await check(context);
    if (refusal) break;
  }
  return { headSha, refusal, report: context.report };
}
