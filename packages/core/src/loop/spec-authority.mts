/**
 * spec-authority.mts — canonical shared contract for IMMUTABLE SPEC AUTHORITY
 * across the review / judge / fixer / gate / re-entry pipeline. Pure and
 * side-effect free; persistence is the caller's job.
 *
 * Owns, in one place so no harness prompt re-states rules that could drift:
 *  1. Two INDEPENDENT revision identities every decision must pin: `specDigest`
 *     (what the work is REQUIRED/FORBIDDEN to do — never derived from a head
 *     SHA) and the reviewed revision (`headSha` + `contentDigest`, what was
 *     actually evaluated — never masquerades as a spec change).
 *  2. The four named judge disposition outcomes; the judge evaluates every
 *     finding AND its proposed remediation against the COMPLETE spec (not one
 *     supportive criterion) and selects exactly one.
 *  3. Autonomous vs last-resort escalation: only `spec_cannot_decide` routes to
 *     a human-spec-decision state; a finding/remediation conflict resolves
 *     autonomously. The loop stops only when no decidable open act cluster remains.
 *  4. Human-only spec change: a material spec change produces a NEW
 *     `specDigest`, staling every prior-derived approval/disposition/gate
 *     result.
 *  5. Criterion-scoped invalidation: a fixer push stales only the approvals for
 *     criteria whose covered content it changed; an unaffected criterion
 *     carries forward only with positive proof both its spec text and covered
 *     surface are unchanged — unknown impact fails closed.
 */

import { sha256Hex } from "./review-dispatch-plan.mts";
import { extractChecklistItems, detectAcDodMatrix, readSpecSectionBodies } from "./issue-refinement-artifact.mts";

interface NormalizedSpec {
  acceptanceCriteria: string[];
  definitionOfDone: string[];
  nonGoals: string[];
  specKind?: "pr_scope";
  scope?: string[];
}

/**
 * Canonical spec category keys, in the fixed order the digest serializes them.
 * A criterion's identity is (category, source-index) under one `specDigest`; the
 * order here is therefore part of the contract, not incidental.
 */
export const SPEC_CATEGORIES = Object.freeze([
  "acceptanceCriteria",
  "definitionOfDone",
  "nonGoals",
]);

/**
 * Short stable id prefix per category. A criterion id is `<prefix>:<index>`
 * (0-based within its category, source order), e.g. `ac:0`, `dod:2`, `ng:1`.
 * Index-based ids are stable UNDER ONE `specDigest`: any insertion/removal that
 * would shift an index also changes the normalized spec text and therefore the
 * digest, which stales every derived approval anyway.
 */
export const CATEGORY_ID_PREFIX = Object.freeze({
  acceptanceCriteria: "ac",
  definitionOfDone: "dod",
  nonGoals: "ng",
  scope: "scope",
});

/** The one spec kind that may omit acceptance criteria: a PR description with
 * readable scope but no formal AC/DoD. Only the standalone review gate uses it. */
export const PR_SCOPE_SPEC_KIND = "pr_scope";

/** Digest domain separators so the same bytes can never collide across the two
 * identity namespaces (a spec that happens to equal reviewed content still
 * produces two distinct digests). Carried as a field of the hashed object. */
const SPEC_DIGEST_DOMAIN = "spec-authority:spec:v1";
const CONTENT_DIGEST_DOMAIN = "spec-authority:content:v1";

/** Self-describing digest prefix. A `specDigest`/`contentDigest` is always
 * `sha256:<64 hex>`; a `headSha` is bare hex. The prefix makes it structurally
 * impossible to pass a head SHA where a spec digest is required (and vice
 * versa), which is the mechanical half of "specDigest is never derived from
 * headSha". */
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** A git head SHA: bare hex, 7-64 chars (matches judge-pass's own --head-sha
 * validation), compared trim+lowercase everywhere. */
export const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/;

/**
 * The four named judge disposition outcomes. Exactly one is selected per
 * finding after evaluating the finding AND each proposed remediation against
 * the COMPLETE spec.
 */
export const SPEC_AUTHORITY_OUTCOMES = Object.freeze({
  /** Finding valid and its remediation compliant with the whole spec: authorize
   * the compliant remedy (the fixer may choose among compliant alternatives). */
  VALID_COMPLIANT: "valid_compliant",
  /** The finding itself conflicts with an AC/DoD/non-goal: reject it
   * autonomously. It cannot trigger a fix or block a clean verdict by existing. */
  FINDING_CONFLICTS: "finding_conflicts",
  /** Finding valid but its PROPOSED remediation conflicts with the spec: keep
   * the finding, reject that remedy autonomously, route to a compliant
   * alternative. */
  REMEDIATION_CONFLICTS: "remediation_conflicts",
  /** The spec cannot decide the work (materially ambiguous, internally
   * contradictory, or progress requires changing/reinterpreting AC/DoD/non-goals):
   * escalate to an explicit human-spec-decision state. LAST RESORT only. */
  SPEC_CANNOT_DECIDE: "spec_cannot_decide",
});

export const SPEC_AUTHORITY_OUTCOME_VALUES = Object.freeze(
  Object.values(SPEC_AUTHORITY_OUTCOMES),
);

/** The ONLY outcome that escalates to a human-spec-decision state. The other
 * three resolve autonomously. Exported so no consumer re-hardcodes the set. */
export const HUMAN_SPEC_DECISION_OUTCOME = SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE;

/** The two outcomes that REQUIRE explicit conflict evidence: a non-empty
 * `conflictingCriteria` array of criterion ids (SPEC-AUTHORITY-CONFLICT-EVIDENCE).
 * The enforcer and the divergence guard bind to this set directly; the guard
 * also pins the producer contract prose (`agents/judge.agent.md`) to it, so
 * producer and enforcer cannot silently diverge. SPEC-AUTHORITY-CONFLICT-EVIDENCE
 * in this module is the governing rule. */
export const SPEC_AUTHORITY_CONFLICT_OUTCOMES = Object.freeze([
  SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS,
  SPEC_AUTHORITY_OUTCOMES.REMEDIATION_CONFLICTS,
]);

/**
 * Does an outcome need a human spec decision?
 * Only `spec_cannot_decide` does — a finding/remediation conflict alone never
 * justifies escalation (the judge rejects it or routes to a compliant remedy).
 * The loop stops only when no decidable open act cluster remains.
 * @param {string} outcome
 * @returns {boolean}
 */
export function outcomeRequiresHumanDecision(outcome: unknown) {
  return outcome === HUMAN_SPEC_DECISION_OUTCOME;
}

/**
 * Normalize one criterion line into stable digest/compare text: strip a leading
 * bullet/checkbox marker (defensive — extractChecklistItems already does for
 * body-parsed specs, but a structured caller may pass raw lines), collapse
 * internal whitespace, and trim. Case is PRESERVED (it is semantic).
 * @param {unknown} text
 * @returns {string}
 */
