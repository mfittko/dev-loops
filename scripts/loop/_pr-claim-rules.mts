// The claim rules as pure functions: a rule reads the current claim and returns the answer and the next claim.
// A claim of a run by hand keeps the v1 rules. A controller claim has no expiry and outlives its runs.
import { isClaimGeneration, ownerVerdictSuffix, RUNNER_OWNERSHIP_ERROR as ERROR } from "./_pr-runner-coordination.mjs";
import { shellQuote } from "../lib/checkout-delegation-refusal.mjs";
import { describeRunnerLiveness, resolveStaleRunnerMaxAgeMs } from "./_stale-runner-detection.mjs";

export type Target = { repo: string; issue?: number; pr?: number };
export type ActiveRun = { runId: string; claimedAt: string; updatedAt: string };
export type PreviousRun = { runId: string; replacedAt: string; replacedByRunId: string | null };
/** `activeRun` is null after a release or a hand-back. A controller claim stays held then. */
export type Claim = { kind: "run" | "controller"; activeRun: ActiveRun | null; previousRun: PreviousRun | null };
export type Result = {
  ok: boolean;
  status?: string;
  error?: string;
  message?: string;
  /** On a refusal: the command or route that recovers, or `operator: <action>`. */
  recovery?: string;
  activeRun?: ActiveRun | null;
  previousRun?: PreviousRun | null;
};
/** `next`: the claim to write, `null` to remove it, absent to write nothing. */
export type Decision = { result: Result; next?: Claim | null };
export type Request = {
  target: Target;
  runId: string;
  now: string;
  maxAgeMs?: number;
  mode?: "claim" | "takeover";
  expectPreviousRunId?: string | null;
  expectPreviousClaim?: { claimedAt: string | null; updatedAt: string | null } | null;
  requireExisting?: boolean;
  readOnly?: boolean;
};

const CONTROLLER_RECOVERY = "Run `status` to see the run, and `resume` to start a new one.";
const label = ({ repo, issue, pr }: Target): string => (pr === undefined ? `Issue ${repo}#${issue}` : `PR ${repo}#${pr}`);
const trimmed = (runId: unknown): string => (typeof runId === "string" ? runId.trim() : "");

/** The v1 command on the claim of a pull request. */
const command = (verb: string, { repo, pr }: Target, runId?: string): string =>
  `dev-loops-run scripts/loop/pr-runner-coordination.mjs ${verb} --repo ${repo} --pr ${pr}${runId ? ` --run-id ${shellQuote(runId)}` : ""}`;

function refuse(error: string, message: string, recovery: string, claim: Claim | null = null): Decision {
  return { result: { ok: false, error, message, recovery, activeRun: claim?.activeRun ?? null } };
}
function write(status: string, next: Claim): Decision {
  return { result: { ok: true, status, activeRun: next.activeRun, previousRun: next.previousRun }, next };
}
function keep(status: string, claim: Claim | null = null): Decision {
  return { result: { ok: true, status, activeRun: claim?.activeRun ?? null, previousRun: claim?.previousRun ?? null } };
}
/** As in v1, a max age that is not positive means the environment value or the default. */
function liveness(claim: Claim, { now, maxAgeMs }: Request) {
  return describeRunnerLiveness(claim, { now: Date.parse(now), maxAgeMs: resolveStaleRunnerMaxAgeMs({ staleRunnerMaxAgeMs: maxAgeMs }) });
}
function foreign(error: string, claim: Claim, request: Request, runId: string): Decision {
  const { target, now, maxAgeMs } = request;
  const owner = claim.activeRun?.runId;
  if (claim.kind === "controller") {
    return refuse(error, `${label(target)} is held by the controller (current run: ${owner ?? "none"}), so run ${runId} is refused. ${CONTROLLER_RECOVERY}`, `operator: ${CONTROLLER_RECOVERY}`, claim);
  }
  if (!owner) return refuse(error, `${label(target)} has no active owner; run ${runId} must stop.`, `Stop run ${runId}. A new run claims ${label(target)} before it continues.`, claim);
  const { stale, staleReason } = liveness(claim, request);
  let suffix: string;
  let recovery: string;
  if (target.pr === undefined) {
    // A dead run never releases, so waiting does not help.
    suffix = ` ${staleReason}. ${stale ? "Claim the issue again with mode takeover." : "Wait for it or ask the operator."}`;
    recovery = stale ? "Claim the issue again with mode takeover." : `operator: wait for run ${owner} or stop it, then claim the issue again.`;
  } else {
    suffix = ownerVerdictSuffix(claim, target.repo, target.pr, runId, { now, maxAgeMs });
    recovery = stale ? command("takeover", target, runId) : `operator: wait for run ${owner}, or have it run \`${command("handoff", target)}\`, then retry.`;
  }
  return refuse(error, `${label(target)} is owned by run ${owner}, so run ${runId} is refused.${suffix}`, recovery, claim);
}
const fresh = (runId: string, now: string): ActiveRun => ({ runId, claimedAt: now, updatedAt: now });
const heartbeat = (claim: Claim, run: ActiveRun, now: string): Claim => ({ ...claim, activeRun: { ...run, updatedAt: now } });
const replaced = (claim: Claim | null, runId: string | null, now: string): PreviousRun | null => (claim?.activeRun
  ? { runId: claim.activeRun.runId, replacedAt: now, replacedByRunId: runId }
  : claim?.previousRun ?? null);

