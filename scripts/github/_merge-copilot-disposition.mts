// The sanctioned Copilot disposition of the merge command. Gate logic: a protected path (HOOK-DIFF-ASK-APPROVAL).
// `decide*` are pure functions of facts; `resolve*` reads the facts, one at a time and only when a decision needs it.
import { resolveClassifyRules, resolveEffectiveCopilotRoundCap } from "@dev-loops/core/config";
import { readRequestedReviewers } from "@dev-loops/core/github/ci-reads";
import { isCopilotLogin, resolveDraftGateRoundResetMs, summarizeCopilotReviews } from "@dev-loops/core/github/copilot-helpers";
import { COPILOT_ABSENT_REVIEW_DISPOSITION, COPILOT_CONVERGENCE_STATE, evaluateCopilotConvergence } from "@dev-loops/core/loop/merge-approval";
import { getLastCopilotReview, getLastCopilotReviewHeadSha, resolveCarriedConvergence } from "../loop/_copilot-convergence-carry.mts";
import { readCopilotReviewObservable } from "../loop/_copilot-review-request-status.mts";
import { readSignificantChange } from "../loop/_post-convergence-change.mts";
import { readRequestNotObservable } from "../loop/_unobservable-review-request-record.mts";

/** A GitHub review or config object that each reader checks field by field. */
type Payload = any;
/** The internal-only verdict that the caller passes in; `detectInternalOnly` has this shape. */
type DetectInternalOnly = (target: { repo: string; pr: number }, runtime: { env: NodeJS.ProcessEnv; ghCommand: undefined; runChild: undefined }) => Promise<{ ok?: boolean; internalOnly?: boolean; files?: string[] }>;
export interface DispositionRuntime {
  env: NodeJS.ProcessEnv;
  /** The next command after an unreadable review request or compare; it joins the copilot_convergence refusal. */
  recoveries: Set<string>;
  detectInternalOnlyPr: DetectInternalOnly;
  checkpointDir?: string;
}
interface PrRead { repo: string; pr: number; currentHeadSha: string; rawReviews: Payload[] }
export interface AbsentDisposition { kind: string; headSha: string; carriedConvergence?: object }

export interface AbsentReviewFacts {
  cap: number;
  rounds?: number;
  /** The carry of the latest converged review, or `false`. */
  carried?: object | false;
  outstanding?: boolean;
  lastReviewConverged?: boolean;
  significantChange?: boolean;
  requestNotObservable?: boolean;
  internalOnly?: boolean;
}
type Decision = { read: keyof AbsentReviewFacts } | { kind: string | null; carried?: object };

/**
 * The disposition that lets a head without a current-head Copilot review converge, in order: the gate is
 * disabled (cap 0); converged-once; the round cap is exhausted (round-cap clean fallback; ADR 0012: a
 * significant change after a converged review opens a new cycle); Copilot is unavailable; an internal-only PR.
 * `read` names the next fact that the decision needs.
 */
export function decideAbsentReviewDisposition(facts: AbsentReviewFacts): Decision {
  const kinds = COPILOT_ABSENT_REVIEW_DISPOSITION;
  if (facts.cap === 0) return { kind: kinds.COPILOT_GATE_DISABLED };
  if (facts.carried === undefined) return { read: "carried" };
  if (facts.carried) {
    if (facts.outstanding === undefined) return { read: "outstanding" };
    if (!facts.outstanding) return { kind: kinds.CONVERGED_ONCE, carried: facts.carried };
  }
  if (facts.rounds === undefined) return { read: "rounds" };
  if (facts.rounds >= facts.cap) {
    if (facts.lastReviewConverged === undefined) return { read: "lastReviewConverged" };
    if (!facts.lastReviewConverged) return { kind: kinds.ROUND_CAP_CLEAN_FALLBACK };
    if (facts.significantChange === undefined) return { read: "significantChange" };
    if (!facts.significantChange) return { kind: kinds.ROUND_CAP_CLEAN_FALLBACK };
  }
  // Copilot accepted review requests on this head, or on an earlier head carried to it across a base-only merge,
  // that never became observable. A request that became observable later is a normal round, so an outstanding review refuses.
  if (facts.requestNotObservable === undefined) return { read: "requestNotObservable" };
  if (facts.requestNotObservable) {
    if (facts.outstanding === undefined) return { read: "outstanding" };
    if (!facts.outstanding) return { kind: kinds.COPILOT_UNAVAILABLE };
  }
  if (facts.internalOnly === undefined) return { read: "internalOnly" };
  return { kind: facts.internalOnly ? kinds.COPILOT_GATE_DISABLED : null };
}

