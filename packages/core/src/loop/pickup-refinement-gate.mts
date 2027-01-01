// The refinement gate of the pickup column: the enqueue decision and the one read that feeds it.
import { existsSync } from "node:fs";
import path from "node:path";
import {
  MALFORMED_AC_DOD_MATRIX_FINDING,
  MISSING_AC_DOD_MATRIX_FINDING,
  MISSING_EXPLICIT_NON_GOALS_FINDING,
  REFINEMENT_ARTIFACT_SOURCES,
  detectIssueRefinementArtifact,
} from "./issue-refinement-artifact.mts";
import { SPEC_CHANGED_SINCE_GRILL_REASON, detectSpecChangedSinceGrill, fetchSpecChangeFacts } from "./refinement-grill-state.mts";

type EnqueueDecision = { action: "enqueue" } | { action: "block" | "divert"; reason: string; missing: string[] };

/**
 * Decide what an enqueue caller should do with a refinement-artifact result,
 * so an un-refined item never lands in the Next Up pickup column in the first
 * place. The draft gate remains the backstop for whatever slips through.
 *
 * Pure decision table, no I/O:
 *   - target isn't the pickup column, or the artifact is present → enqueue
 *     as requested.
 *   - pickup target, artifact missing, interactive caller → block (caller
 *     throws; no mutation).
 *   - pickup target, artifact missing, headless/auto caller → divert (caller
 *     parks the item in the non-pickup column instead of failing the run).
 *
 * A complete artifact whose spec changed after the latest grill
 * (`specChangedSinceGrill`, GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL) is treated
 * like a missing artifact.
 *
 * @param {{ artifact: ReturnType<typeof detectIssueRefinementArtifact>, targetIsPickup: boolean, auto?: boolean, specChangedSinceGrill?: boolean }} input
 * @returns {{ action: "enqueue" } | { action: "block"|"divert", reason: string, missing: string[] }}
 */
export function decideEnqueueRefinementGate({ artifact, targetIsPickup, auto = false, specChangedSinceGrill = false }: { artifact: { finding: string | null }; targetIsPickup: boolean; auto?: boolean; specChangedSinceGrill?: boolean }): EnqueueDecision {
  if (!targetIsPickup) {
    return { action: "enqueue" };
  }
  // `artifact.finding === null` is the explicit "passes the full refinement
  // check" signal (a valid AC→DoD mapping matrix + an explicit Non-goals
  // section, or a resolvable linked refinement doc + Non-goals), clearer than
  // reading `hasACs`, whose name understates what it covers.
  if (artifact.finding === null) {
    if (!specChangedSinceGrill) return { action: "enqueue" };
    const reason =
      `Issue spec changed after the latest grill (${SPEC_CHANGED_SINCE_GRILL_REASON}): a comment or body edit came after what the latest "🔬 Grill / refinement results" comment covers. ` +
      "Re-grill the issue so the new content is folded into the body and its AC / DoD matrix " +
      "(rule GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue a spec the grill has not seen.";
    return { action: auto ? "divert" : "block", reason, missing: ["grill pass after the latest spec change"] };
  }
  // artifact present but the contract-mandated Non-goals section is
  // absent/empty — a distinct failure with its own guidance.
  if (artifact.finding === MISSING_EXPLICIT_NON_GOALS_FINDING) {
    const reason =
      "Issue carries a refinement artifact but no explicit Non-goals section. " +
      "Add an explicit `## Non-goals` section to the issue body " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue without an explicit Non-goals section.";
    return { action: auto ? "divert" : "block", reason, missing: ["explicit Non-goals section"] };
  }
  // matrix present but empty/malformed/identifier-only — name the shape
  // defect so the fix targets the mapping table, not a missing section.
  if (artifact.finding === MALFORMED_AC_DOD_MATRIX_FINDING) {
    const reason =
      "Issue carries an AC→DoD mapping matrix but it is empty, malformed, or identifier-only/tautological (e.g. `AC1 → D1`). " +
      "Rewrite the mapping table so each row maps a concrete acceptance-criterion outcome to concrete completion evidence " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue on a malformed matrix.";
    return { action: auto ? "divert" : "block", reason, missing: ["valid AC→DoD mapping matrix"] };
  }
  // matrix absent (whether or not the body carries duplicate issue-side
  // checklists) — the mapping table is the authoritative issue artifact.
  if (artifact.finding === MISSING_AC_DOD_MATRIX_FINDING) {
    const reason =
      "Issue carries Acceptance criteria / Definition of done content but no authoritative AC→DoD mapping matrix — under matrix-on-issue/checklist-on-PR the mapping table is the authoritative issue artifact (#1951). " +
      "Add a semantic AC→DoD mapping table to the issue body (each acceptance-criterion outcome mapped to its required completion evidence), and an explicit Non-goals section if one is not already present " +
      "(rule ARTIFACT-TRACKER-ISSUE-REFINEMENT-FLOOR; e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself)) — refusing to enqueue without the mapping matrix.";
    return { action: auto ? "divert" : "block", reason, missing: ["AC→DoD mapping matrix"] };
  }
  const missing = [...REFINEMENT_ARTIFACT_SOURCES];
  const reason =
    `Issue has no refinement artifact (none of: ${missing.join(", ")}). ` +
    "Refine the issue to the authoritative AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue, mapping each acceptance-criterion outcome to its required completion evidence) plus an explicit Non-goals section — " +
    "or link a refinement doc (tmp/refinement/*.md), which is a complete artifact on its own " +
    "(e.g. run `/dev-loops:loop-grill <issue> --auto` (or `/loop-grill <issue> --auto` in the dev-loops repo itself), or the refiner) — before it enters the pickup queue.";
  return { action: auto ? "divert" : "block", reason, missing };
}