export function normalizeCriterionText(text: unknown) {
  return String(text ?? "")
    .replace(/^\s*(?:>|\s)*(?:[-*+]|\d+[.)])\s+/u, "")
    .replace(/^\[[ xX]\]\s+/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Normalize a spec into the canonical shape the digest serializes. Accepts a
 * `{ acceptanceCriteria, definitionOfDone, nonGoals }` object of string arrays.
 * Each item is normalized via {@link normalizeCriterionText}; empties are
 * dropped; SOURCE ORDER is preserved (order is criterion identity).
 *
 * Fail-closed: a spec with no acceptance criteria is not an authoritative spec
 * (there is nothing the work is required to do), so it throws rather than
 * digesting an empty authority. The one exception is a `pr_scope` spec
 * (`specKind: "pr_scope"`) with a non-empty `scope` list: the scope items are
 * normalized into a fourth `scope` category and stand in as the authority.
 *
 * @param {{ acceptanceCriteria?: unknown, definitionOfDone?: unknown, nonGoals?: unknown, specKind?: unknown, scope?: unknown }} spec
 * @returns {{ acceptanceCriteria: string[], definitionOfDone: string[], nonGoals: string[], specKind?: "pr_scope", scope?: string[] }}
 */
export function normalizeSpec(spec: any): NormalizedSpec {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    throw new Error("spec must be an object with acceptanceCriteria/definitionOfDone/nonGoals arrays");
  }
  const normalizeList = (value: unknown, label: string) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      throw new Error(`spec.${label} must be an array of strings`);
    }
    return value
      .map((item) => normalizeCriterionText(item))
      .filter((item) => item.length > 0);
  };
  const normalized: NormalizedSpec = {
    acceptanceCriteria: normalizeList(spec.acceptanceCriteria, "acceptanceCriteria"),
    definitionOfDone: normalizeList(spec.definitionOfDone, "definitionOfDone"),
    nonGoals: normalizeList(spec.nonGoals, "nonGoals"),
  };
  const scope = normalizeList(spec.scope, "scope");
  if (spec.specKind === PR_SCOPE_SPEC_KIND && scope.length > 0) {
    return { ...normalized, specKind: PR_SCOPE_SPEC_KIND, scope };
  }
  if (scope.length > 0) {
    throw new Error(`spec.scope requires specKind "${PR_SCOPE_SPEC_KIND}" (fail closed)`);
  }
  if (normalized.acceptanceCriteria.length === 0) {
    throw new Error("spec has no acceptance criteria — not an authoritative spec (fail closed)");
  }
  return normalized;
}

/**
 * The ordered criterion id list for a spec — the COMPLETE authoritative set the
 * judge must evaluate every finding against. `<prefix>:<index>` per item, in
 * SPEC_CATEGORIES order. Accepts either a raw or already-normalized spec.
 * @param {object} spec
 * @returns {string[]}
 */
export function specCriterionIds(spec: unknown) {
  // ALWAYS normalize — never trust the input to be pre-normalized. normalizeSpec
  // is idempotent on already-normalized text, and normalizing here is what keeps
  // the criterion id set byte-aligned with computeSpecDigest's own normalized
  // view: a raw spec carrying an empty/whitespace-only criterion would otherwise
  // yield a phantom id (and shift every later index) that the digested set does
  // not, so the two revision-identity views would disagree on the same input.
  const normalized = normalizeSpec(spec);
  const ids: string[] = [];
  // SPEC_CATEGORIES holds keys of the prefix table.
  for (const category of [...SPEC_CATEGORIES, "scope"] as (keyof typeof CATEGORY_ID_PREFIX)[]) {
    (normalized[category] ?? []).forEach((_item, index) => {
      ids.push(`${CATEGORY_ID_PREFIX[category]}:${index}`);
    });
  }
  return ids;
}

/**
 * Deterministic digest of the normalized AC/DoD/Non-goals. Identifies the spec
 * authority. Never takes or derives from a head SHA. Same normalized spec always
 * yields the same digest; any AC/DoD/non-goal text change yields a new one.
 * @param {object} spec
 * @returns {string} `sha256:<hex>`
 */
export function computeSpecDigest(spec: unknown) {
  const normalized = normalizeSpec(spec);
  return sha256Hex({
    domain: SPEC_DIGEST_DOMAIN,
    v: 1,
    acceptanceCriteria: normalized.acceptanceCriteria,
    definitionOfDone: normalized.definitionOfDone,
    nonGoals: normalized.nonGoals,
    ...(normalized.scope ? { specKind: normalized.specKind, scope: normalized.scope } : {}),
  });
}

/**
 * Deterministic digest of the reviewed implementation/prose content. A DISTINCT
 * identity from `specDigest` (separate domain tag), so identical bytes reviewed
 * as content never collide with the same bytes read as spec.
 * @param {unknown} content
 * @returns {string} `sha256:<hex>`
 */
export function computeContentDigest(content: unknown) {
  return sha256Hex({ domain: CONTENT_DIGEST_DOMAIN, v: 1, content: String(content ?? "") });
}

function assertDigestShape(value: unknown, label: string) {
  if (typeof value !== "string" || !DIGEST_RE.test(value)) {
    throw new Error(`${label} must be a "sha256:<64 hex>" digest`);
  }
  return value;
}

function normalizeHeadSha(value: unknown, label = "headSha") {
  const sha = String(value ?? "").trim().toLowerCase();
  if (!HEAD_SHA_RE.test(sha)) {
    throw new Error(`${label} must be a 7-64 char hex git SHA`);
  }
  return sha;
}

/**
 * Build (or validate) the two independent revision identities for a decision.
 * Enforces the core invariant fail-closed: `specDigest` and `contentDigest` are
 * both `sha256:`-prefixed and MUST differ from each other and from the bare
 * `headSha` — a head SHA can never stand in for a spec digest.
 *
 * @param {object} input
 * @param {object} [input.spec] — used to compute specDigest when not supplied
 * @param {string} [input.specDigest]
 * @param {string} input.headSha
 * @param {unknown} [input.content] — used to compute contentDigest when not supplied
 * @param {string} [input.contentDigest]
 * @returns {{ specDigest: string, headSha: string, contentDigest: string }}
 */
export function buildRevisionIdentity({ spec, specDigest, headSha, content, contentDigest }: {
  spec?: unknown;
  specDigest?: string;
  headSha?: string;
  content?: unknown;
  contentDigest?: string;
} = {}) {
  const resolvedSpecDigest = assertDigestShape(
    specDigest ?? computeSpecDigest(spec),
    "specDigest",
  );
  const sha = normalizeHeadSha(headSha);
  const resolvedContentDigest = assertDigestShape(
    contentDigest ?? computeContentDigest(content),
    "contentDigest",
  );
  if (resolvedSpecDigest === resolvedContentDigest) {
    throw new Error("SPEC-AUTHORITY-REVISION-IDENTITIES: specDigest and contentDigest must be distinct identities (fail closed)");
  }
  // Defensive tripwire for an explicitly-SUPPLIED digest: the domain separator
  // in computeSpecDigest already guarantees specDigest is never DERIVED from a
  // headSha, but reject here too when the digest's hex body equals or embeds
  // the head SHA (any length) — fail-closed, since a real spec digest
  // incidentally embedding a head SHA is negligible.
  if (resolvedSpecDigest.slice("sha256:".length).includes(sha)) {
    throw new Error("SPEC-AUTHORITY-REVISION-IDENTITIES: specDigest must not be derived from or embed headSha (fail closed)");
  }
  return { specDigest: resolvedSpecDigest, headSha: sha, contentDigest: resolvedContentDigest };
}

