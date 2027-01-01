/**
 * fanout-provenance.mts — pure checks of a round's fan-out provenance: reviewer identities, dispatch units and
 * the one-scoped-reviewer-per-fresh-angle pairing. The write path and the merge-evidence read path share them.
 */

import { trimmedOrNull } from "./normalize.mts";
import { resolveReviewerUnitBound } from "./reviewer-unit-bound.mts";
import { baseAngleName } from "./finding.mts";

type DispatchGroup = { name: string; angles: string[]; group?: string | null };

/**
 * Count DISTINCT reviewer identities recorded in a `perAngle` array (identity
 * via {@link reviewerIdentity}); a bare `{angle}` contributes none. Pure.
 *
 * @param {unknown} perAngle
 * @returns {number}
 */
export function countDistinctReviewers(perAngle: unknown) {
  if (!Array.isArray(perAngle)) return 0;
  const ids = new Set();
  for (const e of perAngle) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const identity = reviewerIdentity(e);
    if (identity) ids.add(identity.id);
  }
  return ids.size;
}

/**
 * The single identity-selection rule for a perAngle entry: a non-empty
 * `reviewer` wins, else a non-empty `dispatchId`, else no identity. Returns
 * `{ id, label }` (label names the carrying field, for error messages) or null.
 * Shared by countDistinctReviewers and fanoutReviewerPairingError so the two
 * never diverge.
 *
 * @param {object} entry — a perAngle entry
 * @returns {{ id: string, label: "reviewer"|"dispatchId" }|null}
 */
function reviewerIdentity(entry: { reviewer?: unknown; dispatchId?: unknown }) {
  if (typeof entry.reviewer === "string" && entry.reviewer.trim().length > 0) {
    return { id: entry.reviewer.trim(), label: "reviewer" };
  }
  if (typeof entry.dispatchId === "string" && entry.dispatchId.trim().length > 0) {
    return { id: entry.dispatchId.trim(), label: "dispatchId" };
  }
  return null;
}

/**
 * Validate INTERNAL CONSISTENCY of a fan-out provenance object. Returns an
 * error string when malformed/self-inconsistent, else null. Shared by the write
 * path and the enforcement read path (buildPreMergeGateCheck) so both agree.
 *
 * Consistency rules (skills/docs/gate-review-sub-loop-contract.md):
 *   - `distinctReviewers` a non-negative integer.
 *   - `perAngle` an array, non-empty when `distinctReviewers > 0`.
 *   - `distinctReviewers` <= distinct reviewer identities recorded in `perAngle`.
 *
 * HONEST CAVEAT: this raises the bar but the provenance is self-reported (written
 * by the same agent whose independence it claims), so it stays forgeable by a
 * determined single agent. Un-forgeable recording is the Pi-harness bridge.
 *
 * @param {unknown} prov
 * @returns {string|null}
 */
export function provenanceConsistencyError(prov: unknown) {
  if (!prov || typeof prov !== "object" || Array.isArray(prov)) {
    return "provenance must be an object";
  }
  // Parsed JSON; each field is checked below.
  const p = (prov) as Record<string, any>;
  if (!Number.isInteger(p.distinctReviewers) || (p.distinctReviewers) < 0) {
    return "provenance.distinctReviewers must be a non-negative integer";
  }
  if (!Array.isArray(p.perAngle)) {
    return "provenance.perAngle must be an array";
  }
  const claimed = (p.distinctReviewers);
  if (claimed > 0 && p.perAngle.length === 0) {
    return "provenance.perAngle must be non-empty when distinctReviewers > 0";
  }
  const recorded = countDistinctReviewers(p.perAngle);
  if (claimed > recorded) {
    return `provenance.distinctReviewers (${claimed}) exceeds distinct recorded reviewer identities (${recorded})`;
  }
  return null;
}

/**
 * Yield `{ entry, angle, group }` for each "fresh" entry in a `perAngle` array:
 * a valid object naming a non-blank `angle` and carrying no `carriedFromHead`
 * (a carried angle's clean verdict was reused from a prior head, not reviewed
 * here). `group` is the normalized non-blank `group` string or `null`. The ONE
 * definition of "fresh" and "declared group" that {@link freshAngleNames},
 * {@link countFreshDispatchUnits}, and {@link fanoutReviewerPairingError} all
 * derive from, so the write-time floor and pairing check never drift. Pure.
 * @param {unknown} perAngle
 * @returns {Generator<{ entry: object, angle: string, group: string|null }>}
 */
