/**
 * gate-fanin.mjs — pure fan-in consolidation + cap/batch planning for the
 * gate-review fork sub-loop.
 *
 * PURE: no I/O, never spawns agents. It consolidates the per-angle findings
 * artifacts the fan-out produced, decides the gate verdict, plans the
 * parallel/sequential batching, and maps consolidated findings into the
 * `--findings` JSON shape understood by
 * scripts/github/write-gate-findings-log.mjs.
 *
 * Per-angle review artifact shape (produced by the scoped `review` agent):
 *   {
 *     angle: string,
 *     verdict: "clean" | "findings_present",
 *     headSha: string,   // reviewed head; consolidate-fanin --head-sha enforces it
 *     findings: [{ severity, file?, line?, summary, recommendation?, failingCase?, defectKey? }]
 *   }
 *
 * Severity vocabulary (owned here; consumers import SEVERITY_ORDER /
 * VALID_SEVERITIES / normalizeSeverity):
 *   "high" | "medium" | "low" (defects) | "question" | "nit" (non-defects)
 * Severity is the reviewer's advisory weight. Deferral is a DISPOSITION
 * (fan-in leaves every finding unjudged; only a judge `defer` defers a
 * finding), never a severity; pre-rename spellings are accepted on read and normalized (see
 * LEGACY_SEVERITY_ALIASES / normalizeSeverity). A question never blocks: a judge act
 * on a question cluster stands as defer (issue 3723); a nit is never deferred
 * (the judge disposes it act or reject).
 */

import { scheduleParallelWaves } from "./queue-parallel.mjs";
import { trimmedOrNull } from "./normalize.mjs";
import { clusterFindings } from "./finding-cluster.mjs";
import { resolveReviewerUnitBound } from "./reviewer-unit-bound.mjs";
import { isSecurityAngle } from "./fixer-disposition.mjs";

/**
 * Schedule fan-out dispatch units into bounded-concurrency waves: each wave
 * holds at most `maxConcurrent` units, dispatched wave-by-wave (await a free
 * slot before the next) instead of fire-all-then-retry. Replaces the unbounded
 * concurrent fan-out that 429-stormed multi-angle gate rounds.
 *
 * Pure and deterministic: same input yields the same wave plan (stable order),
 * so a reviewer's recorded wave plan is byte-stable across fresh spawns for the
 * same head+config.
 *
 * @param {{ name: string, angles: string[] }[]} dispatchGroups — `resolveFanoutGroups` output
 * @param {number} [maxConcurrent] — `gates.fanout.maxConcurrent` (default 5, min 1)
 * @returns {{ name: string, angles: string[] }[][]} waves of dispatch units (at most `maxConcurrent` per wave)
 */
export function scheduleFanoutWaves(dispatchGroups, maxConcurrent = 5) {
  const groups = Array.isArray(dispatchGroups) ? dispatchGroups : [];
  const cap = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 5;
  if (groups.length === 0) return [];
  return scheduleParallelWaves(groups, cap);
}

/**
 * Adaptive concurrency backoff: halve the active batch before escalating to
 * foreground one-at-a-time fallback. A transient dispatch failure is first
 * retried on the SAME unit (idempotent single-write artifact); concurrency
 * drops ONLY after that unit's retries are exhausted. This "retry the unit
 * before reducing concurrency" ordering is owned by
 * GATE-EXEC-DISPATCH-RETRY-BACKOFF in
 * skills/docs/gate-review-sub-loop-contract.md. Pure; never returns 0 (a backoff
 * from 1 stays 1 → foreground fallback owns that path).
 * @param {number} maxConcurrent
 * @returns {number}
 */
export function backoffMaxConcurrent(maxConcurrent) {
  const cap = Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : 5;
  return Math.max(1, Math.floor(cap / 2));
}

/** 30s/60s/120s same-unit retry schedule (`GATE-EXEC-DISPATCH-RETRY-BACKOFF`). */
const DISPATCH_RETRY_BACKOFF_SCHEDULE_MS = Object.freeze([30_000, 60_000, 120_000]);

/**
 * True when `errorClass` names a transient provider error (429 rate-limit or
 * any 5xx), the class `GATE-EXEC-DISPATCH-RETRY-BACKOFF` retries — as opposed
 * to a hard 4xx (e.g. `402`), which never is.
 * @param {string|number} errorClass
 * @returns {boolean}
 */
function isTransientDispatchErrorClass(errorClass) {
  const s = String(errorClass ?? "").trim();
  return s === "429" || /^5\d\d$/.test(s) || s.toLowerCase() === "5xx";
}

/**
 * Pure retry-decision policy for `GATE-EXEC-DISPATCH-RETRY-BACKOFF`: whether a
 * failed dispatch retries the SAME unit, and when a batch reduction is due.
 *
 * A transient failure (429 / 5xx) always retries — the round is never aborted
 * on a transient error, safe because a retry overwrites the same idempotent
 * per-angle findings artifact path (`GATE-EXEC-COLLECTABLE-DISPATCH`), never
 * minting a second one. `delayMs` follows the 30s/60s/120s schedule (holding
 * at 120s past the 3rd attempt); `reduceConcurrency` flips true starting at
 * the 3rd exhausted attempt (`attempt` index 2), signaling the caller to halve
 * the active batch via `backoffMaxConcurrent` — this function only signals
 * WHEN, the halving itself stays `backoffMaxConcurrent`'s job.
 *
 * A hard 4xx (e.g. `402 Insufficient Balance`) is never transient: it escalates
 * to the supervisor/operator immediately instead of retrying into the same wall.
 *
 * @param {number} attempt — 0-based count of prior failed attempts on this unit
 * @param {string|number} errorClass — e.g. `"429"`, `"500"`, `"5xx"`, `"402"`
 * @returns {{ retry: true, delayMs: number, reduceConcurrency: boolean } | { retry: false, escalate: true }}
 */
export function planDispatchRetry(attempt, errorClass) {
  if (!isTransientDispatchErrorClass(errorClass)) {
    return { retry: false, escalate: true };
  }
  const n = Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
  const lastIndex = DISPATCH_RETRY_BACKOFF_SCHEDULE_MS.length - 1;
  const delayMs = DISPATCH_RETRY_BACKOFF_SCHEDULE_MS[Math.min(n, lastIndex)];
  return { retry: true, delayMs, reduceConcurrency: n >= lastIndex };
}

/**
 * Reviewer-budget preflight for a gate fan-out.
 *
 * Derives how many reviewers the round needs (one per dispatch unit) and
 * compares against the harness's remaining budget. On a PROVEN shortfall it
 * reports the shortfall BEFORE any reviewer spawns; the shortfall is a recorded,
 * resumable state (completed per-angle artifacts stay valid, so a later session
 * resumes rather than restarts). A shortfall NEVER downgrades a required gate to
 * `inline_single_agent` and NEVER produces a clean verdict.
 *
 * Pure. `availableReviewers` null = harness exposes no budget → no shortfall
 * provable → preflight proceeds; it blocks only on a proven shortfall. The
 * returned `verdict` and `executionMode` are ALWAYS null: a shortfall is not a
 * verdict, and it fails closed at merge rather than yielding a clean/inline one.
 *
 * @param {{ name: string, angles: string[] }[]} dispatchGroups — cap-split dispatch units (`expandDispatchUnits` of `resolveFanoutGroups` output: fresh angles + re-verifications); carried angles are stripped per angle from each unit and an emptied unit is dropped
 * @param {number|null} [availableReviewers] — harness remaining reviewer budget; null/non-finite = unknown/unexposed
 * @param {{ completedAngles?: Iterable<string>, carriedAngles?: Iterable<string> }} [options] — angle names
 *   already resolved for THIS head: `completedAngles` have a terminal (clean or findings_present) per-angle artifact stamped for it,
 *   `carriedAngles` are proven carried forward from a prior clean head (that carry-forward runs AFTER this
 *   preflight, so a head-bump re-gate must feed its result back in). A unit whose angles are ALL
 *   complete-or-carried is excluded from the required count and `pendingGroups`; a carried angle in a
 *   mixed unit is stripped from it, so a later session dispatches only unresolved angles. Membership is matched trim+lowercase (mirrors consolidate-fanin.mjs's
 *   carried-key normalization) so a case difference still excludes the right group.
 * @returns {{ ok: boolean, dispatch: boolean, requiredReviewers: number, availableReviewers: number|null, shortfall: number|null, reason: string, verdict: null, executionMode: null, pendingGroups: { name: string, angles: string[] }[], skippedGroups: { name: string, angles: string[] }[], completedAngles: string[], carriedAngles: string[] }}
 */
