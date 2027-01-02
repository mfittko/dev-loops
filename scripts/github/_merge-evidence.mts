// The decisions about the evidence before a merge, as pure functions of facts that the caller has read.
// This module reads no file, no environment and no config: `detect-checkpoint-evidence` does that.
import { countFreshDispatchUnits, fanoutReviewerPairingError, freshAngleNames, provenanceConsistencyError, type DispatchGroup } from "@dev-loops/core/loop/fanout-provenance";
import { FANOUT_UNAVAILABLE_MESSAGE, angleCoverageFailures, baseAngleName, type listOpenActItems } from "@dev-loops/core/loop/gate-fanin";
import { REVIEWER_UNIT_MAX_ANGLES, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { countUnresolvedHumanChangesRequested, resolveSizeBudgetHumanApprovalRequired, signedSizeApprovalBlocker } from "@dev-loops/core/loop/size-budget-merge-gate";
import { fingerprintFinding } from "./_gate-finding-text.mts";

type Json = any; // parsed gh, ledger or comment JSON

export type ContextUnit = { bounds: number[]; tiered: boolean };
export interface MarkerView {
  visible: boolean; headSha?: string | null; verdict?: string | null; executionMode?: string | null; inlineReason?: string | null;
  contractComplete?: boolean; converged?: { malformed?: boolean }; convergedFromHeadSha?: string | null; carriedFrom?: string | null;
  ledgerPath?: string | null; sizeOutcome?: Json; sizeTouchesT1?: Json;
}
export interface Evidence {
  repo: string; pr: number; currentHeadSha: string; draftGate: MarkerView; preApprovalGateMarker: MarkerView;
  reviews?: Json[]; comments?: Json[]; reviewsReadFailed?: boolean;
}
export interface GateEntry {
  name: string; executionMode: string | null; inlineReason: string | null; scopeUnderThreshold: boolean;
  lightTrack?: { granted: boolean; recovery?: string | null }; scopeCause?: string; ledgerPath: string; ledgerExists: boolean; logEdited?: boolean;
  provenance: Json; contextUnitBound: ContextUnit; resolvedGroups: DispatchGroup[]; baseResolvedGroups?: DispatchGroup[]; basePerAngle?: boolean;
  mandatoryAngles: string[]; anglePool: string[] | null; weakenedMandatory: { angle: string; fields: string[]; variants?: string[] }[];
}
export interface ActList {
  ledgerPath: string;
  unreadable: { path: string } | null;
  open: { path: string; items: ReturnType<typeof listOpenActItems> } | null;
  unjudged: { path: string; count: number } | null;
  dropped: string[];
}
export interface FanoutEnforcement {
  required: boolean; gates: GateEntry[]; requireProvenance?: boolean; rejectForeignAngles?: boolean; lightMode?: boolean;
  hasFullLabel?: boolean; fullLabelUnread?: boolean; actList?: ActList | null; editedLogs?: string[];
}
export interface Approval { satisfied: boolean; refusals: string[]; codexRecovery?: string | null }

/**
 * Decide whether a gate's execution mode satisfies fan-out evidence
 * enforcement (fanout_fanin, or a light-mode-accepted inline verdict),
 * independent of the ledger/provenance/angle-coverage layer. Returns
 * null when it qualifies, else an error message.
 *
 * The ONE place mode qualification is decided: the merge check and
 * upsert-checkpoint-verdict (post-time) both call this against the same
 * `gate` descriptor so the two can never drift apart.
 */
export function evaluateInlineFanoutMode(gate: Pick<GateEntry, "name" | "executionMode" | "inlineReason" | "scopeUnderThreshold" | "lightTrack" | "scopeCause">, fanoutEnforcement: Pick<FanoutEnforcement, "lightMode" | "hasFullLabel">) {
  // Light-mode acceptance: fail CLOSED unless every condition below
  // holds. Any non-light inline verdict falls through to the rejection below.
  const lightAccepted =
    gate.executionMode === "inline_single_agent"
    && fanoutEnforcement.lightMode === true
    && fanoutEnforcement.hasFullLabel !== true
    && gate.scopeUnderThreshold === true
    && typeof gate.inlineReason === "string"
    && gate.inlineReason.trim().length > 0;
  if (gate.executionMode !== "fanout_fanin" && !lightAccepted) {
    // An over-threshold inline verdict without a verified light-track grant names how to get one (GATE-EXEC-PROPORTIONALITY).
    const recovery = gate.lightTrack?.granted === false && gate.lightTrack.recovery ? `. Recovery: ${gate.lightTrack.recovery}.` : "";
    const cause = gate.scopeCause ? `. Cause: ${gate.scopeCause}` : "";
    return `${gate.name}: requireFanoutEvidence is enabled but executionMode is "${gate.executionMode ?? "unset"}" (expected "fanout_fanin"); inline gate verdicts are not accepted${cause}${recovery}`;
  }
  return null;
}

/**
 * The pairing bound the read path trusts for a ledger. The ledger is a
 * worktree-local file, so a recorded `unitBound` above the default counts only
 * when the gate-context artifact at the same head records the same value;
 * otherwise the default bound applies and the pairing check fails closed.
 * The exit is to rebuild the gate-context artifact and re-run
 * emit-fanout-dispatch for the head.
 * Returns undefined (the default) for a ledger with no recorded dispatch units.
 */
function corroboratedUnitBound(prov: Json, contextUnit: ContextUnit) {
  if (prov?.dispatchUnits == null) return undefined;
  const ledgerBound = resolveReviewerUnitBound(prov.unitBound);
  return ledgerBound > REVIEWER_UNIT_MAX_ANGLES && !contextUnit.bounds.includes(ledgerBound) ? REVIEWER_UNIT_MAX_ANGLES : ledgerBound;
}

// Units (cap-split in order, as the emitter does) that hold at least one fresh angle.
function countUnitsWithFreshAngle(groups: DispatchGroup[], fresh: Set<string>) {
  let count = 0;
  for (const { angles } of groups) {
    for (let i = 0; i < angles.length; i += REVIEWER_UNIT_MAX_ANGLES) {
      if (angles.slice(i, i + REVIEWER_UNIT_MAX_ANGLES).some((angle) => fresh.has(angle))) count += 1;
    }
  }
  return count;
}

// A corroborated applied size tier (context sizeTier.tier, independent of its numeric bound) legitimately packs a small round into one unit, so one reviewer suffices there.
function requiredFanoutReviewers(prov: Json, contextUnit: ContextUnit, minReviewers: number) {
  const tiered = (corroboratedUnitBound(prov, contextUnit) ?? REVIEWER_UNIT_MAX_ANGLES) > REVIEWER_UNIT_MAX_ANGLES || (prov?.dispatchUnits != null && contextUnit.tiered);
  return Math.max(tiered ? 1 : minReviewers, countFreshDispatchUnits(prov.perAngle));
}

type ProvenanceGate = Pick<GateEntry, "name" | "executionMode" | "provenance" | "contextUnitBound" | "resolvedGroups" | "baseResolvedGroups" | "basePerAngle" | "mandatoryAngles" | "anglePool">;
export interface ProvenanceRules { requireProvenance?: boolean; rejectForeignAngles?: boolean; minReviewers: number }

const RERECORD_RECOVERY = "in the worktree of the round, rerun its consolidate-fanin command with --emit-plan and --ledger-out, then its gate write-findings-log command; if the emit plan is gone, run the gate round again";

/** The refusals and warnings of one gate's recorded provenance: consistency, reviewer floor, pairing, base floors and angle coverage. The merge check and its choice of a ledger copy both read it. */
export function provenanceRefusals(gate: ProvenanceGate, { requireProvenance, rejectForeignAngles, minReviewers }: ProvenanceRules) {
  const failures: string[] = [];
  const warnings: string[] = [];
  // Opt-in provenance enforcement (gates.requireFanoutProvenance), layered on
  // top of fan-out evidence. When off (default) requireProvenance is falsy so
  // NO failure is added here. When on, a fanout_fanin ledger must record
  // INTERNALLY-CONSISTENT provenance (checked the same way the write path
  // validates it — a hand-edited or shadow ledger is re-validated here, not
  // trusted) with distinctReviewers >= the floor. Provenance is enforced ONLY
  // for fanout_fanin verdicts: a light-accepted inline verdict is already
  // scope-bounded and has no multi-reviewer provenance to record, so requiring
  // it would make the light path unmergeable.
  if (requireProvenance && gate.executionMode === "fanout_fanin") {
    const prov = gate.provenance;
    const consistencyErr = provenanceConsistencyError(prov);
    const reviewers = prov && Number.isInteger(prov.distinctReviewers) ? prov.distinctReviewers : null;
    if (consistencyErr) {
      failures.push(
        `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (${consistencyErr}); ${RERECORD_RECOVERY}; ${FANOUT_UNAVAILABLE_MESSAGE}`,
      );
    } else {
      // The floor scales with the fresh DISPATCH UNITS actually recorded
      // (one reviewer per fresh angle, but one reviewer per declared
      // GROUP of fresh angles), at minimum `minReviewers` — a ledger
      // recording more fresh dispatch units than distinct reviewers could
      // only have paired one reviewer across units.
      const freshUnitCount = countFreshDispatchUnits(prov.perAngle);
      const requiredReviewers = requiredFanoutReviewers(prov, gate.contextUnitBound, minReviewers);
      // Re-validate the per-identity pairing here too: the ledger is a
      // worktree-local file, so the read path must not trust that the
      // write-time floor produced it (a hand-crafted padded ledger can
      // satisfy the cardinality floor while one reviewer covers two
      // fresh angles/groups). gate.resolvedGroups cross-checks a claimed
      // `group` against this round's actual dispatch-group resolution
      // (mode/gate:full-aware) rather than accepting any self-attested label.
      const trustedBound = corroboratedUnitBound(prov, gate.contextUnitBound);
      const pairingErr = fanoutReviewerPairingError(prov.perAngle, gate.resolvedGroups, prov.dispatchUnits, trustedBound);
      if (reviewers === null || reviewers < requiredReviewers) {
        failures.push(
          `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (need provenance.distinctReviewers >= ${requiredReviewers}${requiredReviewers > minReviewers ? ` [max(${minReviewers}, ${freshUnitCount} fresh dispatch unit(s))]` : ""}, got ${reviewers === null ? "none" : reviewers}); ${RERECORD_RECOVERY}; ${FANOUT_UNAVAILABLE_MESSAGE}`,
        );
      } else if (pairingErr !== null) {
        const ledgerBound = resolveReviewerUnitBound(prov.unitBound);
        // The message derives from the same corroboration decision the gate used.
        const uncorroborated = trustedBound !== undefined && trustedBound !== ledgerBound
          ? `; the ledger's unit bound ${ledgerBound} is not corroborated by the gate-context artifact, so re-run the gate-context build and emit-fanout-dispatch for this head so the ledger and artifact agree (a pruned worktree also loses the artifact, and the read path reads only the default tmp root, so for a bundle relocated with --tmp-root rebuild the gate-context artifact and re-emit at the default root)`
          : "";
        failures.push(
          `${gate.name}: requireFanoutProvenance is enabled but the findings-log ledger lacks valid fan-out provenance (${pairingErr}${uncorroborated}); ${RERECORD_RECOVERY}; ${FANOUT_UNAVAILABLE_MESSAGE}`,
        );
      }
      // Base unit floor: the PR head must not lower its own reviewer count through gates.fanout.
      if (gate.baseResolvedGroups) {
        const fresh = new Set(freshAngleNames(prov.perAngle).map(baseAngleName));
        const headUnits = countUnitsWithFreshAngle(gate.resolvedGroups, fresh);
        const baseUnits = countUnitsWithFreshAngle(gate.baseResolvedGroups, fresh);
        if (headUnits < baseUnits) {
          failures.push(
            `${gate.name}: the head gates.fanout settings resolve the round's fresh angles into ${headUnits} dispatch unit(s), fewer than the ${baseUnits} dispatch unit(s) the base gates.fanout settings resolve; restore the base gates.fanout settings at the PR head, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round`,
          );
        }
        // No recorded dispatch units here: they must not admit a shared reviewer under a per-angle base.
        if (gate.basePerAngle && fanoutReviewerPairingError(prov.perAngle, gate.baseResolvedGroups) !== null) {
          failures.push(
            `${gate.name}: the base gates.fanout.mode is per-angle, but the ledger records one reviewer for two fresh angles or a fresh angle with no reviewer; restore the base gates.fanout.mode: per-angle at the PR head, then rerun the gate round (per-angle mode skips single-wave packing)`,
          );
        }
      }
    }
  }
  // Angle-coverage enforcement: independent of requireFanoutProvenance.
  // When the gate configures mandatory angles, a fanout_fanin ledger MUST
  // record internally-consistent provenance — otherwise a shadow ledger
  // that simply omits provenance would bypass mandatory-angle coverage.
  // Recorded provenance is then re-validated: perAngle must cover every
  // mandatory angle and (default) stay within the configured pool. Gates
  // without mandatory angles keep today's behavior (absent provenance adds
  // no failure; that stricter gap is requireFanoutProvenance's opt-in).
  if (gate.executionMode === "fanout_fanin") {
    const mandatoryAngles = gate.mandatoryAngles ?? [];
    const provValid = gate.provenance != null && provenanceConsistencyError(gate.provenance) === null;
    if (mandatoryAngles.length > 0 && !provValid) {
      failures.push(
        `${gate.name}: mandatory angle coverage is configured (${mandatoryAngles.join(", ")}) but the findings-log ledger records no valid fan-out provenance to verify it against; ${RERECORD_RECOVERY}; ${FANOUT_UNAVAILABLE_MESSAGE}`,
      );
    } else if (provValid) {
      const { missingMandatory, foreignAngles, foreignRefused } = angleCoverageFailures(gate.provenance.perAngle, {
        mandatoryAngles,
        pool: gate.anglePool ?? null,
        rejectForeignAngles: rejectForeignAngles ?? true,
      });
      if (missingMandatory.length > 0) {
        failures.push(
          `${gate.name}: fan-out provenance is missing mandatory angle(s): ${missingMandatory.join(", ")}; keep each missing angle enabled at the PR head and rerun the gate round with that angle in it; ${FANOUT_UNAVAILABLE_MESSAGE}`,
        );
      }
      if (foreignAngles.length > 0) {
        const message = `${gate.name}: fan-out provenance names angle(s) outside the configured pool: ${foreignAngles.join(", ")}`;
        if (foreignRefused) {
          failures.push(`${message}; ${FANOUT_UNAVAILABLE_MESSAGE}`);
        } else {
          // rejectForeignAngles: false is WARNING mode, not silence.
          warnings.push(`${message} (gates.rejectForeignAngles is false; recorded as a warning)`);
        }
      }
    }
  }
  return { failures, warnings };
}

/** The pre-merge check. `approval` runs once, and only after a clean pre_approval_gate verdict for the current head. */
export function checkPreMergeEvidence(evidence: Evidence, unresolvedThreadCount: number | null, staleRunnerCheck: { ok: boolean; failures: string[] } | null, fanoutEnforcement: FanoutEnforcement | null, { skipFanoutLedgerCheck, minReviewers, approval }: { skipFanoutLedgerCheck: boolean; minReviewers: number; approval: () => Approval }) {
  const failures: string[] = [];
  const warnings: string[] = [];
  if (!(evidence.draftGate.visible && evidence.draftGate.verdict === "clean")) {
    failures.push("missing visible clean draft_gate comment");
  } else if (evidence.draftGate.converged?.malformed) {
    failures.push("draft_gate comment carries a malformed Converged marker (expected `fixer <sha> delta sha256:<digest>`)");
  }
  const preApproval = evidence.preApprovalGateMarker;
  const preApprovalEstablished =
    preApproval.visible
    && preApproval.contractComplete
    && preApproval.verdict === "clean"
    && preApproval.headSha === evidence.currentHeadSha;
  if (!preApprovalEstablished) {
    failures.push("missing visible clean current-head pre_approval_gate comment");
  }
  // Size-budget merge gate (resolveSizeBudgetHumanApprovalRequired), consulted
  // LIVE on this authoritative pre-merge path — but only once the base
  // pre_approval_gate verdict is itself established: an absent/stale verdict
  // already fails closed above (not_established/violation), so a redundant
  // size failure would add no signal. sizeTouchesT1 is remapped to touchesT1
  // (see size-budget-merge-gate.mts's own naming note). The human approval
  // signal accepts EITHER a human APPROVED review OR a head-pinned
  // "approve merge <headSha>" or patch-id "approve merge <sha> patch-id <id>"
  // operator comment, so a solo-owner PR (which GitHub forbids from
  // self-APPROVED) is never unsatisfiable.
  if (preApprovalEstablished) {
    const reviews = Array.isArray(evidence.reviews) ? evidence.reviews : [];
    // A reviews-read failure (evidence.reviewsReadFailed) must never be
    // consumed here as "zero reviews" — an unreadable stream could hide a
    // real unresolved CHANGES_REQUESTED. Force a non-zero count so the
    // resolver below fails closed (still requires approval) regardless of
    // any comment-marker approval, without touching how a genuine zero
    // reads when reviews WERE read successfully.
    const unresolvedChangesRequestedCount = evidence.reviewsReadFailed === true
      ? Number.POSITIVE_INFINITY
      : countUnresolvedHumanChangesRequested(reviews);
    const humanApproval = approval();
    if (resolveSizeBudgetHumanApprovalRequired({
      sizeOutcome: preApproval.sizeOutcome,
      touchesT1: preApproval.sizeTouchesT1,
      humanApprovalSatisfied: humanApproval.satisfied,
      unresolvedChangesRequestedCount,
    })) {
      failures.push(
        evidence.reviewsReadFailed === true
          ? "size-budget merge gate cannot verify human approval/unresolved CHANGES_REQUESTED state for this escalated/T1 PR: PR reviews could not be read (fail closed)"
          : humanApproval.codexRecovery
            ? [
                signedSizeApprovalBlocker(unresolvedChangesRequestedCount),
                ...(unresolvedChangesRequestedCount === 0 ? [humanApproval.codexRecovery, ...humanApproval.refusals] : []),
              ].join(" ")
            : `size-budget requires a human APPROVED review OR a head-pinned "approve merge <headSha>" operator comment (or an "approve merge <sha> patch-id <patch-id>" comment matching the current diff), with zero unresolved CHANGES_REQUESTED, for this escalated/T1 PR; under Claude Code the operator answers the approval question (MERGE-ASK-APPROVAL)${humanApproval.refusals.length > 0 ? `. ${humanApproval.refusals.join(" ")}` : ""}`,
      );
    }
  }
  // Fail-closed fan-out evidence enforcement (gates.requireFanoutEvidence, ON by
  // default / opt-out). When disabled, fanoutEnforcement is
  // { required: false, gates: [] } so the `.required` guard skips this block.
  if (fanoutEnforcement && fanoutEnforcement.required) {
    for (const gate of fanoutEnforcement.gates) {
      const modeFailure = evaluateInlineFanoutMode(gate, fanoutEnforcement);
      if (modeFailure) {
        failures.push(modeFailure);
        continue;
      }
      // A stateless remote verifier (the gate-evidence CI check, or a gh-less API
      // session) never has the gitignored, machine-local tmp/gate-findings ledger
      // on disk (it lives under the main worktree's tmp/) — only the machine
      // that ran the review does. skipFanoutLedgerCheck
      // scopes enforcement down to what IS remotely verifiable from the PR's public
      // comment history: the comment-derived executionMode/inlineReason check above
      // (including the light-mode inline exception). The deeper ledger/provenance/
      // angle-coverage layer stays client-side-only (skills/docs/gate-review-sub-loop-contract.md's
      // existing "not un-forgeable" caveat covers that gap).
      if (skipFanoutLedgerCheck) {
        continue;
      }
      for (const { angle, fields, variants = [] } of gate.weakenedMandatory ?? []) {
        const variantNote = variants.length > 0 ? ` Differing name variants of ${angle}: ${variants.join(", ")}; remove each one or make it match the base definition.` : "";
        failures.push(
          `${gate.name}: base mandatory angle ${angle} differs from the base in: ${fields.join(", ")}; restore the base definition at the PR head .devloops, or align the invoking checkout's .pi/dev-loop/defaults with the base, then rerun the gate round at the new head. To change the definition of an angle that .devloops marks mandatory: true, first merge a PR that drops mandatory: true and keeps the base definition, then change the definition in a second PR. An angle that the toolchain's extension-defaults.yaml marks mandatory changes through a toolchain release.${variantNote}`,
        );
      }
      if (!gate.ledgerExists) {
        failures.push(
          `${gate.name}: requireFanoutEvidence is enabled but no findings-log ledger exists for the reviewed head (${gate.ledgerPath}); ${RERECORD_RECOVERY}`,
        );
        continue;
      }
      // The seal failure below names the cause; provenance and coverage text would point to the wrong one.
      if (gate.logEdited) continue;
      const recorded = provenanceRefusals(gate, { requireProvenance: fanoutEnforcement.requireProvenance, rejectForeignAngles: fanoutEnforcement.rejectForeignAngles, minReviewers });
      failures.push(...recorded.failures);
      warnings.push(...recorded.warnings);
    }
  }
  if (!skipFanoutLedgerCheck) failures.push(...(fanoutEnforcement?.editedLogs ?? []));
  // ADR 0089: the current-head pre_approval_gate ledger's judge act list keeps
  // the round from clean. It runs whether or not requireFanoutEvidence is on,
  // and client-side only: a stateless verifier has no ledger on disk.
  const actList = fanoutEnforcement?.actList;
  if (actList && !skipFanoutLedgerCheck) {
    if (actList.unreadable) {
      failures.push(`pre_approval_gate: findings-log ledger is unreadable or malformed (${actList.unreadable.path}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`);
    }
    if (actList.unjudged) {
      failures.push(`pre_approval_gate: judge act list unknown in ${actList.unjudged.path} (${actList.unjudged.count} finding(s) carry no judge disposition); write the ledger with --judge-verdict (GATE-COMMENT-VERDICT-VALUES)`);
    }
    if (actList.open) {
      const { path: openPath, items } = actList.open;
      failures.push(
        `pre_approval_gate: judge act list is not empty in ${openPath} (${items.length} open act item(s): ${items.map((f) => `[${f.severity}] ${f.summary}`).join("; ")}); fix each item and re-gate, or, for an item closed without a commit that the fixer did not decline, rerun the judge at this head, rewrite the ledger with --judge-verdict, and re-post the verdict; for an item the operator rejected, rerun with --operator-focus-file <path>; an operator \`defer\` does not close an item at this check, and the operator may change it to \`reject:\`; for an item the fixer declined, ask the operator for a \`reject:\` decision, record it in that file for the item's fingerprint (${items.map((f) => fingerprintFinding(f)).join(", ")}, in item order) and rerun with the flag (GATE-COMMENT-VERDICT-VALUES)`,
      );
    }
  }
  if (typeof unresolvedThreadCount === "number" && unresolvedThreadCount !== 0) {
    if (unresolvedThreadCount === -1) {
      failures.push("could not fetch review thread state from GitHub API; re-run gate evidence check when API connectivity is restored");
    } else {
      failures.push(`unresolved review threads present (${unresolvedThreadCount}); must resolve all threads before merge`);
    }
  }
  if (staleRunnerCheck && !staleRunnerCheck.ok) {
    for (const failure of staleRunnerCheck.failures) {
      failures.push(failure);
    }
  }
  return {
    ok: failures.length === 0,
    failures,
    // Additive: only present when non-empty, preserving the existing {ok, failures} shape.
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Canonical evidenceState values (single source of truth for the gate-evidence status mapping). */
export const EVIDENCE_STATE = Object.freeze({
  SATISFIED: "satisfied",
  NOT_ESTABLISHED: "not_established",
  VIOLATION: "violation",
});

// "absent" (no visible comment yet for this head) vs "bad" (a comment exists for
// this exact head but its verdict/contract is not clean) — the distinction
// evidenceState needs: absent is the normal in-progress gap (not_established),
// bad is an actual problem (violation). Head-mismatch is not a separate case
// here: summarizeGateReviewCommentMarkers already filters markers to the exact
// current head, so a marker for a stale/older head is simply invisible (absent).
function gateVerdictState({ visible, verdict, contractComplete = true }: Pick<MarkerView, "visible" | "verdict" | "contractComplete">) {
  if (!visible) return "absent";
  if (contractComplete === false) return "bad";
  return verdict === "clean" ? "clean" : "bad";
}

/**
 * Classify WHY the checkpoint-evidence pre-merge check is (un)satisfied, for
 * the gate-evidence commit-status mapping: `not_established` (evidence for
 * the current head doesn't exist yet — draft, mid-Copilot-loop, or right
 * after a fix commit before pre_approval_gate re-runs) reads as `pending`;
 * `violation` (a visible current-head comment carries a bad verdict, or
 * another pre-merge check failed) reads as `failure`; `satisfied` reads as
 * `success`. Both gates clean is a precondition for `satisfied`, not its
 * definition — a clean-gates PR can still fail on an unrelated pre-merge
 * check, which is a real problem (violation), not "waiting".
 */
export function deriveEvidenceState(evidence: Pick<Evidence, "draftGate" | "preApprovalGateMarker">, preMergeGateCheck?: { ok?: boolean } | null) {
  const draftState = gateVerdictState({ visible: evidence.draftGate.visible, verdict: evidence.draftGate.verdict });
  const preApprovalState = gateVerdictState({
    visible: evidence.preApprovalGateMarker.visible,
    verdict: evidence.preApprovalGateMarker.verdict,
    contractComplete: evidence.preApprovalGateMarker.contractComplete,
  });
  if (draftState === "bad" || preApprovalState === "bad") {
    return EVIDENCE_STATE.VIOLATION;
  }
  if (draftState === "absent" || preApprovalState === "absent") {
    return EVIDENCE_STATE.NOT_ESTABLISHED;
  }
  return preMergeGateCheck?.ok === true ? EVIDENCE_STATE.SATISFIED : EVIDENCE_STATE.VIOLATION;
}