function* freshEntries(perAngle: unknown) {
  if (!Array.isArray(perAngle)) return;
  for (const entry of perAngle) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.carriedFromHead === "string" && entry.carriedFromHead.trim().length > 0) continue;
    const angle = typeof entry.angle === "string" ? entry.angle.trim() : "";
    if (!angle) continue;
    const group = trimmedOrNull(entry.group);
    yield { entry, angle, group };
  }
}

/**
 * Names of DISTINCT "fresh" angles in a `perAngle` array (see
 * {@link freshEntries}). Pure.
 *
 * @param {unknown} perAngle
 * @returns {string[]}
 */
export function freshAngleNames(perAngle: unknown) {
  const angles = new Set<string>();
  for (const { angle } of freshEntries(perAngle)) angles.add(angle);
  return [...angles];
}

/**
 * Count distinct FRESH dispatch units in a `perAngle` array: a fresh angle
 * declaring a `group` counts once per DISTINCT group name (its group is one
 * reviewer's dispatch), an ungrouped fresh angle counts as its own unit. Shared
 * by the write path and the requireFanoutProvenance read path so the
 * `distinctReviewers` floor scales with what was DISPATCHED, not the angle count
 * a grouped round deliberately dispatches fewer reviewers than. Pure.
 *
 * @param {unknown} perAngle
 * @returns {number}
 */
export function countFreshDispatchUnits(perAngle: unknown) {
  const groups = new Set();
  const ungroupedAngles = new Set();
  for (const { angle, group } of freshEntries(perAngle)) {
    if (group) groups.add(group);
    else ungroupedAngles.add(angle);
  }
  return groups.size + ungroupedAngles.size;
}

/**
 * Validate the one-scoped-reviewer-per-fresh-angle contract: no two
 * FRESH angles (see {@link freshEntries}) may share one reviewer identity
 * (matching {@link countDistinctReviewers}'s rule), UNLESS every entry sharing
 * that identity declares the SAME `group` name (grouped fan-out dispatch). Two
 * fresh angles sharing a reviewer with differing or missing `group` still
 * violate; carried angles keep their prior reviewer and are exempt. Pure; shared
 * by the write path and the merge-evidence read path so both agree.
 *
 * Returns an actionable error string naming the offending angle(s) — an
 * ungrouped reviewer covering >1 fresh angle, inconsistent `group` values, or a
 * fresh angle recording no reviewer identity — or `null` when the contract holds
 * (including when there are no fresh angles).
 *
 * The recorded `group` is self-attested, so the grouped exception is only as
 * strong as the caller allows. An optional `resolvedGroups` (the round's
 * `resolveFanoutGroups` output) closes that: a shared identity is honored only
 * when every fresh angle it covers is a member of the SAME configured unit, so a
 * fabricated `group` label spanning angles the table splits apart no longer
 * passes. `resolveFanoutGroups` emits one-angle singletons for
 * `gates.fanout.mode: per-angle`, so passing its output rejects any shared
 * identity in that mode. Per ADR 0048, `gate:full` dispatches GROUPED, so a
 * shared identity within an auto-chunked unit is honored as for a configured
 * group. Omitting `resolvedGroups` keeps the permissive behavior (any one shared
 * non-null `group` accepted) for callers that don't load config.
 *
 * Membership is checked against BASE units: `resolvedGroups` cap-split in
 * order into chunks of at most the round's recorded unit bound (the emitter's own
 * cap-split). Base units do not depend on the harness concurrency clamp. An
 * optional `dispatchUnits` (the findings ledger's recorded dispatch membership,
 * copied from the context artifact's packed `fanout.groups`) replaces the base
 * units as the membership source. A malformed or empty recording, or an angle
 * recorded twice, is an error. A shared reviewer is honored only inside ONE recorded
 * unit, and that unit must be a union of whole base units with at most
 * the recorded unit bound of angles. A ledger without recorded membership falls
 * back to the base units re-derived at the CURRENT 5-angle bound: a round whose
 * units were emitted under that bound still passes, and a reviewer shared
 * across two base units fails closed. That fallback does NOT reproduce the
 * pre-change 3-angle chunking, so a pre-change ledger (no recorded membership)
 * whose shared reviewer covered a 3-angle chunk of a >5-angle group now maps to
 * two base units and is refused — such an in-flight round needs a one-time
 * re-gate under the 5-angle bound (recorded in ADR 0095 and the changelog).
 *
 * @param {unknown} perAngle
 * @param {{name: string, angles: string[]}[]|null} [resolvedGroups]
 * @param {unknown} [dispatchUnits] recorded `{ name, angles }[]` membership
 * @param {number} [unitBound] the round's recorded unit bound (the context artifact's `fanout.unitBound`); absent means 5
 * @returns {string|null}
 */