// The shared loop helpers read the GraphQL review shape (`id` is the review's
// node id, the id a copilot-body-disposition record names).
export const toSharedReviewShape = (rawReviews: Payload[]) =>
  rawReviews.map((r) => ({ ...r, author: { login: r.login }, submittedAt: r.submitted_at }));

const roundsOf = (reviews: Payload[], currentHeadSha: string, draftGate: Payload) =>
  // A missing draftGate means no round reset (the permissive direction); it only occurs when evidence is unreadable, which already fails gate_evidence.
  summarizeCopilotReviews(reviews, { headSha: currentHeadSha, draftGateResetAtMs: resolveDraftGateRoundResetMs({ draftGate, currentHeadSha }) }).completedCopilotReviewRounds;

// A PENDING Copilot review on the current head or a live Copilot review request
// means a review is outstanding. REST goes blind once a request turns into an
// in-progress review, so the GraphQL reviewRequests/review-node probe is also
// consulted. An unobservable GraphQL state or any read failure counts as outstanding.
async function isCopilotReviewOutstanding({ repo, pr, currentHeadSha, rawReviews }: PrRead, { env, recoveries }: DispositionRuntime) {
  if (rawReviews.some((r) => isCopilotLogin(r.login) && String(r.state).toUpperCase() === "PENDING" && r.commit_id === currentHeadSha)) return true;
  const requestedRead = `gh api repos/${repo}/pulls/${pr}/requested_reviewers`;
  try {
    const requested: Payload = await readRequestedReviewers({ repo, pr }, { env });
    if (!Array.isArray(requested?.users)) {
      recoveries.add(`re-run this command after \`${requestedRead}\` returns a \`users\` array`);
      return true;
    }
    if (requested.users.some((u: Payload) => isCopilotLogin(u?.login))) return true;
  } catch {
    recoveries.add(`re-run this command after \`${requestedRead}\` answers`);
    return true;
  }
  const seen = await readCopilotReviewObservable({ repo, pr, headSha: currentHeadSha }, { env });
  if (seen.answer === "unreadable") recoveries.add(seen.recovery);
  return seen.answer !== "no";
}

// The loop's round-cap new-cycle rule. An unreadable delta counts as significant (fail closed),
// and its recovery joins the refusal.
async function hasSignificantChangeSinceLastReview({ repo, pr, currentHeadSha }: PrRead, reviews: unknown[], rules: unknown, { env, recoveries }: DispositionRuntime) {
  const read = await readSignificantChange({ repo, pr, currentHeadSha, reviews, rules }, { env });
  if (read.answer === "unreadable") recoveries.add(read.recovery);
  return read.answer !== "no";
}

// Internal-only needs two agreeing verdicts: the detector's own verdict (the
// rule the loop uses to skip Copilot) AND a match against the
// internalPathPatterns of the config merge-pr loaded for its own repo root.
// A disagreement, no patterns, an invalid pattern, no files, or a detection
// error fails closed.
async function isInternalOnlyPr({ repo, pr }: PrRead, patterns: string[] | undefined, { env, detectInternalOnlyPr, recoveries }: DispositionRuntime) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  try {
    const matchers = patterns.map((p) => new RegExp(p));
    const result = await detectInternalOnlyPr({ repo, pr }, { env, ghCommand: undefined, runChild: undefined });
    if (result?.ok !== true || result.internalOnly !== true) return false;
    const files = Array.isArray(result.files) ? result.files : [];
    return files.length > 0 && files.every((f: string) => matchers.some((r) => r.test(f)));
  } catch (error) {
    // The refusal must name the broken settings file and its repair; the message holds both.
    if ((error as { code?: string }).code === "config_load_failed") recoveries.add((error as Error).message);
    return false;
  }
}