function normalizeIdSet(value: unknown, label: string) {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array of criterion ids`);
  }
  const set = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      throw new Error(`${label} must contain only non-empty criterion id strings`);
    }
    set.add(raw.trim());
  }
  return set;
}

const DEFECT_KINDS = Object.freeze(["matcher", "doc_lag", "other"]);

/**
 * SPEC-AUTHORITY-VERDICT-SCHEMA: the field list a judge writes into
 * spec-authority-verdict.json. The value sets derive from the constants the
 * validators use; the field list and shape rules are maintained beside the validators.
 * The judge work order carries it as outputSchemas so no source search is needed.
 * Mirrors validateSpecAuthorityVerdict, validateSpecAuthorityDecision and validateRemediationScope.
 */
export const SPEC_AUTHORITY_VERDICT_SCHEMA = Object.freeze({
  topLevel: Object.freeze({
    required: Object.freeze({
      specDigest: `string matching ${DIGEST_RE.source}; the authority specDigest of the work order`,
      headSha: `string matching ${HEAD_SHA_RE.source}; the reviewed head`,
      contentDigest: `string matching ${DIGEST_RE.source}; the authority contentDigest of the work order`,
      decisions: "array with one decision per finding index, each index disposed once; a decision at a cluster's clusterId covers its members, and decisions within one cluster share one outcome",
    }),
  }),
  decision: Object.freeze({
    required: Object.freeze({
      index: "non-negative integer; the finding index (a cluster's index covers its members)",
      outcome: `one of: ${SPEC_AUTHORITY_OUTCOME_VALUES.join(", ")}`,
      specDigest: "same value as the top-level specDigest",
      headSha: "same value as the top-level headSha",
      contentDigest: "same value as the top-level contentDigest",
      checkedCriteria: "array of criterion ids covering EVERY criterion of the spec",
      rationale: "non-empty string",
    }),
    conditional: Object.freeze({
      conflictingCriteria: `non-empty array of criterion ids when outcome is one of ${SPEC_AUTHORITY_CONFLICT_OUTCOMES.join(", ")}; absent otherwise`,
      authorizedRemediation: `non-empty string when outcome is ${SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT}`,
      defectClass: `non-empty string when outcome is ${SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT} (unless remedyKind is evidence_only or pr_body)`,
      siteQuery: `non-empty string (a git grep pattern or a space-separated symbol list, never an array) when outcome is ${SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT} (unless remedyKind is evidence_only or pr_body)`,
      remedyKind: "evidence_only when the remedy changes no file, or pr_body when the only remedy is a PR-body edit; then defectClass and siteQuery are not needed",
      defectKind: `one of: ${DEFECT_KINDS.join(", ")} (default other); matcher also needs acceptedForms[] and rejectedForms[], each a non-empty array of strings (verbatim input forms, "" allowed); doc_lag needs statedSurfaces[], a non-empty array of non-empty strings (surface locations); the lists are refused on any other defectKind`,
    }),
  }),
  // Two filled verdict files for the checker. Replace every identity and criterion value with the work order's own.
  examples: Object.freeze([
    Object.freeze({
      specDigest: `sha256:${"a".repeat(64)}`,
      headSha: "b".repeat(40),
      contentDigest: `sha256:${"c".repeat(64)}`,
      decisions: [{
        index: 0,
        outcome: "valid_compliant",
        specDigest: `sha256:${"a".repeat(64)}`,
        headSha: "b".repeat(40),
        contentDigest: `sha256:${"c".repeat(64)}`,
        checkedCriteria: ["ac:1"],
        rationale: "The finding is a real defect and the remedy fits the spec.",
        authorizedRemediation: "Guard the empty input in parseThing and add a row per form to its existing test table.",
        defectClass: "unguarded empty input",
        siteQuery: "parseThing readThing",
        defectKind: "matcher",
        acceptedForms: ["a", "abc"],
        rejectedForms: ["", "  "],
      }],
    }),
    Object.freeze({
      specDigest: `sha256:${"a".repeat(64)}`,
      headSha: "b".repeat(40),
      contentDigest: `sha256:${"c".repeat(64)}`,
      decisions: [{
        index: 1,
        outcome: "valid_compliant",
        specDigest: `sha256:${"a".repeat(64)}`,
        headSha: "b".repeat(40),
        contentDigest: `sha256:${"c".repeat(64)}`,
        checkedCriteria: ["ac:1"],
        rationale: "The matcher rejects a form the spec accepts.",
        authorizedRemediation: "Accept the prefixed form in matchThing and add a row per form to its existing test table.",
        defectClass: "matcher too narrow",
        siteQuery: "matchThing",
        defectKind: "matcher",
        acceptedForms: ["sha256:abc", "abc"],
        rejectedForms: ["", "sha256:"],
      }],
    }),
  ]),
});

function nonEmptyStringList(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.trim().length > 0)
    ? value.map((v) => v.trim())
    : null;
}

// A form is an input, a surface is a location: inputs stay verbatim ("" and padding are real inputs).
function inputFormList(value: unknown) {
  return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string") ? [...value] : null;
}

/**
 * A valid_compliant remediation names the defect class and a site query the
 * fixer runs at the head: a string, either a `git grep` pattern or a
 * space-separated symbol list. A matcher or
 * guard defect also lists its accepted and rejected input forms. Doc, comment
 * or fragment lag lists every stated surface of the changed rule.
 */
const REMEDY_KINDS_NO_SITE = ["evidence_only", "pr_body"];
function validateRemediationScope(d: any) {
  // A remedy that changes no file has no defect class or site; it never reaches the fixer.
  if (d.remedyKind !== undefined && !REMEDY_KINDS_NO_SITE.includes(d.remedyKind)) {
    throw Object.assign(new Error(`spec-authority decision ${d.index} remedyKind must be one of: ${REMEDY_KINDS_NO_SITE.join(", ")}`), { code: "spec_authority_decision_invalid", decisionIndex: d.index, field: "remedyKind" });
  }
  if (REMEDY_KINDS_NO_SITE.includes(d.remedyKind)) return { remedyKind: d.remedyKind };
  const missing = (field: string, what: string) => Object.assign(
    new Error(`spec-authority valid_compliant decision ${d.index} requires a non-empty ${field} (${what})`),
    { code: "spec_authority_decision_invalid", decisionIndex: d.index, field },
  );
  if (typeof d.defectClass !== "string" || d.defectClass.trim().length === 0) {
    throw missing("defectClass", "the class of defect the remediation closes; set remedyKind \"evidence_only\" when the remedy changes no file, or \"pr_body\" when the only remedy is a PR-body edit");
  }
  if (typeof d.siteQuery !== "string" || d.siteQuery.trim().length === 0) {
    throw missing("siteQuery", "a string: a git grep pattern or a space-separated symbol list the fixer runs at the head");
  }
  const defectKind = d.defectKind === undefined ? "other" : d.defectKind;
  if (!DEFECT_KINDS.includes(defectKind)) {
    throw new Error(`spec-authority decision.defectKind must be one of: ${DEFECT_KINDS.join(", ")}`);
  }
  // A list that does not match the kind would be dropped silently and skip its check, so it is refused.
  const supplied = (v: unknown) => v != null && !(Array.isArray(v) && v.length === 0);
  if (defectKind !== "matcher" && (supplied(d.acceptedForms) || supplied(d.rejectedForms))) {
    throw new Error(`spec-authority decision supplies acceptedForms/rejectedForms but its defectKind is ${d.defectKind === undefined ? "absent (other)" : defectKind}; set defectKind "matcher"`);
  }
  if (defectKind !== "doc_lag" && supplied(d.statedSurfaces)) {
    throw new Error(`spec-authority decision supplies statedSurfaces but its defectKind is ${d.defectKind === undefined ? "absent (other)" : defectKind}; set defectKind "doc_lag"`);
  }
  const scope = { defectClass: d.defectClass.trim(), siteQuery: d.siteQuery.trim(), defectKind };
  if (defectKind === "matcher") {
    const accepted = inputFormList(d.acceptedForms);
    const rejected = inputFormList(d.rejectedForms);
    if (!accepted || !rejected) {
      throw new Error("spec-authority matcher decision requires acceptedForms[] and rejectedForms[] to be non-empty arrays of strings (the input forms, one test table row each; \"\" is allowed)");
    }
    return { ...scope, acceptedForms: accepted, rejectedForms: rejected };
  }
  if (defectKind === "doc_lag") {
    const surfaces = nonEmptyStringList(d.statedSurfaces);
    if (!surfaces) {
      throw new Error("spec-authority doc_lag decision requires non-empty statedSurfaces[] (PR body scope, changes fragment, JSDoc, hook header, doc comment)");
    }
    return { ...scope, statedSurfaces: surfaces };
  }
  return scope;
}

/**
 * Validate ONE judge decision for a single finding against the complete spec.
 * Pure and fail-closed: throws (never returns a partial decision) unless every
 * authority invariant holds. Returns the normalized decision on success.
 *
 * Decision shape:
 * ```
 * {
 *   index: <0-based finding index>,
 *   outcome: <one of SPEC_AUTHORITY_OUTCOME_VALUES>,
 *   specDigest, headSha, contentDigest,   // must match the run's current identities
 *   checkedCriteria: [<every criterion id>], // WHOLE-spec coverage; a partial /
 *                                            // supportive-only subset fails closed
 *   conflictingCriteria: [<ids>],         // required + non-empty for the two conflict outcomes
 *   rationale: "<non-empty>",
 *   authorizedRemediation: "<...>",       // required for valid_compliant
 *   defectClass: "<...>", siteQuery: "<...>", // required for valid_compliant unless remedyKind is "evidence_only" or "pr_body"
 *   remedyKind?: "evidence_only" | "pr_body", // evidence_only: no file changes, never on the fixer act list; pr_body: the only remedy is a PR-body edit; neither needs defectClass/siteQuery
 *   defectKind?: "matcher"|"doc_lag"|"other", // matcher: acceptedForms[] + rejectedForms[]; doc_lag: statedSurfaces[]
 *   rejectedRemediations: ["<...>"]       // optional audit of rejected options
 * }
 * ```
 *
 * @param {unknown} decision
 * @param {object} context
 * @param {string} context.specDigest — the run's current spec digest
 * @param {string} context.headSha — the run's current reviewed head
 * @param {string} context.contentDigest — the run's current reviewed content digest
 * @param {string[]} context.criterionIds — the COMPLETE ordered criterion id set
 * @returns {object} the normalized decision
 */
export function validateSpecAuthorityDecision(decision: unknown, { specDigest, headSha, contentDigest, criterionIds }: {
  specDigest?: string;
  headSha?: string;
  contentDigest?: string;
  criterionIds?: string[];
} = {}) {
  const currentSpecDigest = assertDigestShape(specDigest, "context.specDigest");
  const currentHead = normalizeHeadSha(headSha, "context.headSha");
  const currentContentDigest = assertDigestShape(contentDigest, "context.contentDigest");
  const fullCriteria = normalizeIdSet(criterionIds, "context.criterionIds");
  if (fullCriteria.size === 0) {
    throw new Error("context.criterionIds must be the non-empty complete criterion set (fail closed)");
  }

  if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
    throw new Error("spec-authority decision must be an object");
  }
  // Parsed JSON; the object check is above and every field is checked below.
  const d = (decision) as Record<string, any>;
  if (!Number.isInteger(d.index) || (d.index) as number < 0) {
    throw new Error("spec-authority decision.index must be a non-negative integer");
  }
  if (!SPEC_AUTHORITY_OUTCOME_VALUES.includes(d.outcome)) {
    throw new Error(
      `spec-authority decision.outcome must be one of: ${SPEC_AUTHORITY_OUTCOME_VALUES.join(", ")}`,
    );
  }
  // Revision identities must be pinned AND current. A stale specDigest/headSha/
  // contentDigest fails closed — a decision made against an old revision must
  // never authorize a fix or a gate transition at the current one.
  if (assertDigestShape(d.specDigest, "decision.specDigest") !== currentSpecDigest) {
    throw new Error("SPEC-AUTHORITY-STALE-REVISION-FAIL-CLOSED: decision.specDigest is stale/mismatched — re-decide against the current spec (fail closed)");
  }
  if (normalizeHeadSha(d.headSha, "decision.headSha") !== currentHead) {
    throw new Error("SPEC-AUTHORITY-STALE-REVISION-FAIL-CLOSED: decision.headSha is stale/mismatched — re-decide against the current head (fail closed)");
  }
  if (assertDigestShape(d.contentDigest, "decision.contentDigest") !== currentContentDigest) {
    throw new Error("SPEC-AUTHORITY-STALE-REVISION-FAIL-CLOSED: decision.contentDigest is stale/mismatched — re-decide against the current content (fail closed)");
  }
  if (typeof d.rationale !== "string" || d.rationale.trim().length === 0) {
    throw new Error("spec-authority decision.rationale must be a non-empty string");
  }

  // WHOLE-SPEC evaluation: checkedCriteria must cover EVERY criterion id. A
  // partial / supportive-only subset cannot produce a valid disposition — this
  // is the deterministic enforcement of "a citation to one supportive criterion
  // is insufficient".
  const checked = normalizeIdSet(d.checkedCriteria, "decision.checkedCriteria");
  const foreign = [...checked].filter((id) => !fullCriteria.has(id));
  if (foreign.length > 0) {
    throw new Error(`spec-authority decision.checkedCriteria names unknown criterion id(s): ${foreign.join(", ")}`);
  }
  const uncovered = [...fullCriteria].filter((id) => !checked.has(id));
  if (uncovered.length > 0) {
    throw new Error(`SPEC-AUTHORITY-WHOLE-SPEC-EVAL: decision did not evaluate the whole spec, so it cannot produce a valid disposition — uncovered criteria: ${uncovered.join(", ")} (supportive-only/partial citation is insufficient; fail closed)`);
  }

  // The two conflict outcomes require explicit conflict evidence: a non-empty
  // conflictingCriteria drawn from the spec. Autonomous rejection is only
  // legitimate when it names what the finding/remedy conflicts with.
  const isConflict = SPEC_AUTHORITY_CONFLICT_OUTCOMES.includes(d.outcome);
  let conflictingCriteria: string[] = [];
  if (isConflict) {
    // Absent, non-array, and empty all mean "no conflict evidence". Route them
    // to the named rule (not the generic id-set shape error) so a human hitting
    // this is pointed at the fix — populate the field — rather than a hand-edit;
    // naming the criteria in `rationale` prose alone does not satisfy it.
    if (!Array.isArray(d.conflictingCriteria) || d.conflictingCriteria.length === 0) {
      throw new Error(`SPEC-AUTHORITY-CONFLICT-EVIDENCE: ${d.outcome} decision requires a non-empty conflictingCriteria array of criterion ids (explicit conflict evidence; naming them in rationale prose alone does not satisfy it; fail closed)`);
    }
    const conflicts = normalizeIdSet(d.conflictingCriteria, "decision.conflictingCriteria");
    const unknownConflicts = [...conflicts].filter((id) => !fullCriteria.has(id));
    if (unknownConflicts.length > 0) {
      throw new Error(`spec-authority decision.conflictingCriteria names unknown criterion id(s): ${unknownConflicts.join(", ")}`);
    }
    conflictingCriteria = [...conflicts];
  } else if (d.conflictingCriteria !== undefined && d.conflictingCriteria !== null) {
    // A non-conflict outcome must not smuggle a conflict list.
    throw new Error(`spec-authority ${d.outcome} decision must not carry conflictingCriteria`);
  }

  // valid_compliant must name the authorized (compliant) remediation. The fixer
  // may choose among compliant alternatives, but the judge authorizes a concrete
  // compliant direction, not a blank check.
  let authorizedRemediation;
  if (d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT) {
    if (typeof d.authorizedRemediation !== "string" || d.authorizedRemediation.trim().length === 0) {
      throw new Error("spec-authority valid_compliant decision requires a non-empty authorizedRemediation");
    }
    authorizedRemediation = d.authorizedRemediation.trim();
  }
  const remediationScope = d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT ? validateRemediationScope(d) : {};

  const rejectedRemediations = Array.isArray(d.rejectedRemediations)
    ? d.rejectedRemediations.filter((r: unknown) => typeof r === "string" && r.trim().length > 0).map((r: string) => r.trim())
    : [];

  return {
    index: d.index,
    outcome: d.outcome,
    specDigest: currentSpecDigest,
    headSha: currentHead,
    contentDigest: currentContentDigest,
    checkedCriteria: [...checked],
    conflictingCriteria,
    rationale: d.rationale.trim(),
    ...(authorizedRemediation ? { authorizedRemediation } : {}),
    ...remediationScope,
    ...(rejectedRemediations.length > 0 ? { rejectedRemediations } : {}),
    requiresHumanDecision: outcomeRequiresHumanDecision(d.outcome),
  };
}

/**
 * Validate a full spec-authority verdict block (the per-run judge record that
 * accompanies the relevance verdict): the pinned run identities plus one
 * validated decision per finding. Fail-closed: every finding index must be
 * disposed exactly once, and any `spec_cannot_decide` decision surfaces
 * `humanDecisionRequired`; the caller holds those findings as pending a human decision.
 *
 * @param {unknown} verdict — { specDigest, headSha, contentDigest, decisions: [...] }
 * @param {object} context
 * @param {number} context.findingsCount — number of findings the verdict must cover
 * @param {string[]} context.criterionIds — the complete criterion id set
 * @param {Array<number|undefined>} [context.clusterIds] — per-finding ledger clusterId by position; a decision keyed by a cluster's index is expanded to every member finding
 * @returns {{ specDigest: string, headSha: string, contentDigest: string,
 *   decisions: object[], humanDecisionRequired: boolean,
 *   humanDecisionIndices: number[], outcomeCounts: Record<string, number> }}
 */
export function validateSpecAuthorityVerdict(verdict: unknown, { findingsCount, criterionIds, clusterIds }: {
  findingsCount?: number;
  criterionIds?: string[];
  clusterIds?: (number | undefined)[];
} = {}) {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) {
    throw new Error("spec-authority verdict must be an object");
  }
  // Parsed JSON; every field is checked below.
  const v = (verdict) as Record<string, unknown>;
  const specDigest = assertDigestShape(v.specDigest, "verdict.specDigest");
  const headSha = normalizeHeadSha(v.headSha, "verdict.headSha");
  const contentDigest = assertDigestShape(v.contentDigest, "verdict.contentDigest");
  // The next check refuses a missing count, so each later `!` is safe.
  if (!Number.isInteger(findingsCount) || findingsCount! < 0) {
    throw new Error("context.findingsCount must be a non-negative integer");
  }
  if (!Array.isArray(v.decisions)) {
    throw new Error("spec-authority verdict.decisions must be an array");
  }
  const decisions = [];
  const seen = new Set();
  const outcomeCounts = Object.fromEntries(SPEC_AUTHORITY_OUTCOME_VALUES.map((o) => [o, 0]));
  const humanDecisionIndices = [];
  for (const raw of v.decisions) {
    const decision = validateSpecAuthorityDecision(raw, { specDigest, headSha, contentDigest, criterionIds });
    if (decision.index >= findingsCount!) {
      throw new Error(`spec-authority decision index ${decision.index} is out of range (findings has ${findingsCount} entries)`);
    }
    if (seen.has(decision.index)) {
      throw new Error(`spec-authority verdict has a duplicate decision for finding index ${decision.index}`);
    }
    seen.add(decision.index);
    outcomeCounts[decision.outcome] += 1;
    if (decision.requiresHumanDecision) humanDecisionIndices.push(decision.index);
    decisions.push(decision);
  }
  // The judge keys a decision by clusterId; expand it to every member finding.
  // Expand only a well-formed stamp: every entry an integer naming a representative that names itself.
  const wellFormed = Array.isArray(clusterIds)
    // Number.isInteger is true for a number only; wellFormed implies clusterIds is an array.
    && Array.from({ length: findingsCount! }, (_, i) => clusterIds[i]).every((id) => Number.isInteger(id) && clusterIds[id as number] === id);
  const byIndex = new Map(decisions.map((d) => [d.index, d]));
  for (let i = 0; i < findingsCount!; i += 1) {
    const clusterDecision = wellFormed ? byIndex.get(clusterIds![i] as number) : undefined;
    if (!clusterDecision || clusterDecision.index === i) continue;
    const own = byIndex.get(i);
    if (own) {
      if (own.outcome !== clusterDecision.outcome) {
        const error: Error & { code?: string } = new Error(
          `spec-authority cluster ${clusterDecision.index} decides ${clusterDecision.outcome} but member finding ${i} has its own decision ${own.outcome} (fail closed; refusal rule SPEC-AUTHORITY-CLUSTER-EXPANSION)`,
        );
        error.code = "spec_authority_cluster_conflict";
        throw error;
      }
      continue;
    }
    decisions.push({ ...clusterDecision, index: i });
    seen.add(i);
    outcomeCounts[clusterDecision.outcome] += 1;
    if (clusterDecision.requiresHumanDecision) humanDecisionIndices.push(i);
  }
  const uncovered: number[] = [];
  for (let i = 0; i < findingsCount!; i += 1) {
    if (!seen.has(i)) uncovered.push(i);
  }
  if (uncovered.length > 0) {
    const error: Error & { code?: string } = new Error(
      `spec-authority verdict does not dispose ${uncovered.length} finding(s) (indexes: ${uncovered.join(", ")}) — every finding needs a whole-spec outcome (fail closed; refusal rule SPEC-AUTHORITY-CLUSTER-EXPANSION)`,
    );
    error.code = "spec_authority_uncovered_finding";
    throw error;
  }
  // Canonical ordering: sort by finding index so a verdict's decisions,
  // humanDecisionIndices, and any downstream join (e.g. the human-decision
  // reason string) are byte-stable regardless of the input's submission order —
  // required for cross-harness determinism.
  decisions.sort((a, b) => a.index - b.index);
  humanDecisionIndices.sort((a, b) => a - b);
  return {
    specDigest,
    headSha,
    contentDigest,
    decisions,
    humanDecisionRequired: humanDecisionIndices.length > 0,
    humanDecisionIndices,
    outcomeCounts,
  };
}

/**
 * Dispose every spec-authority `finding_conflicts` finding `reject`, whatever
 * its relevance disposition. Mutates the judge-enriched findings in place; the
 * judge pass and the durable findings-log writer share it so the ledger's
 * `judgeDisposition` matches what the judge pass enforces.
 *
 * @param {object[]} findings — judge-enriched findings, indexed as the verdict
 * @param {Iterable<number>} conflictIndices — the `finding_conflicts` indexes
 * @returns {object[]} the same `findings` array
 */
export function rejectFindingConflicts(findings: any[], conflictIndices: Iterable<number>) {
  const rejected = new Set(conflictIndices);
  for (const [i, f] of findings.entries()) {
    if (rejected.has(i) && f.judgeDisposition !== "reject") {
      f.judgeRationale = `spec-authority finding_conflicts: rejected against the spec (was relevance-${f.judgeDisposition}) — ${f.judgeRationale ?? ""}`.trim();
      f.judgeDisposition = "reject";
      f.judgeReason = "finding_conflicts (the finding conflicts with the spec)";
    }
  }
  return findings;
}

/** The operator recovery of an open human spec decision; the judge-pass stop and the findings-log refusal share it. */
export const HUMAN_DECISION_RECOVERY = "operator: answer the decision in an Acceptance criteria, Definition of done, Non-goals or scope row of the spec, then rerun the round";

/**
 * Keep every `spec_cannot_decide` finding an open act item, marked as pending a
 * human spec decision. Mutates in place; the judge pass and the findings-log
 * writer share it. A pending item is open but never reaches the fixer.
 *
 * @param {object[]} findings — judge-enriched findings, indexed as the verdict
 * @param {Iterable<number>} indices — the `spec_cannot_decide` indexes
 * @returns {object[]} the same `findings` array
 */
export function markPendingHumanDecisions(findings: any[], indices: Iterable<number>) {
  const pending = new Set(indices);
  for (const [i, f] of findings.entries()) {
    if (!pending.has(i)) continue;
    f.pendingHumanDecision = true;
    f.judgeDisposition = "act";
    f.judgeRationale = `spec-authority spec_cannot_decide: pending human spec decision — ${f.judgeRationale ?? ""}`.trim();
  }
  return findings;
}

/**
 * Resolve which prior criterion approvals survive a revision change. This is the
 * one authority for both invalidation rules:
 *
 *  - SPEC CHANGE (currentSpecDigest !== priorSpecDigest): a human-approved spec
 *    change stales EVERY prior-derived approval. Nothing carries; all must be
 *    re-established against the new spec.
 *  - CONTENT CHANGE (same specDigest, a fixer push): only the approvals for the
 *    criteria whose covered content the push changed (`affectedCriteria`) are
 *    stale. An unaffected criterion carries forward ONLY when `carryForwardProof`
 *    positively proves BOTH its governing spec text is unchanged AND its covered
 *    surface is unchanged. Missing/incomplete/false proof for an unaffected
 *    criterion fails closed to fresh review (stale).
 *
 * Fully deterministic and fail-closed. Unknown impact always stales.
 *
 * @param {object} input
 * @param {string} input.priorSpecDigest
 * @param {string} input.currentSpecDigest
 * @param {string[]} input.priorApprovedCriteria — criterion ids approved under the prior revision
 * @param {string[]} [input.affectedCriteria] — ids whose covered content the push changed
 * @param {Record<string, { specTextUnchanged?: boolean, coveredSurfaceUnchanged?: boolean }>} [input.carryForwardProof]
 * @returns {{ specChanged: boolean, stale: string[], carried: string[], reasons: Record<string, string> }}
 */
export function resolveCriterionInvalidation({
  priorSpecDigest,
  currentSpecDigest,
  priorApprovedCriteria,
  affectedCriteria = [],
  carryForwardProof = {},
}: {
  priorSpecDigest?: string;
  currentSpecDigest?: string;
  priorApprovedCriteria?: string[];
  affectedCriteria?: string[];
  carryForwardProof?: Record<string, { specTextUnchanged?: boolean; coveredSurfaceUnchanged?: boolean }>;
} = {}) {
  const prior = assertDigestShape(priorSpecDigest, "priorSpecDigest");
  const current = assertDigestShape(currentSpecDigest, "currentSpecDigest");
  const approved = [...normalizeIdSet(priorApprovedCriteria, "priorApprovedCriteria")];
  const reasons: Record<string, string> = {};

  if (prior !== current) {
    // Human-approved spec change: a new specDigest invalidates every derived
    // approval. Nothing carries.
    for (const id of approved) reasons[id] = "spec_digest_changed — prior approval derived from a superseded spec revision";
    return { specChanged: true, stale: approved, carried: [], reasons };
  }

  const affected = normalizeIdSet(affectedCriteria, "affectedCriteria");
  const stale: string[] = [];
  const carried: string[] = [];
  for (const id of approved) {
    if (affected.has(id)) {
      stale.push(id);
      reasons[id] = "fixer push changed content covered by this criterion — approval stale, fresh review required";
      continue;
    }
    const proof = carryForwardProof[id];
    const proven =
      proof && typeof proof === "object" &&
      proof.specTextUnchanged === true &&
      proof.coveredSurfaceUnchanged === true;
    if (proven) {
      carried.push(id);
      reasons[id] = "carried forward — proven spec text unchanged and covered surface unchanged";
    } else {
      stale.push(id);
      reasons[id] = "unaffected but carry-forward not positively proven (spec text and/or covered surface unproven) — fail closed to fresh review";
    }
  }
  return { specChanged: false, stale, carried, reasons };
}

/**
 * AC1 (ADR 0061): the ONE shared identity-stamp helper every
 * gate/fixer record writer threads its revision identity + checked criteria
 * through, so the writers cannot drift from independently-recomputed fields.
 * Validates the pinned trio (reusing {@link assertDigestShape} /
 * {@link normalizeHeadSha}) plus the checked criteria (reusing
 * {@link normalizeIdSet}, sorted for byte-stable determinism), and returns a
 * NEW object — never mutates `record` — with the stamp nested under a
 * `specAuthority` key so it can never collide with a writer's own fields.
 * Fail-closed: throws on a missing/invalid identity rather than silently
 * stamping a partial/malformed trio.
 *
 * @param {object} record — the record to stamp (spread into the returned copy)
 * @param {object} identity
 * @param {string} identity.specDigest
 * @param {string} identity.headSha
 * @param {string} identity.contentDigest
 * @param {string[]} identity.checkedCriteria
 * @returns {object} `{ ...record, specAuthority: { specDigest, headSha, contentDigest, checkedCriteria } }`
 */
export function stampSpecAuthorityIdentity(record: unknown, { specDigest, headSha, contentDigest, checkedCriteria }: {
  specDigest?: string;
  headSha?: string;
  contentDigest?: string;
  checkedCriteria?: string[];
} = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new Error("stampSpecAuthorityIdentity: record must be an object");
  }
  const stampedSpecDigest = assertDigestShape(specDigest, "specDigest");
  const stampedHeadSha = normalizeHeadSha(headSha);
  const stampedContentDigest = assertDigestShape(contentDigest, "contentDigest");
  const checked = [...normalizeIdSet(checkedCriteria, "checkedCriteria")].sort();
  return {
    ...record,
    specAuthority: {
      specDigest: stampedSpecDigest,
      headSha: stampedHeadSha,
      contentDigest: stampedContentDigest,
      checkedCriteria: checked,
    },
  };
}

// ---------------------------------------------------------------------------
// AC7 (ADR 0061): pure affected-criteria producer
// ---------------------------------------------------------------------------

// ponytail: minimal glob subset — exact path, a `dir/**` prefix, or a single
// `*` (matches any run of non-`/` characters) within one path segment. Every
// OTHER character, including every other regex metacharacter (`?`, `.`, `+`,
// `(`, `)`, `[`, `]`, `{`, `}`, `^`, `$`, `|`), is matched LITERALLY — a glob
// is never handed to RegExp unescaped. No glob/minimatch/picomatch util
// exists in this repo (checked packages/core/src and
// analysis/change-classifier.mts); upgrade to picomatch/minimatch if a
// coverage map ever needs a richer subset (brace expansion, mid-pattern `**`).
function matchesCoverageGlob(pattern: string, filePath: string) {
  if (pattern === filePath) return true;
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3);
    return filePath === prefix || filePath.startsWith(`${prefix}/`);
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\?]/gu, "\\$&").replace(/\*/gu, "[^/]*");
    return new RegExp(`^${escaped}$`, "u").test(filePath);
  }
  return false;
}