export function reviewerBudgetPreflight(dispatchGroups, availableReviewers, { completedAngles, carriedAngles, unitBound } = {}) {
  const groups = Array.isArray(dispatchGroups) ? dispatchGroups : [];
  const toSet = (iterable) =>
    new Set(Array.isArray(iterable) ? iterable : iterable == null ? [] : [...iterable]);
  const completedSet = toSet(completedAngles);
  const carriedSet = toSet(carriedAngles);
  // A group already RESOLVED for this round — every angle either clean-stamped
  // for this head or proven carried forward — needs no reviewer and drops from
  // the required count and the pending plan (the conductor dispatches only
  // `pendingGroups`). Membership is matched trim+lowercase (`normalizeAngleKey`),
  // the same normalization consolidate-fanin.mjs applies to its carried keys, so
  // a case difference still excludes the group instead of leaving it and its
  // exempted sibling silently disagreeing.
  const normalizeAngleKey = (a) => String(a).trim().toLowerCase();
  const completedKeys = new Set([...completedSet].map(normalizeAngleKey));
  const carriedKeys = new Set([...carriedSet].map(normalizeAngleKey));
  const groupIsComplete = (g) =>
    Array.isArray(g?.angles) &&
    g.angles.length > 0 &&
    g.angles.every((a) => {
      const key = normalizeAngleKey(a);
      return completedKeys.has(key) || carriedKeys.has(key);
    });
  // GATE-EXEC-ANGLE-CARRY-FORWARD (issue 2511): a carried angle is stripped
  // per angle from every pending unit, so a mixed unit dispatches only its
  // uncarried angles. Callers pass cap-split dispatch units, so each stripped
  // unit stays a subset of one recorded unit. A one-angle unit keeps a shared
  // `group` only as the tail of a full-cap same-group sibling (the ledger
  // writer's rule); otherwise it drops it. `skippedGroups` holds the whole
  // complete units and the recorded plan keeps full membership.
  const stripped = groups
    .filter((g) => !groupIsComplete(g))
    .map((g) => (g.angles.some((a) => carriedKeys.has(normalizeAngleKey(a)))
      ? { ...g, angles: g.angles.filter((a) => !carriedKeys.has(normalizeAngleKey(a))) }
      : g));
  const pendingGroups = stripped.map((g, i) => {
    const prev = stripped[i - 1];
    const validTail = prev?.angles.length === resolveReviewerUnitBound(unitBound) && prev.group === g.group;
    return g.angles.length === 1 && typeof g.group === "string" && !validTail ? { ...g, group: null } : g;
  });
  const skippedGroups = groups.filter((g) => groupIsComplete(g));
  // One reviewer per dispatch unit: a group of N angles is one reviewer's
  // scoped dispatch, so the reviewer count is the pending dispatch-unit count,
  // not the raw angle count.
  const requiredReviewers = pendingGroups.length;
  const verdict = null;
  const executionMode = null;
  const resume = { pendingGroups, skippedGroups, completedAngles: [...completedSet], carriedAngles: [...carriedSet] };
  if (typeof availableReviewers !== "number" || !Number.isFinite(availableReviewers)) {
    return { ok: true, dispatch: true, requiredReviewers, availableReviewers: null, shortfall: null, reason: "budget_unknown", verdict, executionMode, ...resume };
  }
  // A negative/over-spent budget clamps to 0; a fractional budget truncates.
  const available = Math.max(0, Math.trunc(availableReviewers));
  if (requiredReviewers === 0) {
    return { ok: true, dispatch: true, requiredReviewers: 0, availableReviewers: available, shortfall: null, reason: "no_reviewers_needed", verdict, executionMode, ...resume };
  }
  if (available >= requiredReviewers) {
    return { ok: true, dispatch: true, requiredReviewers, availableReviewers: available, shortfall: null, reason: "budget_sufficient", verdict, executionMode, ...resume };
  }
  return {
    ok: false,
    dispatch: false,
    requiredReviewers,
    availableReviewers: available,
    shortfall: requiredReviewers - available,
    reason: "budget_shortfall",
    verdict,
    executionMode,
    ...resume,
  };
}

// Exported as the single ordered copy of the severity vocabulary so consumers
// (consolidate-fanin.mjs, upsert-checkpoint-verdict.mjs) rank against it rather
// than each re-listing — ORDER is part of the contract, not just membership.
// Ranked by gate-close urgency: "question" sits right after "high"; it never blocks a round (issue 3723:
// an act on a question cluster stands as defer). "nit" trails last: it is never deferred (the judge disposes it act or reject).
export const SEVERITY_ORDER = Object.freeze(["high", "question", "medium", "low", "nit"]);

/** The next step each blocked-by cause without findings names in the derived next action and in the fixer refusal (GATE-COMMENT-BLOCKED-BY). */
export const BLOCKED_BY_OPERATOR_STEPS = Object.freeze({ unticked_checkboxes: "rerun the pre_approval_gate at the current head so the acceptance-criteria and pr-checklist reviewers assess each unticked row", size_budget: "approve the merge at this head for a size escalate, or fix the size evidence for a size block", ci: "wait_for_ci while CI is pending, or take the ci_red fixer route (fix_ci_failure) while CI fails" });

// A reviewer's optional `defectKey`: the rule ID or AC row label the finding
// violates. Fan-in drops a non-matching value; the ledger writer rejects one.
export const DEFECT_KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export function isValidDefectKey(value) {
  return typeof value === "string" && DEFECT_KEY_RE.test(value);
}

// The non-defect subset of SEVERITY_ORDER: a "question" is deferred to the operator
// (issue 3723) and a "nit" never blocks regardless of any gate's blockCleanOnFindingSeverities;
// neither belongs in a defect-only blocking vocabulary. The single source for that
// partition, so a consumer derives "defect severities" as SEVERITY_ORDER minus
// this set. Object.freeze on a Set locks only its OWN properties, not the
// add/delete that mutate its collection; it is applied for consistency with the
// other frozen exports and does stop a stray own property on the Set object.
export const NON_DEFECT_SEVERITIES = Object.freeze(new Set(["question", "nit"]));

// Marker gate name → gates.<key> config key. Owned here so every caller of
// resolveFanoutGroups maps the same way; passing the marker name verbatim
// resolves no groups and silently downgrades pairing enforcement.
export const GATE_CONFIG_KEY = Object.freeze({ draft_gate: "draft", pre_approval_gate: "preApproval" });

/**
 * Resolve the config section whose ANGLE CATALOG (pool order) a gate's
 * dispatch resolved against, so every write/read-side pairing re-derivation
 * orders angles exactly as the emitter did before `resolveFanoutGroups`
 * auto-chunks them.
 *
 * The two lifecycle gates map through {@link GATE_CONFIG_KEY}. The standalone
 * `review` gate has no config section of its own: its dispatch resolves the
 * DRAFT catalog (write-gate-context.mjs maps review → draft for its
 * scope/fanout/catalog lookups), so its ledger re-derivation must use the same
 * key — otherwise the re-derived auto-chunk boundaries differ from the emitted
 * ones and a legitimate shared auto-chunk reviewer is refused by
 * `fanoutReviewerPairingError` ("is not a union of whole base units" /
 * "does not place all of them in one group"). An unrecognized gate falls back
 * to its own name, preserving the pre-existing `GATE_CONFIG_KEY[gate] ?? gate`
 * read/write behavior.
 *
 * @param {string} gate marker gate name (`draft_gate` | `pre_approval_gate` | `review`)
 * @returns {string}
 */
export function resolveGateAngleCatalogKey(gate) {
  return gate === "review" ? "draft" : GATE_CONFIG_KEY[gate] ?? gate;
}
export const VALID_SEVERITIES = Object.freeze(new Set(SEVERITY_ORDER));

// Pre-rename spellings. Old ledgers, markers, and configs still carry them;
// every read boundary normalizes through this map. This is a read-side
// normalizer, not a write-side enforcement boundary: buildFindingMarker emits
// whatever severity string it is given verbatim, so a legacy-spelled marker
// built directly still parses correctly via normalizeSeverity on read.
export const LEGACY_SEVERITY_ALIASES = Object.freeze({
  "must-fix": "high",
  "worth-fixing-now": "medium",
  "nice-to-have": "low",
  defer: "low",
});

/**
 * Map a legacy severity spelling to its canonical name; unknown values pass
 * through trimmed (the caller's validation still rejects them), a non-string
 * unchanged. Trims BEFORE the alias lookup so every call site agrees on the
 * same value for a whitespace-varied input. Deliberately case-SENSITIVE: every
 * sanctioned writer emits lowercase, so a forged mixed-case value (e.g. "NIT")
 * must fail VALID_SEVERITIES validation and dangle fail-closed rather than be
 * silently coerced into a real severity that then auto-defers.
 * @param {unknown} severity
 * @returns {unknown}
 */
export function normalizeSeverity(severity) {
  if (typeof severity !== "string") return severity;
  const normalized = severity.trim();
  return Object.hasOwn(LEGACY_SEVERITY_ALIASES, normalized) ? LEGACY_SEVERITY_ALIASES[normalized] : normalized;
}