export function fanoutReviewerPairingError(perAngle: unknown, resolvedGroups: readonly DispatchGroup[] | null = null, dispatchUnits: unknown = null, unitBound: number | undefined = undefined) {
  const bound = resolveReviewerUnitBound(unitBound);
  if (!Array.isArray(perAngle)) return null;
  const baseUnits: string[][] = [];
  for (const g of Array.isArray(resolvedGroups) ? resolvedGroups : []) {
    const angles = Array.isArray(g?.angles) ? g.angles : [];
    for (let i = 0; i < angles.length; i += bound) baseUnits.push(angles.slice(i, i + bound));
  }
  const baseOf = new Map<string, number>();
  // Keyed on the BASE angle name: the ledger's perAngle vocabulary may spell an
  // angle delta-suffixed ('<angle>-delta-at-<sha>') while the recorded units and
  // the context artifact use the base spelling, and both sides must resolve to
  // the same base unit for the union check below. For non-suffixed names this is
  // the identity, so nothing changes for them.
  baseUnits.forEach((angles, index) => angles.forEach((a: string) => {
    const base = baseAngleName(a);
    if (!baseOf.has(base)) baseOf.set(base, index);
  }));
  // Recorded membership is validated whenever it is present, and membership is
  // enforced whenever resolvedGroups or dispatchUnits is supplied. An empty
  // map never skips the check: an angle absent from it fails closed.
  const useRecorded = dispatchUnits !== null && dispatchUnits !== undefined;
  const enforceMembership = useRecorded || Array.isArray(resolvedGroups);
  let configuredGroupOf = baseOf;
  if (useRecorded) {
    const shapeError = dispatchUnitsShapeError(dispatchUnits);
    if (shapeError !== null) return `fan-out provenance records invalid dispatch unit membership: ${shapeError}`;
    // Validate every recorded unit before reviewer-identity analysis. Unit
    // membership is a property of the dispatch artifact itself; distinct
    // one-angle reviewer identities must not let a split, oversized, or
    // foreign-member unit bypass this fail-closed check.
    // Both casts: dispatchUnitsShapeError above proved the shape.
    for (const unit of dispatchUnits as DispatchGroup[]) {
      const unitError = recordedUnitError(unit, baseUnits, baseOf, bound);
      if (unitError !== null) return `fan-out provenance records invalid dispatch unit membership: ${unitError}`;
    }
    configuredGroupOf = new Map();
    (dispatchUnits as DispatchGroup[]).forEach((unit, index) => unit.angles.forEach((a) => {
      const raw = a.trim();
      configuredGroupOf.set(raw, index);
      // A ledger perAngle name may be delta-suffixed ('<angle>-delta-at-<sha>')
      // while recorded units are keyed on the context's base angle name — the
      // same spelling resolveFanoutGroups grouped. Index the base form too, so a
      // shared reviewer over a delta re-review resolves to the unit its base
      // angle was dispatched in instead of failing closed; an angle whose base is
      // genuinely unrecorded still resolves to null and is refused.
      const base = baseAngleName(raw);
      if (base !== raw && !configuredGroupOf.has(base)) configuredGroupOf.set(base, index);
    }));
  }
  const freshAngles = new Set<string>();
  const anglesByIdentity = new Map<string, { angles: Set<string>; label: string; groups: Set<string | null> }>();
  const anonymousAngles: string[] = [];
  for (const { entry, angle, group } of freshEntries(perAngle)) {
    freshAngles.add(angle);
    const identity = reviewerIdentity(entry);
    if (identity) {
      if (!anglesByIdentity.has(identity.id)) anglesByIdentity.set(identity.id, { angles: new Set(), label: identity.label, groups: new Set() });
      const record = anglesByIdentity.get(identity.id)!; // set by the line above
      record.angles.add(angle);
      record.groups.add(group);
    } else {
      anonymousAngles.push(angle);
    }
  }
  const freshAngleCount = freshAngles.size;
  const distinctFreshReviewers = anglesByIdentity.size;
  // Enforce the relation itself, not its cardinality shadow: a padded ledger
  // (duplicate-angle entries) can satisfy distinctReviewers >= freshAngleCount
  // while one identity still covers two fresh angles.
  const details: string[] = [];
  for (const [id, { angles, label, groups }] of anglesByIdentity) {
    if (angles.size <= 1) continue;
    // One shared, non-null `group` across every entry is the grouped-dispatch
    // exception: a single reviewer legitimately covers its whole declared group.
    // Differing or missing `group` falls back to one-reviewer-per-angle.
    const sameGroup = groups.size === 1 && [...groups][0] !== null;
    if (!sameGroup) {
      details.push(`${label} "${id}" is recorded for fresh angles: ${[...angles].join(", ")}`);
      continue;
    }
    // resolvedGroups supplied: the claimed group is honest only when every angle
    // it covers is a member of the SAME configured group — a claimed group
    // spanning angles the table splits apart fails closed.
    if (enforceMembership) {
      const configuredGroups = new Set([...angles].map((a) => configuredGroupOf.get(a) ?? configuredGroupOf.get(baseAngleName(a)) ?? null));
      if (configuredGroups.size !== 1 || configuredGroups.has(null)) {
        details.push(`${label} "${id}" declares group "${[...groups][0]}" for fresh angles: ${[...angles].join(", ")}, but the ${useRecorded ? "recorded dispatch units" : "configured gates.fanout.groups table"} does not place all of them in one group${useRecorded ? "" : " (no recorded dispatch membership)"}`);
      }
    }
  }
  if (anonymousAngles.length > 0) {
    details.push(`fresh angle(s) with no recorded reviewer identity: ${anonymousAngles.join(", ")}`);
  }
  if (details.length === 0) return null;
  return `fan-out provenance violates the one-scoped-reviewer-per-angle contract (${distinctFreshReviewers} distinct reviewer(s) for ${freshAngleCount} fresh angle(s)): ${details.join("; ")} — use executionMode inline_single_agent + --inline-reason for a sanctioned single-reviewer run`;
}