/**
 * Pure, fail-closed producer: map a fixer push's changed paths to the
 * criteria whose declared coverage they touch. A changed path matching >=1
 * criterion's glob(s) marks those criteria affected. A changed path matching
 * ZERO criteria fails closed: it is recorded in `unmatchedPaths` and sets
 * `uncertain: true` so the caller (the judge-pass bridge) treats every
 * prior-approved criterion as affected (the pre-existing all-stale fallback)
 * instead of silently under-staling an unmapped change.
 *
 * @param {object} input
 * @param {string[]} input.changedPaths — repo-relative paths a fixer push changed
 * @param {Record<string, string[]>} input.criterionCoverage — criterionId -> glob pattern array
 * @returns {{ affectedCriteria: string[], uncertain: boolean, unmatchedPaths: string[] }}
 */
export function resolveAffectedCriteria({ changedPaths, criterionCoverage }: { changedPaths?: unknown; criterionCoverage?: unknown } = {}) {
  if (!Array.isArray(changedPaths)) {
    throw new Error("changedPaths must be an array of repo-relative path strings");
  }
  const paths = changedPaths.map((p, i) => {
    if (typeof p !== "string" || p.trim().length === 0) {
      throw new Error(`changedPaths[${i}] must be a non-empty string`);
    }
    return p.trim();
  });
  if (!criterionCoverage || typeof criterionCoverage !== "object" || Array.isArray(criterionCoverage)) {
    throw new Error("criterionCoverage must be an object mapping criterionId -> glob pattern array");
  }
  const coverageEntries = Object.entries(criterionCoverage).map(([rawCriterionId, globs]): [string, string[]] => {
    const criterionId = rawCriterionId.trim();
    if (criterionId.length === 0) {
      throw new Error("criterionCoverage keys must be non-empty criterion id strings");
    }
    if (!Array.isArray(globs)) {
      throw new Error(`criterionCoverage[${JSON.stringify(rawCriterionId)}] must be an array of glob strings`);
    }
    const patterns = globs.map((g, i) => {
      if (typeof g !== "string" || g.trim().length === 0) {
        throw new Error(`criterionCoverage[${JSON.stringify(rawCriterionId)}][${i}] must be a non-empty glob string`);
      }
      return g.trim();
    });
    return [criterionId, patterns];
  });

  const affected = new Set<string>();
  const unmatchedPaths: string[] = [];
  for (const filePath of paths) {
    let matchedAny = false;
    for (const [criterionId, patterns] of coverageEntries) {
      if (patterns.some((pattern) => matchesCoverageGlob(pattern, filePath))) {
        affected.add(criterionId);
        matchedAny = true;
      }
    }
    if (!matchedAny) unmatchedPaths.push(filePath);
  }
  return {
    affectedCriteria: [...affected].sort(),
    uncertain: unmatchedPaths.length > 0,
    unmatchedPaths,
  };
}