/**
 * Map a (possibly legacy-spelled/untrimmed) severity to its SEVERITY_ORDER
 * index — the one rank rule every sort/ordering consumer shares. An
 * unrecognized severity ranks LAST (`SEVERITY_ORDER.length`, never -1) so it
 * sorts after every known severity instead of floating above "high".
 * @param {unknown} severity
 * @returns {number}
 */
export function severityRank(severity) {
  const idx = SEVERITY_ORDER.indexOf(/** @type {string} */ (normalizeSeverity(severity)));
  return idx === -1 ? SEVERITY_ORDER.length : idx;
}

/**
 * A zero-initialized severity→count map, one key per SEVERITY_ORDER entry in
 * order. Single source so a severity added to SEVERITY_ORDER is zero-initialized
 * everywhere at once.
 * @returns {Record<string, number>}
 */
export function zeroSeverityCounts() {
  return Object.fromEntries(SEVERITY_ORDER.map((s) => [s, 0]));
}

/**
 * Tally `findings` by normalized severity into a {@link zeroSeverityCounts}
 * map. A finding whose normalized severity is not a SEVERITY_ORDER member is
 * excluded (defensive floor; consolidateFanin validates before this runs). NOT
 * nullish-tolerant: a nullish `findings` or a nullish entry throws — fail-loud
 * rather than a silently wrong all-zero tally.
 * @param {Iterable<{severity: unknown}>} findings
 * @returns {Record<string, number>}
 */
export function tallySeverities(findings) {
  const counts = zeroSeverityCounts();
  for (const f of findings) {
    const severity = /** @type {string} */ (normalizeSeverity(f.severity));
    if (Object.hasOwn(counts, severity)) counts[severity] += 1;
  }
  return counts;
}

/**
 * Merge a severity→count map's legacy-spelled keys into their canonical keys
 * (summing) so CLI and programmatic callers share one merge rule. Values pass
 * through unvalidated.
 * @param {Record<string, number>} counts
 * @returns {Record<string, number>} null-prototype object with canonical keys
 */
export function normalizeSeverityCounts(counts) {
  const normalized = Object.create(null);
  for (const [key, value] of Object.entries(counts)) {
    const canonicalKey = /** @type {string} */ (normalizeSeverity(key));
    normalized[canonicalKey] = (normalized[canonicalKey] ?? 0) + value;
  }
  return normalized;
}

/**
 * Resolve a finding's file path from either shape the floor accepts: `file`
 * (singular string) or `files[0]` (array shape). The value is TRIMMED and a
 * whitespace-only `file` is treated as ABSENT (falls back to `files[0]`), so the
 * path matches the trimmed commentable-line keys and is a valid GitHub
 * review-comment `path`. Returns `undefined` when neither shape names a
 * non-blank string path.
 * @param {{ file?: unknown, files?: unknown }} finding
 * @returns {string|undefined}
 */
export function resolveFindingFile(finding) {
  if (typeof finding?.file === "string" && finding.file.trim().length > 0) return finding.file.trim();
  if (Array.isArray(finding?.files) && typeof finding.files[0] === "string" && finding.files[0].trim().length > 0) {
    return finding.files[0].trim();
  }
  return undefined;
}

/**
 * A finding is LOCATABLE-SHAPED when it names a real file (via
 * {@link resolveFindingFile}) and a positive-integer `line`. NECESSARY but not
 * SUFFICIENT for a thread-locatable finding: `isLocatableFinding`
 * (scripts/github/_gate-finding-surface.mjs) additionally requires the file:line
 * to fall inside the reviewed diff, which only that caller can check.
 * @param {{ file?: unknown, files?: unknown, line?: unknown }} finding
 * @returns {boolean}
 */
export function hasLocatableShape(finding) {
  const file = resolveFindingFile(finding);
  return typeof file === "string" && file.trim().length > 0
    && Number.isInteger(finding?.line) && /** @type {number} */ (finding.line) >= 1;
}

const VALID_VERDICTS = new Set(["clean", "findings_present"]);

/**
 * Canonical fail-closed signal for when a child/agent cannot perform real
 * parallel fan-out. The flow MUST fail closed with this message and route the
 * gate review to the conductor rather than silently degrading to a single-agent
 * inline review. Contract: skills/docs/gate-review-sub-loop-contract.md.
 */
export const FANOUT_UNAVAILABLE_MESSAGE = "fan-out unavailable — route to conductor";

/**
 * Build a fail-closed Error carrying the route-to-conductor signal. Callers
 * throw it (or check `.routeToConductor === true`) when real fan-out cannot be
 * performed. `detail` is appended for diagnostics; the matchable prefix is
 * always {@link FANOUT_UNAVAILABLE_MESSAGE}.
 *
 * @param {string} [detail] — optional diagnostic suffix
 * @returns {Error & { routeToConductor: true, code: "FANOUT_UNAVAILABLE" }}
 */
export function fanoutUnavailableError(detail) {
  const suffix = typeof detail === "string" && detail.trim().length > 0 ? ` (${detail.trim()})` : "";
  const error = new Error(`${FANOUT_UNAVAILABLE_MESSAGE}${suffix}`);
  return Object.assign(error, { routeToConductor: /** @type {const} */ (true), code: /** @type {const} */ ("FANOUT_UNAVAILABLE") });
}

/**
 * Count DISTINCT reviewer identities recorded in a `perAngle` array (identity
 * via {@link reviewerIdentity}); a bare `{angle}` contributes none. Pure.
 *
 * @param {unknown} perAngle
 * @returns {number}
 */