/**
 * Apply the pickup-column refinement gate to one issue: fetch the issue body,
 * its comments and its body `lastEditedAt` (GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL), run `decideEnqueueRefinementGate`, and throw the canonical `GH_API_ERROR` /
 * `MISSING_REFINEMENT_ARTIFACT` on failure. This is the single
 * gate-application orchestration shared by `queue add` (enqueue-time) and
 * `queue move` (move-time) — never a second copy. It returns the gate decision
 * so add-only (divert/park) and move-only (refined-flag) handling stays with
 * each caller.
 *
 * @param {{ issueNumber: number, repo: string, env?: object, signal?: AbortSignal, auto?: boolean }} input
 * @returns {Promise<{ action: "enqueue" } | { action: "divert"|"block", reason: string, missing: string[] }>}
 */
export async function runPickupRefinementGate({ issueNumber, repo, env, signal, auto = false, repoRoot = null }: { issueNumber: number; repo: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; auto?: boolean; repoRoot?: string | null }) {
  const { body, lastEditedAt, comments, commentsTruncated } = await fetchSpecChangeFacts({ repo, number: issueNumber, env, signal });
  // a linked refinement doc satisfies the gate only when it actually
  // resolves. Paths follow the `tmp/refinement/*.md` convention and are
  // anchored to the caller's repo root (`repoRoot` option, falling back to
  // process.cwd()) — never the ambient cwd of whichever subdirectory the
  // gate happened to run from.
  const docAnchor = repoRoot ?? process.cwd();
  const artifact = detectIssueRefinementArtifact({
    body,
    resolveLinkedDoc: (p: string) => existsSync(path.isAbsolute(p) ? p : path.resolve(docAnchor, p)),
  });
  const specChangedSinceGrill = detectSpecChangedSinceGrill({ comments, bodyLastEditedAt: lastEditedAt, commentsTruncated });
  const decision = decideEnqueueRefinementGate({ artifact, targetIsPickup: true, auto, specChangedSinceGrill });
  if (decision.action === "block") {
    throw Object.assign(new Error(decision.reason), {
      code: "MISSING_REFINEMENT_ARTIFACT",
      missing: decision.missing,
    });
  }
  return decision;
}
