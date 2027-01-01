// Pure dispatch-unit helpers shared by the context writer (packing), the
// fan-out emitter (cap-split and scope naming) and the findings-log writer
// (recorded dispatch membership). Kept in one import-cycle-free module: the
// emitter imports both writers, so the writers cannot import the emitter.
import { createHash } from "node:crypto";
import { resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { gateScopePrefix } from "./_gate-names.mts";

/** One resolved reviewer unit; `group` is set after expansion. */
export interface DispatchUnit { name: string; angles: string[]; group?: string | null }

/** The set of configured fanout group names (non-empty strings only). */
export function configuredFanoutGroupNames(config: any) {
  return new Set<string>((config?.gates?.fanout?.groups ?? []).map((g: any) => g?.name).filter((n: unknown) => typeof n === "string" && n.length > 0));
}

/**
 * Collapse any run of non-alphanumeric characters to a single hyphen and trim
 * leading/trailing hyphens, so an arbitrary unit name becomes a VALID_SCOPE_RE
 * segment. Pure.
 * @param {string} value
 * @returns {string}
 */
export function sanitizeScopeSegment(value: unknown) {
  return String(value)
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

/**
 * The shared scope-segment derivation for a unit name: strip a leading
 * `group:` auto-chunk marker — otherwise the marker's `:` would sanitize to
 * its own `group-` segment and double up into `group-group-<angles>` — then
 * sanitize with sanitizeScopeSegment. The strip applies whatever the unit's
 * origin: a configured group's name is not guaranteed marker-free either
 * (e.g. a split sub-unit's base name can itself be an auto-chunk name), so
 * this never special-cases config vs auto-chunk. If the stripped result
 * sanitizes to an EMPTY string (a unit literally named `group:` or
 * `group:!!`, whose only content is the marker and/or characters
 * sanitizeScopeSegment strips), fall back to sanitizing the UNSTRIPPED name —
 * this recovers a non-empty segment for a marker-only name like `group:`, but
 * an empty or entirely-non-alphanumeric name (`""`, `undefined` coerced to
 * `""`, or e.g. `"!!"`) still sanitizes to `""` either way, so the segment is
 * NOT guaranteed non-empty. An empty segment collapses `<prefix>group-` to a
 * scope VALID_SCOPE_RE rejects — the emitter's VALID_SCOPE_RE check then
 * refuses the plan fail-closed rather than dispatching under a malformed
 * scope. Shared by dispatchUnitScope (deriving a unit's dispatch scope) and
 * splitSubUnitName (disambiguating a split sub-unit's name against configured
 * group names on exactly the string the scope uses). Pure.
 * @param {string} name a resolved unit's name (may carry the `group:` marker)
 * @returns {string}
 */
export function unitScopeSegment(name: string | null | undefined) {
  const rawName = name ?? "";
  const stripped = rawName.startsWith("group:") ? rawName.slice("group:".length) : rawName;
  const sanitizedStripped = sanitizeScopeSegment(stripped);
  return sanitizedStripped.length > 0 ? sanitizedStripped : sanitizeScopeSegment(rawName);
}

/**
 * Generate a split sub-unit's scope-distinguishing name: `${baseName}-part${n}`,
 * disambiguated against `configuredGroupNames` on their unitScopeSegment form —
 * the SAME helper dispatchUnitScope applies when deriving a multi-angle unit's
 * scope (strip a leading `group:` auto-chunk marker, then sanitize), so this
 * checks exactly the string the scope uses. Comparing raw names is not enough: a
 * separately-configured "backend_part1" group sanitizes to the SAME
 * "group-backend-part1" scope as a generated "backend-part1" sub-unit even
 * though the raw strings differ, so the collision must be caught here too —
 * while the candidate's unitScopeSegment form is itself a configured group's
 * unitScopeSegment form, append a further suffix until it is not. The
 * emitter's seenScopes guard remains the final backstop for any residual
 * collision this cannot see. Deterministic, pure.
 * @param {string} baseName configured group name being split
 * @param {number} n 1-based split index
 * @param {Set<string>} configuredGroupNames configured gates.fanout.groups names
 * @returns {string}
 */
export function splitSubUnitName(baseName: string, n: number, configuredGroupNames: Iterable<string>) {
  const configuredSegments = new Set(Array.from(configuredGroupNames, (name) => unitScopeSegment(name)));
  let candidate = `${baseName}-part${n}`;
  let bump = 0;
  while (configuredSegments.has(unitScopeSegment(candidate))) {
    bump += 1;
    candidate = `${baseName}-part${n}-x${bump}`;
  }
  return candidate;
}

/**
 * The single normalization for a unit's angle list: keep non-empty string
 * angles, trimmed. Used by both the angle-less refusal pre-check and
 * expandDispatchUnits so the fail-closed guard and the dispatch classification
 * can never disagree on a unit's angle set. Pure.
 * @param {{ angles?: unknown }} unit
 * @returns {string[]}
 */
export function normalizeUnitAngles(unit: { angles?: unknown } | null | undefined): string[] {
  return Array.isArray(unit?.angles) ? unit.angles.filter((a) => typeof a === "string" && a.trim().length > 0).map((a) => a.trim()) : [];
}

/**
 * Expand resolveFanoutGroups units into the dispatch units the emitter actually
 * seeds reviewers for: EVERY multi-angle unit — a CONFIGURED `gates.fanout.groups`
 * group or an auto-chunked leftover `group:...` bundle, resolveFanoutGroups
 * draws no distinction between the two for dispatch purposes (ADR 0048's
 * grouped-dispatch-default) — shares ONE reviewer, capped at
 * the round's recorded unit bound (`resolveReviewerUnitBound`, 5 when absent) via an ordered cap-split. Only a genuine
 * single-angle unit dispatches as a singleton. The merge guard
 * (`fanoutReviewerPairingError` in `@dev-loops/core/loop/fanout-provenance`) is the
 * fail-closed authority: it re-derives this round's base units independently
 * and honors a shared identity only within one recorded dispatch unit. Angle
 * order is preserved, nothing dropped/duplicated/merged. Every emitted unit
 * carries a `group`: the resolved unit's own name (configured or auto-chunk)
 * for a multi-angle unit (whole or split sub-unit), null for a genuine
 * singleton — this is provenance, distinct from `name` (which scopes the
 * reviewer and, for a split sub-unit, is disambiguated via splitSubUnitName).
 * `configuredGroupNames` is used only for that disambiguation (together with
 * this round's own unit names), never to classify a unit as shared vs.
 * singleton. Pure.
 * @param {{ name: string, angles: string[] }[]} units resolveFanoutGroups output
 * @param {Set<string>} configuredGroupNames configured gates.fanout.groups names
 * @param {number} [unitBound] the round's recorded unit bound; absent means 5
 * @returns {{ name: string, angles: string[], group: string|null }[]}
 */
export function expandDispatchUnits(units: DispatchUnit[] | null | undefined, configuredGroupNames: Iterable<string>, unitBound?: number): DispatchUnit[] {
  const bound = resolveReviewerUnitBound(unitBound);
  const unitList = Array.isArray(units) ? units : [];
  // Disambiguate a split sub-unit's name against every configured group name
  // AND every OTHER unit resolved this round (a configured group's name and an
  // auto-chunk bundle's stable name both key a real emitted scope this round,
  // so both are live collision candidates — not just the configured table).
  const collisionNames = new Set(configuredGroupNames);
  for (const unit of unitList) {
    if (typeof unit?.name === "string" && unit.name.length > 0) collisionNames.add(unit.name);
  }
  const hasGroup = (u: DispatchUnit) => typeof u?.group === "string" && u.group.trim().length > 0;
  const out: DispatchUnit[] = [];
  for (const unit of unitList) {
    const angles = normalizeUnitAngles(unit);
    if (angles.length > 1) {
      // A unit within the cap keeps its exact name. A unit LARGER than the cap
      // deterministically splits into ordered ≤cap sub-units, each with a
      // distinct, collision-disambiguated `<name>-part<n>` name. Every sub-unit
      // records the RESOLVED unit's own name as `group`.
      if (angles.length <= bound) {
        // An already-expanded unit (a pending sub-unit) keeps its recorded `group`.
        out.push({ name: unit.name, angles, group: hasGroup(unit) ? unit.group : unit.name });
      } else {
        for (let i = 0; i < angles.length; i += bound) {
          const chunk = angles.slice(i, i + bound);
          const n = i / bound + 1;
          out.push({ name: splitSubUnitName(unit.name, n, collisionNames), angles: chunk, group: unit.name });
        }
      }
    } else {
      // Packing gives every bin — including a one-member/one-angle bin — a
      // collision-resistant identity. Preserve it through expansion so the
      // emitter can derive the packed bin's scope from the same identity;
      // ordinary singleton units retain the historical angle-name scope.
      // An already-expanded one-angle tail keeps its recorded `group`.
      const group = hasGroup(unit) ? unit.group : null;
      for (const angle of angles) out.push({ name: isPackedUnitName(unit.name) ? unit.name : angle, angles: [angle], group });
    }
  }
  return out;
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

const PACKED_UNIT_PREFIX = "packed:sha256:";
const PACKED_UNIT_NAME_RE = /^packed:sha256:[0-9a-f]{64}$/;

export function isPackedUnitName(name: unknown) {
  return typeof name === "string" && PACKED_UNIT_NAME_RE.test(name);
}

export function packedUnitName(memberNames: Iterable<string>) {
  const canonicalMembers = JSON.stringify([...memberNames].sort());
  return `${PACKED_UNIT_PREFIX}${createHash("sha256").update(canonicalMembers, "utf8").digest("hex")}`;
}

/**
 * Pack whole base units (expandDispatchUnits output) into at most `maxUnits`
 * units of at most the recorded unit bound of angles: first-fit decreasing by
 * angle count, ties broken by unit name. A base unit is never split. EVERY
 * bin's name (including a one-member bin) is the full SHA-256 digest of its
 * canonical sorted member-name array, under a reserved `packed:sha256:`
 * marker. This gives fixed-width, collision-resistant identities across
 * arbitrary configured names without putting the unbounded member list into
 * filenames; its angles follow member order. Returns null when no packing
 * fits. Deterministic, pure.
 * @param {{ name: string, angles: string[] }[]} baseUnits
 * @param {number} maxUnits
 * @param {number} [unitBound] the round's recorded unit bound; absent means 5
 * @returns {{ name: string, angles: string[] }[]|null}
 */
export function packDispatchUnits(baseUnits: DispatchUnit[], maxUnits: number, unitBound?: number) {
  const bound = resolveReviewerUnitBound(unitBound);
  const order = baseUnits
    .map((unit) => ({ name: unit.name, angles: normalizeUnitAngles(unit) }))
    .sort((a, b) => b.angles.length - a.angles.length || byName(a, b));
  const bins: { members: DispatchUnit[]; size: number }[] = [];
  for (const unit of order) {
    if (unit.angles.length > bound) return null;
    const bin = bins.find((candidate) => candidate.size + unit.angles.length <= bound);
    if (bin) {
      bin.members.push(unit);
      bin.size += unit.angles.length;
    } else if (bins.length < maxUnits) {
      bins.push({ members: [unit], size: unit.angles.length });
    } else {
      return null;
    }
  }
  return bins.map(({ members }) => {
    const sorted = [...members].sort(byName);
    const name = packedUnitName(sorted.map((member) => member.name));
    return { name, angles: sorted.flatMap((member) => member.angles) };
  });
}

/**
 * Derive the reviewer-sentinel/prompt-layout scope for a resolved dispatch unit.
 * An ordinary singleton unit dispatches under its angle name
 * (`<gatePrefix><angle>`). A packed bin (even a one-angle bin) and every
 * multi-angle unit dispatch under `<gatePrefix>group-<segment>`, where
 * `<segment>` is unitScopeSegment(unit.name) — the leading `group:` auto-chunk
 * marker (see resolveFanoutGroups' chunk naming) is stripped BEFORE
 * sanitizing, whatever the unit's origin: a configured group's name is not
 * guaranteed marker-free either (e.g. a split sub-unit's base name can itself
 * be an auto-chunk name carrying the marker), so this never special-cases
 * "came from config" vs "auto-chunked". The scope keys the sentinel/prompt
 * layout only; the EXACT unit name is carried separately as the provenance
 * `group`. Pure.
 * @param {string} gate normalized gate id
 * @param {{ name: string, angles: string[] }} unit
 * @returns {string}
 */
export function dispatchUnitScope(gate: string, unit: { name?: string; angles?: unknown } | null | undefined) {
  const prefix = gateScopePrefix(gate);
  const angles = Array.isArray(unit?.angles) ? unit.angles : [];
  if (angles.length === 1 && !isPackedUnitName(unit?.name)) return `${prefix}${sanitizeScopeSegment(angles[0])}`;
  return `${prefix}group-${unitScopeSegment(unit?.name)}`;
}