/** Every rule needs a run id. */
function withRunId(rule: (claim: Claim | null, request: Request, runId: string) => Decision) {
  return (claim: Claim | null, request: Request): Decision => {
    const runId = trimmed(request.runId);
    return runId ? rule(claim, request, runId) : refuse(ERROR.RUN_ID_REQUIRED, "A claim command requires a non-empty run id.", "Run the command again with a non-empty run id.", claim);
  };
}

/** Claim or takeover by a run. */
export const claimRule = withRunId((claim, request, runId) => {
  const { now, mode, expectPreviousRunId: pinRun, expectPreviousClaim: pin } = request;
  if ((pinRun != null && !trimmed(pinRun)) || (pin != null && !isClaimGeneration(pin))) {
    return refuse(ERROR.RUN_ID_REQUIRED, "A takeover pin needs a non-empty expectPreviousRunId, and an expectPreviousClaim with claimedAt and updatedAt.", "Read the claim again, and pass its run id and timestamps as the pin.", claim);
  }
  const active = claim?.activeRun;
  if (claim && active?.runId === runId) return write("refreshed", heartbeat(claim, active, now));
  if (claim?.kind === "controller") return foreign(ERROR.OWNERSHIP_LOST, claim, request, runId);
  if (!claim || !active) return write("claimed_new", { kind: "run", activeRun: fresh(runId, now), previousRun: claim?.previousRun ?? null });
  if (mode !== "takeover") return foreign(ERROR.ACTIVE_RUN_EXISTS, claim, request, runId);
  const reread = request.target.pr === undefined ? "Read the claim of the issue again" : `Run \`${command("status", request.target)}\``;
  const retake = `${reread}, and take over only when that owner is stale.`;
  if (pinRun != null && active.runId !== trimmed(pinRun)) {
    return refuse(ERROR.ACTIVE_RUN_EXISTS, `${label(request.target)} is owned by ${active.runId}, not the displaced run ${trimmed(pinRun)}. Takeover failed closed.`, retake, claim);
  }
  if (pin != null && (active.claimedAt !== pin.claimedAt || active.updatedAt !== pin.updatedAt)) {
    return refuse(ERROR.ACTIVE_RUN_EXISTS, `${label(request.target)} has a claim of run ${active.runId} that changed after the stale read. Takeover failed closed.`, retake, claim);
  }
  return write("taken_over", { kind: "run", activeRun: fresh(runId, now), previousRun: replaced(claim, runId, now) });
});