/**
 * Convenience: extract a `{ acceptanceCriteria, definitionOfDone, nonGoals }`
 * spec from a canonical tracker issue body, reusing the shared section +
 * checklist/matrix parsers so the spec digest is computed from exactly the
 * content the refinement gate already recognizes as AUTHORITATIVE. Returns the
 * raw (un-normalized) lists; pass the result to {@link computeSpecDigest} /
 * {@link normalizeSpec}.
 *
 * The AC/DoD source is the authoritative AC→DoD mapping MATRIX
 * (`detectAcDodMatrix`, reused byte-identical from
 * `issue-refinement-artifact.mts`) when the body carries one that parses as
 * valid; the list-form checklists (`extractChecklistItems`) are a redundant
 * presentation projection of that same matrix and are read only as the
 * fail-closed fallback for older issue bodies with no matrix at all.
 * A checklist-only edit that projects an unchanged matrix therefore never
 * touches `specDigest`; any edit that changes the matrix itself still does.
 * Non-goals always come from the Non-goals section — the matrix does not
 * carry them. Sections are read at any heading level (`readSpecSectionBodies`),
 * so a `###` body yields the same spec as its `##` form.
 *
 * @param {string} body — the tracker issue markdown body
 * @returns {{ acceptanceCriteria: string[], definitionOfDone: string[], nonGoals: string[] }}
 */