/** `{ kind, headSha }` pinned to the current head, plus `carriedConvergence` for converged_once, or null (copilot_convergence then refuses). */
export async function resolveCopilotAbsentReviewDisposition(
  target: PrRead & { config: Payload; draftGate: Payload; lightweight: boolean; baseRefName: string; repoRoot: string },
  runtime: DispositionRuntime,
): Promise<AbsentDisposition | null> {
  const { repo, pr, currentHeadSha, rawReviews, config, draftGate, lightweight, baseRefName, repoRoot } = target;
  const reviews = toSharedReviewShape(rawReviews);
  const facts: AbsentReviewFacts = { cap: resolveEffectiveCopilotRoundCap(config ?? { version: 1 }, { lightweight }) };
  const readers: Record<Exclude<keyof AbsentReviewFacts, "cap">, () => unknown> = {
    rounds: () => roundsOf(reviews, currentHeadSha, draftGate),
    // The request status is checked separately, with merge-side fail-closed reads.
    carried: async () => {
      const carried = await resolveCarriedConvergence(
        { repo, pr, currentHeadSha, prData: { reviews }, copilotReviewRequestStatus: "none", copilotReviewRoundCount: roundsOf(reviews, currentHeadSha, draftGate), effectiveCap: facts.cap },
        { env: runtime.env, checkpointDir: runtime.checkpointDir },
      ) as Payload;
      if (!carried.carried) return false;
      const { source, sourceReviewId, sourceHeadSha, bodyDisposition } = carried;
      return { source, sourceReviewId, sourceHeadSha, bodyDisposition };
    },
    outstanding: () => isCopilotReviewOutstanding(target, runtime),
    lastReviewConverged: () => {
      const last = getLastCopilotReviewHeadSha({ reviews });
      return last !== null && last !== currentHeadSha
        && evaluateCopilotConvergence({ currentHeadSha: last, reviews }).state === COPILOT_CONVERGENCE_STATE.CURRENT_HEAD_CLEAN;
    },
    significantChange: () => hasSignificantChangeSinceLastReview(target, reviews, resolveClassifyRules(config), runtime),
    requestNotObservable: async () => Boolean(await readRequestNotObservable(
      { repo, pr, headSha: currentHeadSha, baseRef: baseRefName ? `origin/${baseRefName}` : null, repoRoot },
      { checkpointDir: runtime.checkpointDir } as Payload,
    )),
    internalOnly: () => isInternalOnlyPr(target, config?.internalPathPatterns, runtime),
  };
  for (;;) {
    const decision = decideAbsentReviewDisposition(facts);
    if ("read" in decision) {
      Object.assign(facts, { [decision.read]: await readers[decision.read as keyof typeof readers]() });
      continue;
    }
    if (decision.kind === null) return null;
    return { kind: decision.kind, headSha: currentHeadSha, ...(decision.carried && { carriedConvergence: decision.carried }) };
  }
}

/**
 * A copilot_convergence refusal reason when a current-head Copilot review exists but the latest submitted Copilot
 * review sits on an earlier commit and is not converged by the shared predicate, or is converged while a Copilot
 * review is outstanding on the current head; null otherwise.
 */
export async function resolveLaterCopilotReviewRefusal(
  target: PrRead & { rawConvergenceState: string | null; effectiveCap: number; draftGate: Payload },
  runtime: DispositionRuntime,
) {
  const { repo, pr, currentHeadSha, rawReviews, rawConvergenceState, effectiveCap, draftGate } = target;
  if (rawConvergenceState === null || rawConvergenceState === COPILOT_CONVERGENCE_STATE.NO_CURRENT_HEAD_REVIEW) return null;
  const prData = { reviews: toSharedReviewShape(rawReviews) };
  const latestHead = getLastCopilotReviewHeadSha(prData);
  if (latestHead === null || latestHead === currentHeadSha) return null;
  const carried = await resolveCarriedConvergence({ repo, pr, currentHeadSha, prData, copilotReviewRequestStatus: "none", copilotReviewRoundCount: roundsOf(prData.reviews, currentHeadSha, draftGate), effectiveCap }, { env: runtime.env, checkpointDir: runtime.checkpointDir }) as Payload;
  const later = `a later Copilot review ${getLastCopilotReview(prData)?.id ?? "(unknown id)"} on an earlier commit (${latestHead})`;
  if (!carried.carried) return `${later} is not converged and supersedes the current-head review: ${carried.reason}`;
  // The carry reads the request status as "none"; check it here with the fail-closed reads.
  return (await isCopilotReviewOutstanding(target, runtime))
    ? `${later} is converged, but a Copilot review is outstanding on the current head`
    : null;
}