export function countDistinctReviewers(perAngle) {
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
function reviewerIdentity(entry) {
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
export function provenanceConsistencyError(prov) {
  if (!prov || typeof prov !== "object" || Array.isArray(prov)) {
    return "provenance must be an object";
  }
  const p = /** @type {Record<string, unknown>} */ (prov);
  if (!Number.isInteger(p.distinctReviewers) || /** @type {number} */ (p.distinctReviewers) < 0) {
    return "provenance.distinctReviewers must be a non-negative integer";
  }
  if (!Array.isArray(p.perAngle)) {
    return "provenance.perAngle must be an array";
  }
  const claimed = /** @type {number} */ (p.distinctReviewers);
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
function* freshEntries(perAngle) {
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
export function freshAngleNames(perAngle) {
  const angles = new Set();
  for (const { angle } of freshEntries(perAngle)) angles.add(angle);
  return [...angles];
}

/**
 * BASE names of DISTINCT angles in a `perAngle` array, fresh AND carried. This
 * is the angle set to pass to `resolveFanoutGroups` when a caller re-derives the
 * round's dispatch units for {@link fanoutReviewerPairingError}: dispatch
 * chunks the full resolved angle set (recorded unit membership stays whole; the dispatched unit drops
 * carried angles), so re-deriving from fresh angles alone can shift the auto-chunk
 * boundaries and reject an honest shared reviewer.
 *
 * Auto-chunk boundaries follow input order, so a re-deriving caller passes
 * `catalogOrder` (the gate's resolved angle pool, the order dispatch resolves
 * angles in). The result then follows that order, with angles outside it last
 * in lexicographic order, and never depends on ledger order. Pure.
 *
 * `catalogOrder` is required: the ledger-order mode this helper was introduced
 * to eliminate is not a supported shape, so every caller passes the gate's
 * resolved pool and the result is always catalog-ordered.
 *
 * @param {unknown} perAngle
 * @param {string[]} catalogOrder
 * @returns {string[]}
 */
export function ledgerAngleNames(perAngle, catalogOrder) {
  if (!Array.isArray(perAngle)) return [];
  const angles = new Set();
  for (const entry of perAngle) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const angle = typeof entry.angle === "string" ? entry.angle.trim() : "";
    if (angle) angles.add(baseAngleName(angle));
  }
  return orderAnglesByCatalog([...angles], catalogOrder);
}

/**
 * Sort angle names into `catalogOrder`, with names outside it last in
 * lexicographic order. The dispatch plan and the pairing re-derivation both
 * order angles this way before `resolveFanoutGroups`, so auto-chunk
 * boundaries never depend on caller or ledger order. Returns a new array. Pure.
 *
 * @param {string[]} angles
 * @param {string[]} catalogOrder
 * @returns {string[]}
 */
export function orderAnglesByCatalog(angles, catalogOrder) {
  const rank = new Map();
  (Array.isArray(catalogOrder) ? catalogOrder : []).forEach((angle, index) => { if (!rank.has(angle)) rank.set(angle, index); });
  const rankOf = (angle) => rank.get(angle) ?? Number.MAX_SAFE_INTEGER;
  return [...angles].sort((a, b) => rankOf(a) - rankOf(b) || (a < b ? -1 : a > b ? 1 : 0));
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
export function countFreshDispatchUnits(perAngle) {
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
export function fanoutReviewerPairingError(perAngle, resolvedGroups = null, dispatchUnits = null, unitBound = undefined) {
  const bound = resolveReviewerUnitBound(unitBound);
  if (!Array.isArray(perAngle)) return null;
  const baseUnits = [];
  for (const g of Array.isArray(resolvedGroups) ? resolvedGroups : []) {
    const angles = Array.isArray(g?.angles) ? g.angles : [];
    for (let i = 0; i < angles.length; i += bound) baseUnits.push(angles.slice(i, i + bound));
  }
  const baseOf = new Map();
  // Keyed on the BASE angle name: the ledger's perAngle vocabulary may spell an
  // angle delta-suffixed ('<angle>-delta-at-<sha>') while the recorded units and
  // the context artifact use the base spelling, and both sides must resolve to
  // the same base unit for the union check below. For non-suffixed names this is
  // the identity, so nothing changes for them.
  baseUnits.forEach((angles, index) => angles.forEach((a) => {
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
    for (const unit of dispatchUnits) {
      const unitError = recordedUnitError(unit, baseUnits, baseOf, bound);
      if (unitError !== null) return `fan-out provenance records invalid dispatch unit membership: ${unitError}`;
    }
    configuredGroupOf = new Map();
    dispatchUnits.forEach((unit, index) => unit.angles.forEach((a) => {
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
  const freshAngles = new Set();
  const anglesByIdentity = new Map();
  const anonymousAngles = [];
  for (const { entry, angle, group } of freshEntries(perAngle)) {
    freshAngles.add(angle);
    const identity = reviewerIdentity(entry);
    if (identity) {
      if (!anglesByIdentity.has(identity.id)) anglesByIdentity.set(identity.id, { angles: new Set(), label: identity.label, groups: new Set() });
      const record = anglesByIdentity.get(identity.id);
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
  const details = [];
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
function dispatchUnitsShapeError(dispatchUnits) {
  if (!Array.isArray(dispatchUnits)) return "dispatchUnits must be an array";
  if (dispatchUnits.length === 0) return "dispatchUnits is empty, so it records no unit for any fresh angle";
  const seen = new Set();
  for (const unit of dispatchUnits) {
    const name = typeof unit?.name === "string" ? unit.name.trim() : "";
    const angles = Array.isArray(unit?.angles) ? unit.angles.map((a) => (typeof a === "string" ? a.trim() : "")) : [];
    if (!name || angles.length === 0 || angles.some((a) => !a)) return "every dispatch unit needs a non-empty name and non-empty angle names";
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
function recordedUnitError(unit, baseUnits, baseOf, bound) {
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
    if (!baseUnits[index].every((a) => members.has(baseAngleName(a)))) return `unit "${unit.name}" is not a union of whole base units: it splits base unit ${baseUnits[index].join("+")}; re-run resolve-angle-carry-forward.mjs with --rerun-angle for each carried angle of that base unit, then write-gate-context.mjs and a full emit-fanout-dispatch.mjs at this head to regroup (GATE-EXEC-NO-DEAD-END)`;
  }
  return null;
}

/**
 * Base angle name for a delta-suffixed re-review entry (`<angle>-delta-at-...`):
 * a re-review scoped to only the current head's delta still counts toward its
 * base angle for both mandatory-angle coverage and pool-membership checks.
 *
 * @param {string} angle
 * @returns {string}
 */
export function baseAngleName(angle) {
  return angle.replace(/-delta-at-.+$/, "");
}

// Matched base+lowercase (per-angle artifacts are independently authored, so a case difference
// must not read as missing); the one rule of both coverage checks (checkFanoutAngleCoverage and checkResolvedAngleEvidence).
const normalizeAngleBase = (a) => baseAngleName(String(a)).toLowerCase();

/**
 * Validate a recorded fan-out angle list against a gate's angle contract: every
 * mandatory angle must be represented, and — when a pool is supplied — every
 * recorded angle must be a member of it or of {@link FANIN_SYNTHETIC_ANGLES}
 * (delta-suffixed angles count toward their {@link baseAngleName}). Pure; shared
 * by the write path and the merge-evidence read path so all enforce identically.
 *
 * @param {unknown} recordedAngles — array of `{ angle: string, ... }` entries
 * @param {object} [gateAngleContract]
 * @param {string[]} [gateAngleContract.mandatoryAngles] — angles that must always be represented
 * @param {string[]|null} [gateAngleContract.pool] — configured angle pool; null/omitted/empty skips the foreign-angle check; {@link FANIN_SYNTHETIC_ANGLES} are unioned in first
 * @returns {{ missingMandatory: string[], foreignAngles: string[] }}
 */
export function checkFanoutAngleCoverage(recordedAngles, { mandatoryAngles = [], pool = null } = {}) {
  const recorded = Array.isArray(recordedAngles)
    ? recordedAngles
      .map((e) => (e && typeof e === "object" && typeof e.angle === "string" ? e.angle.trim() : ""))
      .filter((a) => a.length > 0)
    : [];
  const recordedBases = new Set(recorded.map(normalizeAngleBase));
  const missingMandatory = mandatoryAngles.filter((a) => !recordedBases.has(normalizeAngleBase(a)));
  let foreignAngles = [];
  if (Array.isArray(pool) && pool.length > 0) {
    const poolSet = new Set([...pool, ...FANIN_SYNTHETIC_ANGLES].map(normalizeAngleBase));
    foreignAngles = [...new Set(recorded.filter((a) => !poolSet.has(normalizeAngleBase(a))))];
  }
  return { missingMandatory, foreignAngles };
}

/**
 * Angles the fan-in itself mandates and may synthesize (consolidate-fanin's
 * `--pr-checklist clean` upsert) without appearing in any gate's configured
 * pool. Always legal in the foreign-angle check above.
 */
export const FANIN_SYNTHETIC_ANGLES = Object.freeze(["pr-checklist"]);

/**
 * Validate a round's RESOLVED angle set — the full angle list the round
 * targeted, independent of any gate's mandatory subset — against recorded
 * evidence: every resolved angle must have a per-angle artifact in
 * `recordedAngles` (matched by {@link baseAngleName} + case-insensitive compare)
 * or be named in `carriedAngles` (names a caller has already PROVEN carried
 * forward, e.g. after consolidate-fanin's `--carry-forward-plan-file` proof).
 *
 * Closes a gap {@link checkFanoutAngleCoverage} leaves open: that check protects
 * only a caller-supplied mandatory subset, so a wrong carry-forward naming only
 * NON-mandatory angles under-dispatches with no refusal. This protects every
 * resolved angle. Pure.
 *
 * @param {unknown} resolvedAngles — the round's full resolved angle-name list
 * @param {object} [evidence]
 * @param {unknown} [evidence.recordedAngles] — array of `{ angle: string, ... }` entries (per-angle artifacts this round consolidated)
 * @param {Iterable<string>} [evidence.carriedAngles] — angle names already proven carried forward
 * @returns {{ missingAngles: string[] }}
 */
export function checkResolvedAngleEvidence(resolvedAngles, { recordedAngles, carriedAngles } = {}) {
  const resolved = Array.isArray(resolvedAngles)
    ? [...new Set(
        resolvedAngles
          .map((a) => (typeof a === "string" ? a.trim() : ""))
          .filter((a) => a.length > 0),
      )]
    : [];
  const recorded = Array.isArray(recordedAngles)
    ? recordedAngles
      .map((e) => (e && typeof e === "object" && typeof e.angle === "string" ? e.angle.trim() : ""))
      .filter((a) => a.length > 0)
    : [];
  const recordedBases = new Set(recorded.map(normalizeAngleBase));
  const carriedBases = new Set(
    [...(carriedAngles ?? [])].map((a) => normalizeAngleBase(String(a).trim())),
  );
  const missingAngles = resolved.filter((a) => {
    const base = normalizeAngleBase(a);
    return !recordedBases.has(base) && !carriedBases.has(base);
  });
  return { missingAngles };
}

/**
 * Default cap on parallel fan-out reviewers when a caller supplies none. Mirrors
 * gates.maxFanoutReviewers.
 */
export const DEFAULT_MAX_FANOUT_REVIEWERS = 8;

// Every sanctioned angle name is a short hand-authored slug; nothing legitimate
// approaches this length. Bounding it at this trust boundary fails a
// pathological artifact closed as malformed — where every other angle-result
// defect is caught. A malformed-artifact guard, not a comment-budget guarantee:
// several angles each at this cap can still exceed the render budget, which the
// render budget's degradation ladder handles.
const MAX_ANGLE_NAME_LENGTH = 200;

/**
 * Validate a single per-angle review result. Returns an error string when the
 * result is malformed, or null when it is well-formed.
 *
 * @param {unknown} result
 * @returns {string|null}
 */
export function validateAngleResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return "angle result must be an object";
  }
  const r = /** @type {Record<string, unknown>} */ (result);
  if (typeof r.angle !== "string" || r.angle.trim().length === 0) {
    return "angle result is missing a non-empty 'angle'";
  }
  if (r.angle.trim().length > MAX_ANGLE_NAME_LENGTH) {
    return `angle result's 'angle' exceeds ${MAX_ANGLE_NAME_LENGTH} chars`;
  }
  if (typeof r.verdict !== "string" || !VALID_VERDICTS.has(r.verdict)) {
    return `angle '${r.angle}' has invalid verdict (expected clean|findings_present)`;
  }
  if (!Array.isArray(r.findings)) {
    return `angle '${r.angle}' is missing a 'findings' array`;
  }
  for (const f of r.findings) {
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      return `angle '${r.angle}' has a non-object finding`;
    }
    const finding = /** @type {Record<string, unknown>} */ (f);
    if (typeof finding.severity !== "string" || !VALID_SEVERITIES.has(normalizeSeverity(finding.severity))) {
      return `angle '${r.angle}' has a finding with invalid severity (expected ${SEVERITY_ORDER.join("|")})`;
    }
    if (typeof finding.summary !== "string" || finding.summary.trim().length === 0) {
      return `angle '${r.angle}' has a finding without a summary`;
    }
  }
  // findings_present must carry at least one finding; clean must carry none.
  if (r.verdict === "findings_present" && r.findings.length === 0) {
    return `angle '${r.angle}' reported findings_present but has no findings`;
  }
  if (r.verdict === "clean" && r.findings.length > 0) {
    return `angle '${r.angle}' reported clean but carries findings`;
  }
  // An empty verifiedItems array on a non-checklist angle is treated as absent.
  const emptyOnOtherAngle =
    Array.isArray(r.verifiedItems) &&
    r.verifiedItems.length === 0 &&
    !VERIFIED_ITEMS_ANGLES.has(baseAngleName(r.angle.trim()));
  if (r.verifiedItems !== undefined && !emptyOnOtherAngle) {
    if (!VERIFIED_ITEMS_ANGLES.has(baseAngleName(r.angle.trim()))) {
      return `angle '${r.angle}' may not carry 'verifiedItems' (only ${[...VERIFIED_ITEMS_ANGLES].join(" and ")} may)`;
    }
    if (!Array.isArray(r.verifiedItems)) {
      return `angle '${r.angle}' has a non-array 'verifiedItems'`;
    }
    if (r.verifiedItems.some((item) => typeof item !== "string" || item.trim().length === 0)) {
      return `angle '${r.angle}' has a non-string or empty 'verifiedItems' entry`;
    }
  }
  return null;
}

/**
 * The only angles whose per-angle result may carry `verifiedItems`: the exact
 * trimmed AC/DoD checklist labels the reviewer verified at the reviewed head.
 * The pre_approval_gate verdict poster ticks exactly these labels.
 */
export const VERIFIED_ITEMS_ANGLES = Object.freeze(new Set(["acceptance-criteria", "pr-checklist"]));

/**
 * Consolidate the parallel per-angle review results into one gate verdict +
 * a merged, flattened findings list. Pure.
 *
 * Verdict rules:
 *   - "blocked": any angle result is malformed/missing (the gate could not
 *     produce a trustworthy verdict).
 *   - "clean": all results valid AND no finding carries a severity present in
 *     `blockCleanOnFindingSeverities`.
 *   - "findings_present": all results valid AND at least one finding carries a
 *     blocking severity.
 *
 * @param {object} input
 * @param {Array<unknown>} input.angleResults — per-angle review artifacts
 * @param {string[]} [input.blockCleanOnFindingSeverities] — blocking severities (default ["high"])
 * @returns {{
 *   verdict: "clean"|"findings_present"|"blocked",
 *   findings: Array<{severity: string, angle: string, summary: string, file?: string, line?: number, recommendation?: string, disposition: string}>,
 *   counts: { angles: number, findings: number, blocking: number, bySeverity: Record<string, number> },
 *   malformed: Array<{ index: number, reason: string }>
 * }}
 */
export function consolidateFanin({ angleResults, blockCleanOnFindingSeverities } = {}) {
  const results = Array.isArray(angleResults) ? angleResults : [];
  // Config values normalize through the same alias map as finding severities,
  // so a legacy config spelling ("must-fix", "defer", …) still blocks the
  // renamed tier.
  const blocking = new Set(
    (Array.isArray(blockCleanOnFindingSeverities) && blockCleanOnFindingSeverities.length > 0
      ? blockCleanOnFindingSeverities
      : ["high"]
    ).map((s) => normalizeSeverity(s)),
  );

  const malformed = [];
  results.forEach((r, index) => {
    const err = validateAngleResult(r);
    if (err) malformed.push({ index, reason: err });
  });

  /** @type {Array<{severity: string, angle: string, summary: string, file?: string, line?: number, recommendation?: string, disposition: string}>} */
  const findings = [];
  let blockingCount = 0;

  if (malformed.length === 0) {
    for (const r of results) {
      const angle = r.angle.trim();
      for (const f of r.findings) {
        const severity = /** @type {string} */ (normalizeSeverity(f.severity));
        const isBlocking = blocking.has(severity);
        if (isBlocking) blockingCount += 1;
        const entry = {
          severity,
          angle,
          summary: String(f.summary).trim(),
          // Fan-in never disposes: severity is the reviewer's input and only
          // the judge sets a disposition.
          disposition: UNJUDGED_DISPOSITION,
        };
        if (typeof f.file === "string" && f.file.trim().length > 0) entry.file = f.file.trim();
        if (Array.isArray(f.files)) entry.files = f.files.filter((file) => typeof file === "string" && file.trim().length > 0).map((file) => file.trim());
        if (Number.isInteger(f.line) && f.line > 0) entry.line = f.line;
        if (typeof f.recommendation === "string" && f.recommendation.trim().length > 0) {
          entry.recommendation = f.recommendation.trim();
        }
        if (typeof f.failingCase === "string" && f.failingCase.trim().length > 0) {
          entry.failingCase = f.failingCase.trim();
        }
        if (isValidDefectKey(f.defectKey)) entry.defectKey = f.defectKey;
        findings.push(entry);
      }
    }
  }

  let verdict;
  if (malformed.length > 0) {
    verdict = "blocked";
  } else if (blockingCount > 0) {
    verdict = "findings_present";
  } else {
    verdict = "clean";
  }

  // findings already carries each entry's normalized severity, so tallying it
  // directly reproduces the same counts via the one shared tally rule.
  return {
    verdict,
    findings,
    counts: {
      angles: results.length,
      findings: findings.length,
      blocking: blockingCount,
      bySeverity: tallySeverities(findings),
    },
    malformed,
  };
}

/** The ledger `disposition` of a finding no judge has disposed. */
export const UNJUDGED_DISPOSITION = "unjudged";

/**
 * The judge's relevance-based disposition vocabulary — distinct from the
 * ledger `disposition`, which fan-in leaves `unjudged`. The judge decides
 * *where* a finding is acted on (this PR or a follow-up), never *whether* it is
 * real: a `reject` is a relevance verdict (out-of-scope), not a reproduction
 * verdict. The fixer retains reproduction-based rejection; the judge owns
 * relevance.
 */
export const JUDGE_DISPOSITIONS = Object.freeze(["act", "defer", "reject"]);

/** The three reasons a low cluster keeps its judged disposition from draft round 2 on (ADR 0339). */
export const LOW_EXCEPTIONS = Object.freeze(["unmet_ac", "regression", "security"]);

/**
 * The `scopeDrift.verdict` vocabulary — the single shared source. The validator
 * below consumes it directly, and a divergence-guard test asserts the judge
 * persona surface (`agents/judge.agent.md`) documents exactly this set, so the
 * producer and enforcer cannot silently drift apart.
 */
export const SCOPE_DRIFT_VERDICTS = Object.freeze(["within_scope", "drift_detected"]);

/**
 * Aliases a persona-following judge reaches for, normalized to the canonical
 * vocabulary before validation. `none` is the intuitive no-drift spelling; it
 * maps to `within_scope` so a semantically-correct verdict passes with no
 * resend or hand-edit, disposition and rationale byte-intact.
 */
export const SCOPE_DRIFT_VERDICT_ALIASES = Object.freeze({ none: "within_scope" });

/**
 * Normalize a `scopeDrift.verdict` alias to its canonical value. Canonical and
 * unknown values pass through untouched; validation rejects unknowns.
 * @param {unknown} verdict
 * @returns {unknown}
 */
export function normalizeScopeDriftVerdict(verdict) {
  // Only a primitive string spelling normalizes. `hasOwnProperty.call` coerces
  // its key argument, so without this guard a boxed `new String("none")` or an
  // object whose `toString()` returns `"none"` would alias to `within_scope` —
  // a fail-open contradicting the validator's non-string-fails-closed contract.
  return typeof verdict === "string" && Object.prototype.hasOwnProperty.call(SCOPE_DRIFT_VERDICT_ALIASES, verdict)
    ? SCOPE_DRIFT_VERDICT_ALIASES[verdict]
    : verdict;
}

/**
 * Validate a judge verdict artifact shape (the `judge` agent's only write).
 * Pure; throws on a malformed verdict rather than enriching findings with
 * garbage. The judge is the designated memory across rounds, so a malformed
 * artifact fails closed rather than degrading to severity-only disposition.
 *
 * Shape:
 * ```
 * {
 *   headSha: "<sha>",
 *   scopeDrift: { verdict: "within_scope"|"drift_detected", rationale: "...", driftedAreas?: ["..."] (optional for within_scope, defaults to []) },
 *   dispositions: [{ index, disposition: "act"|"defer"|"reject", title, detail, fix, reason (required unless act), rationale, criterion?, followUpDraft?, failOpen?, lowException? }]
 * }
 * ```
 *
 * @param {unknown} verdict
 * @returns {{ headSha: string, scopeDrift: object, dispositions: Array<object> }}
 */
export function validateJudgeVerdict(verdict) {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    throw new Error("judge verdict must be a JSON object");
  }
  const v = /** @type {Record<string, unknown>} */ (verdict);
  if (typeof v.headSha !== "string" || v.headSha.trim().length === 0) {
    throw new Error("judge verdict.headSha must be a non-empty string");
  }
  if (!v.scopeDrift || typeof v.scopeDrift !== "object" || Array.isArray(v.scopeDrift)) {
    throw new Error("judge verdict.scopeDrift must be an object");
  }
  const sd = /** @type {Record<string, unknown>} */ (v.scopeDrift);
  const normalizedVerdict = normalizeScopeDriftVerdict(sd.verdict);
  if (!SCOPE_DRIFT_VERDICTS.includes(/** @type {string} */ (normalizedVerdict))) {
    throw new Error(`judge verdict.scopeDrift.verdict must be one of: ${SCOPE_DRIFT_VERDICTS.join(", ")}`);
  }
  if (typeof sd.rationale !== "string" || sd.rationale.trim().length === 0) {
    throw new Error("judge verdict.scopeDrift.rationale must be a non-empty string");
  }
  // A within_scope verdict may omit driftedAreas; it defaults to [] (drift_detected still requires it).
  const driftedAreas = sd.driftedAreas === undefined && normalizedVerdict === "within_scope" ? [] : sd.driftedAreas;
  if (!Array.isArray(driftedAreas)) {
    throw new Error("judge verdict.scopeDrift.driftedAreas must be an array");
  }
  for (const [di, area] of driftedAreas.entries()) {
    if (typeof area !== "string" || area.trim().length === 0) {
      throw new Error(`judge verdict.scopeDrift.driftedAreas[${di}] must be a non-empty string`);
    }
  }
  if (!Array.isArray(v.dispositions)) {
    throw new Error("judge verdict.dispositions must be an array");
  }
  const seenIndices = new Set();
  for (const [i, d] of v.dispositions.entries()) {
    if (!d || typeof d !== "object" || Array.isArray(d)) {
      throw new Error(`judge verdict.dispositions[${i}] must be an object`);
    }
    const entry = /** @type {Record<string, unknown>} */ (d);
    if (!Number.isInteger(entry.index) || entry.index < 0) {
      throw new Error(`judge verdict.dispositions[${i}].index must be a non-negative integer`);
    }
    if (seenIndices.has(entry.index)) {
      throw new Error(`judge verdict.dispositions[${i}].index ${entry.index} is a duplicate — the contract is one disposition per cluster`);
    }
    seenIndices.add(entry.index);
    if (!JUDGE_DISPOSITIONS.includes(entry.disposition)) {
      throw new Error(`judge verdict.dispositions[${i}].disposition must be one of: ${JUDGE_DISPOSITIONS.join(", ")}`);
    }
    if (typeof entry.rationale !== "string" || entry.rationale.trim().length === 0) {
      throw new Error(`judge verdict.dispositions[${i}].rationale must be a non-empty string naming the criterion, non-goal, or scope boundary`);
    }
    for (const field of ["title", "detail", "fix"]) {
      if (typeof entry[field] !== "string" || entry[field].trim().length === 0) {
        throw new Error(`judge verdict.dispositions[${i}].${field} must be a non-empty string (the judge authors each cluster's prose)`);
      }
    }
    if (entry.failOpen !== undefined && typeof entry.failOpen !== "boolean") {
      throw new Error(`judge verdict.dispositions[${i}].failOpen must be a boolean when present`);
    }
    if (entry.lowException !== undefined && !LOW_EXCEPTIONS.includes(entry.lowException)) {
      throw new Error(`judge verdict.dispositions[${i}].lowException must be one of: ${LOW_EXCEPTIONS.join(", ")} when present`);
    }
    if (entry.disposition !== "act" && (typeof entry.reason !== "string" || entry.reason.trim().length === 0)) {
      throw new Error(`judge verdict.dispositions[${i}].reason must be a non-empty one-sentence string on a ${entry.disposition} disposition`);
    }
    // followUpDraft is REQUIRED on a defer disposition (a deferred finding
    // carries a fileable follow-up draft). Optional otherwise.
    if (entry.disposition === "defer") {
      if (!entry.followUpDraft || typeof entry.followUpDraft !== "object" || Array.isArray(entry.followUpDraft)) {
        throw new Error(`judge verdict.dispositions[${i}].followUpDraft is required on a defer disposition`);
      }
      const draft = /** @type {Record<string, unknown>} */ (entry.followUpDraft);
      if (typeof draft.title !== "string" || draft.title.trim().length === 0 || typeof draft.body !== "string") {
        throw new Error(`judge verdict.dispositions[${i}].followUpDraft must have a non-empty title and a body string`);
      }
    }
  }
  return { headSha: v.headSha, scopeDrift: { ...sd, verdict: normalizedVerdict, driftedAreas }, dispositions: v.dispositions };
}

/**
 * The severity that forbids a judge `defer` on a cluster's members (GATE-EXEC-THREAD-DISPOSITION):
 * a high, or an all-nit cluster. Null when the cluster may be deferred.
 * @param {Array<{severity?: string}>} members
 * @returns {"high"|"nit"|null}
 */
export function neverDeferredSeverity(members) {
  const severities = members.map((f) => normalizeSeverity(f.severity));
  return severities.find((s) => s === "high") ?? (severities.every((s) => s === "nit") ? "nit" : null);
}

/**
 * The never-deferred rule after cluster projection: a defer copied onto a cluster
 * must not reach a high or an all-nit cluster. Throws (fail closed).
 * @param {Array<object>} enriched findings after projectClusterDisposition
 * @param {Array<{memberIndices: number[]}>} clusters
 */
export function assertNoProjectedForbiddenDefer(enriched, clusters) {
  for (const cluster of clusters) {
    const members = cluster.memberIndices.map((i) => enriched[i]);
    const blocked = members.some((f) => f.judgeDisposition === "defer") ? neverDeferredSeverity(members) : null;
    if (blocked) {
      throw new Error(`projected judge defer reaches a cluster whose severity is ${blocked}; a high or an all-nit cluster is never deferred (GATE-EXEC-THREAD-DISPOSITION) — fail closed`);
    }
  }
}

// The reason judge-pass writes when an act on an all-question cluster stands as defer; the review poster compares it for equality.
export const QUESTION_DEFER_REASON = "question_defer (a question never blocks the PR)";

/**
 * Merge the judge's relevance-based dispositions into the flat consolidated
 * findings array. The judge runs AFTER fan-in and BEFORE the fix pass:
 * it emits a per-finding disposition (`act`/`defer`/`reject`) plus a scope-drift
 * verdict on the PR as a whole.
 *
 * Enriches each finding with `judgeDisposition`, `judgeRationale`, and (for
 * `defer`) `followUpDraft`. The severity-based `disposition` is LEFT INTACT —
 * the judge's relevance axis is complementary, not a replacement. The fix pass
 * consumes only the `act` list.
 *
 * Pure. Fails closed (throws) when a disposition references an out-of-range
 * index, and when the dispositions do not cover every finding — an undisposed
 * finding must never be silently dropped from the fixer's act list. An empty
 * findings + empty dispositions pair is vacuously covered.
 *
 * @param {Array<object>} findings — the flat consolidated findings array
 * @param {object} judgeVerdict — the validated judge verdict artifact
 * @param {{ pastCap?: boolean, round?: number, operatorDeferred?: string[], operatorRejected?: string[] }} [options] — `pastCap`: the `lowFixCapped` state from `resolveDraftRoundCap`, true at pre_approval_gate in every round and never at the draft gate (default false); `round`: the draft_gate round number from the same resolver (0 without a round count, e.g. pre_approval_gate); `operatorDeferred`/`operatorRejected`: the operator-decided fingerprints (GATE-EXEC-OPERATOR-FOCUS) that an `act` repeat through `resurfaces` takes as `defer`/`reject`
 * @returns {{ findings: Array<object>, scopeDrift: object }}
 */
export function applyJudgeDispositions(findings, judgeVerdict, { pastCap = false, round = 0, operatorDeferred = [], operatorRejected = [] } = {}) {
  const validated = validateJudgeVerdict(judgeVerdict);
  const list = Array.isArray(findings) ? findings : [];
  const enriched = list.map((f) => ({ ...f }));
  // The judge disposes each cluster: `index` is the cluster's `clusterId` (a
  // finding's own index when the ledger carries no stamped clusters), and the
  // one disposition and its prose apply to every member.
  const stamped = enriched.every((f) => Number.isInteger(f?.clusterId));
  // An unstamped ledger with appended stamped findings (the pinned Copilot body cluster) keeps each stamped finding in its own cluster.
  const clusterOf = (i) => (Number.isInteger(enriched[i]?.clusterId) ? enriched[i].clusterId : i);
  const clusterIds = new Set(enriched.map((_f, i) => clusterOf(i)));
  // Unstamped (legacy) ledgers cluster later (judge-pass and the ledger writer), so the coercion reads the same clusters up front.
  const projectedClusters = stamped ? [] : clusterFindings(enriched, { headSha: validated.headSha }).clusters;
  // ADR 4177: a second-model finding's `reportedSeverity` is advisory; the judge sets its final severity before any severity rule reads it.
  for (const d of validated.dispositions) {
    for (const [i, target] of enriched.entries()) {
      if (clusterOf(i) !== d.index || target.reportedSeverity === undefined) continue;
      const severity = normalizeSeverity(d.severity);
      if (!VALID_SEVERITIES.has(severity)) throw new Error(`judge disposition for cluster ${d.index} needs a severity (${SEVERITY_ORDER.join(", ")}): a second-model finding's reportedSeverity is advisory (ADR 4177) — fail closed`);
      target.severity = severity;
    }
  }
  const originalSeverities = enriched.map((f) => normalizeSeverity(f.severity));
  for (const d of validated.dispositions) {
    if (!clusterIds.has(d.index)) {
      throw new Error(`judge disposition index ${d.index} is out of range (findings has ${enriched.length} entries) or is not a clusterId`);
    }
    const memberIndices = stamped
      ? enriched.flatMap((_f, i) => (clusterOf(i) === d.index ? [i] : []))
      : [...new Set([...(projectedClusters.find((c) => c.memberIndices.includes(d.index))?.memberIndices ?? []), ...enriched.flatMap((_f, i) => (clusterOf(i) === d.index ? [i] : []))])];
    if (d.disposition === "defer") {
      // GATE-EXEC-THREAD-DISPOSITION: a high and an all-nit cluster are never deferred.
      const blocked = neverDeferredSeverity(memberIndices.map((i) => enriched[i]));
      if (blocked) {
        throw new Error(`judge disposition for cluster ${d.index} defers a cluster whose severity is ${blocked}; a high or an all-nit cluster is never deferred (GATE-EXEC-THREAD-DISPOSITION) — fail closed`);
      }
    }
    // ADR 0188, ADR 4083: a disposition is coerced from the cluster each finding is projected into and the ORIGINAL severities
    // (read before any promotion, so the result never depends on disposition order). failOpen promotes a cluster holding a low
    // to medium and keeps act in every round; else (failOpen is ignored on an all-nit cluster) an all-nit cluster stays act only in
    // draft round 1 (the fixer fixes it) and rejects after; a low/nit cluster with a low (its nit members ride along,
    // one disposition per cluster) keeps act in every round, and a defer on it floors at reject from round 2 (ADR 0339).
    let disposition = d.disposition;
    let reason = d.reason;
    let followUpDraft = d.followUpDraft;
    // GATE-EXEC-OPERATOR-FOCUS: a repeat of an act item the operator rejected or deferred takes that decision, whatever the wording. Before the low floor.
    const repeatOf = typeof d.resurfaces === "string" ? d.resurfaces.trim() : "";
    if (disposition === "act" && repeatOf) {
      if (Array.isArray(operatorRejected) && operatorRejected.includes(repeatOf)) {
        disposition = "reject";
        reason = `operator_reject (the operator rejected this finding in an earlier round): ${repeatOf}`;
        followUpDraft = undefined;
      } else if (Array.isArray(operatorDeferred) && operatorDeferred.includes(repeatOf) && !neverDeferredSeverity(memberIndices.map((i) => enriched[i]))) {
        disposition = "defer";
        reason = `operator_defer (the operator deferred this finding in an earlier round): ${repeatOf}`;
        followUpDraft = { title: d.title.trim(), body: d.detail.trim() };
      }
    }
    // Issue 3723: a question never blocks. An act on an all-question cluster stands as defer (a reject by the operator took reject above); the coordinator hand-back asks the operator.
    const allQuestion = memberIndices.every((i) => originalSeverities[i] === "question");
    if (disposition === "act" && allQuestion) {
      disposition = "defer";
      reason = QUESTION_DEFER_REASON;
      followUpDraft = { title: d.title.trim(), body: d.detail.trim() };
    }
    let promote = false;
    // The projection copies one member's disposition onto the rest, so any act failOpen inside the projected cluster counts.
    // Unstamped only: on a stamped ledger `index` is a clusterId, not a finding position.
    const failOpen = d.failOpen === true || (!stamped && validated.dispositions.some((o) => o.disposition === "act" && o.failOpen === true && memberIndices.includes(o.index)));
    const severities = memberIndices.map((i) => originalSeverities[i]);
    const lowOrNitOnly = severities.every((s) => s === "low" || s === "nit");
    const allNit = severities.every((s) => s === "nit");
    // ADR 0339: from draft round 2 on a defer on a cluster holding a low floors at reject unless the judge names an exception.
    const lowException = d.lowException !== undefined || (!stamped && validated.dispositions.some((o) => o.disposition !== "reject" && o.lowException !== undefined && memberIndices.includes(o.index)));
    // A failOpen cluster is never floored: a failOpen defer keeps its disposition and blocks at the cap (GATE-EXEC-SOFT-CAP).
    const lowFloored = lowOrNitOnly && !allNit && !pastCap && round >= 2 && !lowException && !failOpen;
    const nitFloored = allNit && disposition === "act" && !(round === 1 && !pastCap);
    // ADR 4083: an act on a low cluster is the judge's call in every round, so only a defer floors.
    const lowFlooredToReject = lowFloored && disposition === "defer";
    if (disposition === "act" && failOpen && lowOrNitOnly && severities.includes("low")) {
      promote = true;
    } else if (lowOrNitOnly && (nitFloored || lowFlooredToReject)) {
      disposition = "reject";
      const code = "low_floor (a low or nit finding closes without a fix after round 1)";
      reason = typeof reason === "string" && reason.trim().length > 0 ? `${code}: ${reason.trim()}` : code;
    }
    for (const [i, target] of enriched.entries()) {
      if (clusterOf(i) !== d.index) continue;
      // Reset judge-owned fields before the re-merge so a re-disposed finding
      // (defer -> act/reject) carries only what the current disposition provides,
      // never stale judgeCriterion/followUpDraft from a prior round.
      delete target.judgeCriterion;
      delete target.followUpDraft;
      delete target.judgeReason;
      if (promote) target.severity = "medium";
      // The judge-marked failOpen reaches the ledger (pastCapBlockers reads it); an all-nit cluster ignores it (ADR 0188).
      delete target.failOpen;
      // A question never carries failOpen: pastCapBlockers would count the closed item as a blocker (ADR 0345).
      if (failOpen && !allNit && !allQuestion) target.failOpen = true;
      delete target.resurfaces;
      if (typeof d.resurfaces === "string" && d.resurfaces.trim().length > 0) target.resurfaces = d.resurfaces.trim();
      target.judgeDisposition = disposition;
      target.judgeRationale = d.rationale;
      target.judgeTitle = d.title.trim();
      target.judgeDetail = d.detail.trim();
      target.judgeFix = d.fix.trim();
      if (typeof reason === "string" && reason.trim().length > 0) target.judgeReason = reason.trim();
      if (typeof d.criterion === "string" && d.criterion.trim().length > 0) {
        target.judgeCriterion = d.criterion.trim();
      }
      if (disposition === "defer" && followUpDraft) {
        target.followUpDraft = followUpDraft;
      }
    }
  }
  // Coverage is judged against THIS verdict's disposed-cluster set, not field
  // presence on the merged copy, so an already-enriched ledger can't let a
  // verdict that disposes nothing pass silently. validateJudgeVerdict rejects
  // duplicate indexes, so the Set is exact.
  const disposed = new Set(validated.dispositions.map((d) => d.index));
  const uncovered = [...clusterIds].filter((id) => !disposed.has(id));
  if (uncovered.length > 0) {
    throw new Error(
      `judge verdict does not dispose ${uncovered.length} cluster(s) (clusterIds: ${uncovered.join(", ")}) — fail closed; an undisposed cluster must never be silently dropped from the fixer act list`
    );
  }
  return { findings: enriched, scopeDrift: validated.scopeDrift };
}

/** Whether one finding is an open act item (judge act, not evidence-only). */
export const isOpenActItem = (f) => Boolean(f) && f.judgeDisposition === "act" && f.remedyKind !== "evidence_only";

/** Whether an open act item reaches the fixer: one pending a human spec decision stays open and is left out. */
export const isFixerActItem = (f) => isOpenActItem(f) && !f.pendingHumanDecision;

/**
 * The judge's act list: the findings this PR must still fix. Pure.
 * @param {unknown} findings
 * @returns {Array<object>}
 */
export function listOpenActItems(findings) {
  return (Array.isArray(findings) ? findings : []).filter(isOpenActItem);
}

/** A round is past the cap when its completed-round count (the posted round included) reaches a positive cap. */
export const isPastRoundCap = (round, cap) => cap > 0 && round >= cap;

/** Whether a finding carries a non-blank severity string (the fixer act-list matcher refuses anything else). */
export const hasSeverityText = (f) => typeof f?.severity === "string" && f.severity.trim() !== "";

/**
 * The `capClosed` record of a past-cap judge defer or reject, or null for any other finding. A locatable question
 * keeps its thread and is never cap-closed.
 */
export function capClosedFor(finding, { round, cap }) {
  const judgeDisposition = finding?.judgeDisposition;
  if (judgeDisposition !== "defer" && judgeDisposition !== "reject") return null;
  const severity = normalizeSeverity(finding.severity);
  if (severity === "question" && hasLocatableShape(finding)) return null;
  return { judgeDisposition, severity, round, cap };
}

/**
 * Blockers a past-cap draft_gate round composes into `blocked` (GATE-EXEC-SOFT-CAP, ADR 0251). A blocker exists only for a named human decision:
 * an open `high` act item from a security angle past the cap round (`threat-model` or `isSecurityAngle`; the security floor of GATE-EXEC-CAP-BRAKES),
 * a `failOpen: true` or `high` finding the judge defers or rejects, and a finding with no valid disposition or severity
 * and an act item with a missing or blank severity (evidence integrity, `severity_disagreement`). Every other act item and a medium defer or reject without `failOpen` never block: they reach the fixer.
 * @returns {Array<{ kind: "round_cap_reached", reason: "new_act"|"resurfaced"|"severity_disagreement", item: string }>}
 */
export function pastCapBlockers(findings, { round, cap } = {}) {
  const pastCap = cap > 0 && round > cap;
  const list = Array.isArray(findings) ? findings : [];
  const label = (f, reason) => `[${normalizeSeverity(f?.severity)}] ${String(f?.summary ?? "").trim()} (${reason})`;
  const blockers = [];
  for (const f of list) {
    const severity = normalizeSeverity(f?.severity);
    if (isOpenActItem(f)) {
      if (!hasSeverityText(f)) {
        // The fixer act-list matcher refuses a missing or blank severity, so the item is an evidence-integrity blocker.
        blockers.push({ kind: "round_cap_reached", reason: "severity_disagreement", item: label(f, "severity_disagreement") });
      } else if (pastCap && severity === "high") {
        const angle = normalizeAngleBase(f.angle);
        if (angle !== "threat-model" && !isSecurityAngle(angle)) continue;
        const reason = f.resurfaces ? "resurfaced" : "new_act";
        blockers.push({ kind: "round_cap_reached", reason, item: label(f, reason) });
      }
      continue;
    }
    const closed = f?.judgeDisposition === "defer" || f?.judgeDisposition === "reject";
    if (!JUDGE_DISPOSITIONS.includes(f?.judgeDisposition) || !VALID_SEVERITIES.has(severity) || (closed && (f.failOpen === true || severity === "high"))) {
      blockers.push({ kind: "round_cap_reached", reason: "severity_disagreement", item: label(f, "severity_disagreement") });
    }
  }
  return blockers;
}

/** True when the list is non-empty and every finding carries a judge disposition. Pure. */
export function isFullyJudged(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list.length > 0 && list.every((f) => JUDGE_DISPOSITIONS.includes(f?.judgeDisposition));
}

/**
 * Compose a round's review verdict from the judge's dispositions alone: a
 * non-empty act list gives `findings_present` and an empty one gives `clean`,
 * whatever the severities. A round is judged only when EVERY finding carries a
 * judge disposition. A round with no judged finding or a partly judged ledger
 * keeps the fan-in verdict unless an act item is open (fail closed: an unjudged
 * finding never drops out), and `blocked` is never lowered.
 * @param {"clean"|"findings_present"|"blocked"} overallVerdict
 * @param {unknown} findings
 * @returns {"clean"|"findings_present"|"blocked"}
 */
export function composeReviewVerdict(overallVerdict, findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (overallVerdict === "blocked") return overallVerdict;
  if (listOpenActItems(list).length > 0) return "findings_present";
  return isFullyJudged(list) ? "clean" : overallVerdict;
}

/**
 * Map consolidated findings into the `--findings` JSON shape consumed by
 * scripts/github/write-gate-findings-log.mjs (severity, angle, summary,
 * disposition, optional files, optional line). Pure.
 *
 * @param {Array<{severity: string, angle: string, summary: string, file?: string, disposition?: string, recommendation?: string, line?: number}>} findings
 * @returns {Array<{severity: string, angle: string, summary: string, disposition?: string, files?: string[], recommendation?: string, line?: number}>}
 */
export function toFindingsLogShape(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list.map((f) => {
    const entry = {
      severity: f.severity,
      angle: f.angle,
      summary: f.summary,
    };
    if (typeof f.disposition === "string" && f.disposition.trim().length > 0) {
      entry.disposition = f.disposition.trim();
    }
    if (typeof f.recommendation === "string" && f.recommendation.trim().length > 0) {
      entry.recommendation = f.recommendation.trim();
    }
    if (typeof f.failingCase === "string" && f.failingCase.trim().length > 0) {
      entry.failingCase = f.failingCase.trim();
    }
    if (isValidDefectKey(f.defectKey)) entry.defectKey = f.defectKey;
    if (typeof f.file === "string" && f.file.trim().length > 0) {
      entry.files = [f.file.trim()];
    } else if (Array.isArray(f.files)) {
      const files = f.files.filter((x) => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
      if (files.length > 0) entry.files = files;
    }
    if (Number.isInteger(f.line) && f.line > 0) {
      entry.line = f.line;
    }
    // Carry the judge's relevance-based dispositions through so the ledger and
    // posted findings comment show what was consciously not acted on.
    if (typeof f.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0) {
      entry.judgeDisposition = f.judgeDisposition.trim();
    }
    if (typeof f.judgeRationale === "string" && f.judgeRationale.trim().length > 0) {
      entry.judgeRationale = f.judgeRationale.trim();
    }
    if (typeof f.judgeCriterion === "string" && f.judgeCriterion.trim().length > 0) {
      entry.judgeCriterion = f.judgeCriterion.trim();
    }
    if (f.followUpDraft && typeof f.followUpDraft === "object" && !Array.isArray(f.followUpDraft)) {
      entry.followUpDraft = f.followUpDraft;
    }
    for (const field of ["judgeTitle", "judgeDetail", "judgeFix", "judgeReason"]) {
      if (typeof f[field] === "string" && f[field].trim().length > 0) entry[field] = f[field].trim();
    }
    if (f.failOpen === true) entry.failOpen = true;
    return entry;
  });
}

/**
 * Plan how a resolved angle set fans out across the reviewer cap. Pure.
 *
 * SUPERSEDED by `scheduleFanoutWaves` (ADR 0048): the conductor now dispatches
 * wave-by-wave. Kept for back-compat only (zero non-test callers); no longer in
 * the dispatch path.
 *
 * When `angles.length <= maxReviewers`, all reviewers run in one parallel batch;
 * otherwise the overflow splits into sequential batches of at most `maxReviewers`
 * and `degraded` is true.
 *
 * @param {string[]} angles
 * @param {number} [maxReviewers] — default DEFAULT_MAX_FANOUT_REVIEWERS (8)
 * @returns {{ batches: string[][], degraded: boolean }}
 */
export function planFanoutBatches(angles, maxReviewers = DEFAULT_MAX_FANOUT_REVIEWERS) {
  const list = Array.isArray(angles)
    ? angles.filter((a) => typeof a === "string" && a.trim().length > 0).map((a) => a.trim())
    : [];
  const cap = Number.isInteger(maxReviewers) && maxReviewers > 0
    ? maxReviewers
    : DEFAULT_MAX_FANOUT_REVIEWERS;

  if (list.length === 0) {
    return { batches: [], degraded: false };
  }

  const batches = [];
  for (let i = 0; i < list.length; i += cap) {
    batches.push(list.slice(i, i + cap));
  }
  return { batches, degraded: batches.length > 1 };
}