export function extractSpecFromBody(body: string) {
  const sectionBodies = readSpecSectionBodies(body);
  const nonGoals = sectionBodies.nonGoals ? extractChecklistItems(sectionBodies.nonGoals) : [];

  const matrix = detectAcDodMatrix(body);
  if (matrix.found && matrix.valid && matrix.rows.length > 0) {
    return {
      acceptanceCriteria: matrix.rows.map((row) => row.criterion).filter(Boolean),
      definitionOfDone: matrix.rows.map((row) => row.evidence).filter(Boolean),
      nonGoals,
    };
  }

  // Fallback: no positively-parseable matrix — hash the checklist projection
  // (prior behavior) rather than an empty/weaker AC/DoD surface.
  return {
    acceptanceCriteria: sectionBodies.acceptanceCriteria ? extractChecklistItems(sectionBodies.acceptanceCriteria) : [],
    definitionOfDone: sectionBodies.definitionOfDone ? extractChecklistItems(sectionBodies.definitionOfDone) : [],
    nonGoals,
  };
}

/** The spec shape a gate round requires, named in every missing-spec refusal. */
export const EXPECTED_SPEC_SHAPE =
  "an Acceptance criteria section and a Definition of done section at any heading level, each with `- [ ]` checkbox items or top-level `- ` bullets (or an AC/DoD matrix); a PR-body spec must use `- [ ]` checkbox items (validatePrBodySpec)";

