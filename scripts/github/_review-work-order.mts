/** The gate reviewer adapter of the work-order pull; importing this module registers the `review` role. */
import { findRetirementAfter } from "@dev-loops/core/loop/gate-round-retirement";
import { readJsonIfExists as readJson } from "../_core-helpers.mts";
import { buildGateEmitPlanPath } from "./_gate-artifact-paths.mts";
import { registerWorkOrderRole, type LocatedUnit } from "./_work-order-protocol.mts";

// ref = review:<owner/repo>#<pr>:<gate>:<headSha>:<scope>;
// executionIdentity = r<emit ms>-<hex>-u<n> (see emit-fanout-dispatch.mjs).
const REVIEW_REF_RE = /^review:([^/\s#]+\/[^/\s#]+)#(\d+):([a-z_]+):([0-9a-f]{40}|[0-9a-f]{64}):([A-Za-z0-9-]+)$/;
const EXECUTION_ROUND_RE = /^(r(\d+)-[0-9a-f]+)-u/;

// Digests are equal across checkouts, so the search prefers a digest match whose
// plan round is this execution's (not stale), then any digest match, then the first unit.
async function locateReviewUnit({ ref, digest, execution, tmpRoots }: { ref: string; digest: string; execution: string; tmpRoots: readonly string[] }) {
  const match = REVIEW_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, gate, headSha] = match;
  // A typed gate/pr/repo the path builder rejects is a retryable typo, never an IO error.
  try { buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot: "tmp" }); } catch { return null; }
  const [, executionRound, emittedAtMs] = EXECUTION_ROUND_RE.exec(execution) ?? [];
  // cast: both booleans add as 0 or 1.
  const rank = (unit: LocatedUnit) => ((unit.workOrderDigest === digest) as unknown as number) * 2 + (!unit.stale as unknown as number);
  let best: LocatedUnit | null = null;
  for (const tmpRoot of tmpRoots) {
    const plan = await readJson(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }));
    const unit = plan?.units?.find((candidate: any) => candidate.workOrderRef === ref);
    if (!unit) continue;
    const retired = executionRound ? await (findRetirementAfter(tmpRoot, gate, headSha, Number(emittedAtMs)) ?? findRetirementAfter(tmpRoot, gate, headSha, Number(emittedAtMs), unit.scope)) : null;
    // A parsed round other than the plan's was superseded by a re-emission.
    const superseded = executionRound && executionRound !== plan.roundId
      && `execution ${execution} belongs to ${gate} round ${executionRound} at ${headSha}, superseded by round ${plan.roundId}`;
    const located = {
      ...unit,
      materializationPath: unit.promptPath,
      subject: { repo, pr: Number(pr), gate, headSha, roundId: plan.roundId, scope: unit.scope },
      stale: superseded || (retired && `execution ${execution} belongs to a ${gate} round at ${headSha} retired as ${retired}`),
    };
    if (!best || rank(located) > rank(best)) best = located;
  }
  return best;
}

registerWorkOrderRole("review", {
  locate: locateReviewUnit,
  validate: (order) => (
    !Array.isArray(order.assignedAngles) || order.assignedAngles.length === 0 ? "reviewer work order names no assignedAngles"
      : !Array.isArray(order.requiredReads) ? "reviewer work order carries no requiredReads"
        : null
  ),
});