/** The controller claims a target for a new run. It takes a run by hand over only when that run is dead. */
export const controllerClaimRule = withRunId((claim, request, runId) => {
  const { now } = request;
  const active = claim?.activeRun;
  if (claim && claim.kind === "run" && active) {
    // As in v1, a corrupt timestamp is no evidence that the owner is dead.
    const dated = Number.isFinite(Date.parse(active.claimedAt)) && Number.isFinite(Date.parse(active.updatedAt));
    if (!dated || !liveness(claim, request).stale) {
      return foreign(ERROR.ACTIVE_RUN_EXISTS, claim, request, runId);
    }
  }
  const status = claim?.kind === "controller" ? "run_started" : active ? "taken_over" : "claimed_new";
  return write(status, { kind: "controller", activeRun: fresh(runId, now), previousRun: replaced(claim, runId, now) });
});

export const assertRule = withRunId((claim, request, runId) => {
  const active = claim?.activeRun;
  if (claim && active?.runId === runId) {
    return request.readOnly ? keep("owner_confirmed", claim) : write("owner_confirmed", heartbeat(claim, active, request.now));
  }
  if (claim && (claim.kind === "controller" || active)) return foreign(ERROR.OWNERSHIP_LOST, claim, request, runId);
  return request.requireExisting
    ? refuse(ERROR.OWNERSHIP_MISSING, `${label(request.target)} has no active owner record for run ${runId}.`, request.target.pr === undefined ? "Claim the issue with this run, then retry." : command("claim", request.target, runId), claim)
    : keep("no_owner_record", claim);
});

/** Ends the run of the owner. A controller claim stays held. */
function endRun(status: "released" | "handoff_recorded", claim: Claim, request: Request, runId: string): Decision {
  if (claim.activeRun?.runId !== runId) return foreign(ERROR.OWNERSHIP_LOST, claim, request, runId);
  return write(status, { ...claim, activeRun: null, previousRun: replaced(claim, null, request.now) });
}
export const releaseRule = withRunId((claim, request, runId) => (claim
  ? endRun("released", claim, request, runId)
  : keep("release_noop")));
export const handoffRule = withRunId((claim, request, runId) => (claim && (claim.kind === "controller" || claim.activeRun)
  ? endRun("handoff_recorded", claim, request, runId)
  : keep("handoff_noop", claim)));

/** The controller removes its claim when the target leaves it. */
export function dropRule(claim: Claim | null, target: Target): Decision {
  if (claim?.kind === "run" && claim.activeRun) {
    return refuse(ERROR.ACTIVE_RUN_EXISTS, `${label(target)} is claimed by run ${claim.activeRun.runId} by hand, which the controller does not drop.`, `operator: wait until run ${claim.activeRun.runId} releases the claim, or stop it and release the claim.`, claim);
  }
  return { result: { ok: true, status: "dropped", activeRun: null }, next: null };
}

/**
 * The claim of an issue covers the pull request that its owner opens. `other` is the claim that holds that PR now,
 * and `boundPr` the PR that the issue claim covers already.
 */
export function bindPrRule(claim: Claim | null, other: Claim | null, request: Request, boundPr: number | null): Decision {
  const runId = trimmed(request.runId);
  if (!claim) return refuse(ERROR.OWNERSHIP_MISSING, `${label(request.target)} has no claim. Claim the issue before the pull request.`, "Claim the issue with this run, then bind the pull request.");
  if (claim.activeRun?.runId !== runId) return foreign(ERROR.OWNERSHIP_LOST, claim, request, runId);
  if (boundPr !== null && boundPr !== request.target.pr) {
    const { repo, issue, pr } = request.target;
    return refuse(ERROR.ACTIVE_RUN_EXISTS, `${label({ repo, issue })} already covers PR ${boundPr}, so PR ${pr} is refused. Drop the claim first.`, `operator: drop the claim of ${label({ repo, issue })}, claim it again, then bind PR ${pr}.`, claim);
  }
  // The claim of the same run is no refusal, except a controller claim that would become a claim by hand.
  const own = other?.activeRun?.runId === runId && (other.kind === "run" || claim.kind === "controller");
  if (other && !own && (other.kind === "controller" || other.activeRun)) {
    return foreign(ERROR.ACTIVE_RUN_EXISTS, other, { ...request, target: { repo: request.target.repo, pr: request.target.pr } }, runId);
  }
  return keep("bound", claim);
}