/**
 * Shape check for recorded dispatch membership: a non-empty array of `{ name, angles }`
 * with a non-empty name, non-empty angle names, and no angle recorded in two
 * units. Returns an error string or null. Pure.
 * @param {unknown} dispatchUnits
 * @returns {string|null}
 */
function dispatchUnitsShapeError(dispatchUnits: unknown) {
  if (!Array.isArray(dispatchUnits)) return "dispatchUnits must be an array";
  if (dispatchUnits.length === 0) return "dispatchUnits is empty, so it records no unit for any fresh angle";
  const seen = new Set();
  for (const unit of dispatchUnits) {
    const name = typeof unit?.name === "string" ? unit.name.trim() : "";
    const angles = Array.isArray(unit?.angles) ? unit.angles.map((a: unknown) => (typeof a === "string" ? a.trim() : "")) : [];
    if (!name || angles.length === 0 || angles.some((a: string) => !a)) return "every dispatch unit needs a non-empty name and non-empty angle names";
    for (const angle of angles) {
      if (seen.has(angle)) return `angle "${angle}" is recorded in more than one dispatch unit`;
      seen.add(angle);
    }
  }
  return null;
}

/**
 * A recorded unit is legitimate only when it holds at most
 * the recorded unit bound of angles and is exactly a union of whole re-derived
 * base units. Every recorded angle must belong to a re-derived base unit.
 * Returns an error string or null. Pure.
 * @param {{ name: string, angles: string[] }} unit shape-checked recorded unit
 * @param {string[][]} baseUnits
 * @param {Map<string, number>} baseOf angle -> base unit index
 * @returns {string|null}
 */
function recordedUnitError(unit: DispatchGroup, baseUnits: string[][], baseOf: Map<string, number>, bound: number) {
  const angles = unit.angles.map((a) => a.trim());
  if (angles.length > bound) return `unit "${unit.name}" holds ${angles.length} angles, above the ${bound}-angle unit bound; re-run the round's gate-context build and emit-fanout-dispatch for this head to regroup and record its bound`;
  // Base-name comparison on both sides: a recorded unit keyed on base angle
  // names is still a union of whole base units when the base units themselves
  // were derived from a delta-suffixed ledger spelling (and vice versa).
  const members = new Set(angles.map((a) => baseAngleName(a)));
  const unknown = angles.find((a) => !baseOf.has(baseAngleName(a)));
  if (unknown !== undefined) return `unit "${unit.name}" contains angle "${unknown}" that is not a member of any re-derived base unit`;
  const bases = new Set(angles.map((a) => baseOf.get(baseAngleName(a))));
  for (const index of bases) {
    // `index!`: every angle passed the `baseOf.has` check above.
    if (!baseUnits[index!].every((a) => members.has(baseAngleName(a)))) return `unit "${unit.name}" is not a union of whole base units: it splits base unit ${baseUnits[index!].join("+")}; re-run resolve-angle-carry-forward.mjs with --rerun-angle for each carried angle of that base unit, then write-gate-context.mjs and a full emit-fanout-dispatch.mjs at this head to regroup (GATE-EXEC-NO-DEAD-END)`;
  }
  return null;
}