/**
 * {@link extractSpecFromBody}, failing closed when the body yields no AC or no
 * DoD. The error names {@link EXPECTED_SPEC_SHAPE}, so a gate round that cannot
 * derive its spec stops with an actionable message instead of no verdict.
 * @param {string} body
 * @returns {{ acceptanceCriteria: string[], definitionOfDone: string[], nonGoals: string[] }}
 */
export function requireSpecFromBody(body: string) {
  const spec = extractSpecFromBody(body);
  const missing = [
    ...(spec.acceptanceCriteria.length === 0 ? ["acceptance criteria"] : []),
    ...(spec.definitionOfDone.length === 0 ? ["definition of done"] : []),
  ];
  if (missing.length > 0) {
    throw new Error(`spec body has no ${missing.join(" and no ")}; expected ${EXPECTED_SPEC_SHAPE}`);
  }
  return spec;
}

// Verbatim paragraph and top-level-bullet excerpts of a PR description, in source order.
// Headings and blank lines end an excerpt and are never excerpts themselves, so a template
// of empty headings yields none. Indented lines continue the open bullet.
function extractScopeExcerpts(body: string) {
  const excerpts: string[] = [];
  let open: string[] | null = null;
  const flush = () => {
    if (open) excerpts.push(open.join("\n"));
    open = null;
  };
  for (const line of body.replace(/<!--[\s\S]*?-->/gu, "").split(/\r?\n/u)) {
    if (line.trim() === "" || /^\s{0,3}#{1,6}(?:\s|$)/u.test(line)) {
      flush();
    } else if (open && !/^(?:[-*+]|\d+[.)])\s/u.test(open[0]) && /^\s{0,3}(?:-{3,}|={3,})\s*$/u.test(line)) {
      // Setext underline: the paragraph above is a heading, so it is not an excerpt.
      // A list item is never a setext heading; there `---` is a thematic break.
      open.pop();
      flush();
    } else if (/^(?:[-*+]|\d+[.)])\s/u.test(line)) {
      flush();
      open = [line];
    } else if (open) {
      open.push(line);
    } else {
      open = [line];
    }
  }
  flush();
  // Template boilerplate (empty checkboxes, rules, fences) carries no scope text.
  const boilerplate = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\[[ xX]\]|-{3,}|\*{3,}|_{3,}|`{3,}[\w-]*|~{3,}[\w-]*)?\s*$/u;
  return excerpts
    .map((excerpt) => excerpt.split("\n").filter((line) => !boilerplate.test(line)).join("\n"))
    .filter((excerpt) => normalizeCriterionText(excerpt).length > 0);
}

/**
 * Resolve a PR description into the review gate's spec: a formal spec when it passes
 * {@link requireSpecFromBody} (`pr_body`), else a `pr_scope` spec built from its readable text,
 * else `none` (no usable text after HTML comments and empty template headings are stripped).
 * Explicit AC/DoD/Non-goals items are carried verbatim into their own categories; nothing is
 * fabricated and scope text is never projected into `acceptanceCriteria`.
 * @param {string} body
 * @returns {{ specSource: "pr_body"|"pr_scope", spec: object } | { specSource: "none", reason: "no_usable_scope" }}
 */
export function resolvePrDescriptionSpec(body: string) {
  try {
    return { specSource: "pr_body", spec: requireSpecFromBody(body) };
  } catch {
    // not a formal spec; fall through to the scope resolution below
  }
  const scope = extractScopeExcerpts(body);
  if (scope.length === 0) return { specSource: "none", reason: "no_usable_scope" };
  return { specSource: "pr_scope", spec: { ...extractSpecFromBody(body), specKind: PR_SCOPE_SPEC_KIND, scope } };
}

/**
 * The one spec-source branch shared by spec-context.mjs and the gate context builder: a PR description resolves through
 * {@link resolvePrDescriptionSpec} (which may report no spec), any other body must be a formal spec and throws otherwise.
 */
export function resolveSpecFromBody(body: string, { prDescription = false, specSource = "issue" } = {}) {
  return prDescription ? resolvePrDescriptionSpec(body) : { specSource, spec: requireSpecFromBody(body) };
}

/** The digest of a body's spec, or null when it holds none. Throws on a non-formal issue body. */
export function specDigestFromBody(body: string, options?: { prDescription?: boolean; specSource?: string }) {
  const { spec } = resolveSpecFromBody(body, options);
  return spec ? computeSpecDigest(spec) : null;
}
