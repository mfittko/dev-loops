import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import {
  SPEC_AUTHORITY_OUTCOMES,
  SPEC_AUTHORITY_OUTCOME_VALUES,
  SPEC_AUTHORITY_CONFLICT_OUTCOMES,
  HUMAN_SPEC_DECISION_OUTCOME,
  outcomeRequiresHumanDecision,
  normalizeSpec,
  specCriterionIds,
  computeSpecDigest,
  computeContentDigest,
  buildRevisionIdentity,
  validateSpecAuthorityDecision,
  validateSpecAuthorityVerdict,
  resolveCriterionInvalidation,
  resolveAffectedCriteria,
  stampSpecAuthorityIdentity,
  extractSpecFromBody,
  requireSpecFromBody,
  resolvePrDescriptionSpec,
  EXPECTED_SPEC_SHAPE,
} from "@dev-loops/core/loop/spec-authority";
import { detectAcDodMatrix, validatePrBodySpec, extractChecklistItems } from "../src/loop/issue-refinement-artifact.mjs";
import { extractSection } from "../src/loop/markdown-sections.mjs";

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

const SPEC = {
  acceptanceCriteria: ["Remove repetitive A/B contrast scaffolding", "Ship a working demo"],
  definitionOfDone: ["npm run verify passes"],
  nonGoals: ["Do not flatten the decks' voice or product identity"],
};

function identities(spec = SPEC, headSha = HEAD_A, content = "impl-v1") {
  return buildRevisionIdentity({ spec, headSha, content });
}

function wholeSpecDecision(spec, overrides = {}) {
  return {
    index: 0,
    outcome: SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT,
    checkedCriteria: specCriterionIds(spec),
    rationale: "evaluated against the whole spec",
    authorizedRemediation: "apply the compliant fix",
    defectClass: "stale wording",
    siteQuery: "git grep -n 'old wording'",
    ...overrides,
  };
}

describe("revision identities", () => {
  test("specDigest is deterministic and normalization-stable", () => {
    const a = computeSpecDigest(SPEC);
    const reordered = { ...SPEC, acceptanceCriteria: SPEC.acceptanceCriteria.map((s) => `  ${s}  `) };
    assert.equal(computeSpecDigest(reordered), a, "whitespace-only variation must not change the digest");
    assert.match(a, /^sha256:[0-9a-f]{64}$/);
  });

  test("a spec text change yields a new specDigest", () => {
    const changed = { ...SPEC, acceptanceCriteria: [...SPEC.acceptanceCriteria, "New AC"] };
    assert.notEqual(computeSpecDigest(changed), computeSpecDigest(SPEC));
  });

  test("specDigest is never derived from headSha; content digest is a distinct identity", () => {
    const { specDigest, headSha, contentDigest } = identities();
    assert.notEqual(specDigest, contentDigest);
    assert.ok(!specDigest.includes(headSha), "specDigest must not embed the head SHA");
    // Reviewing the same spec at a different head does not change the specDigest.
    const other = buildRevisionIdentity({ spec: SPEC, headSha: HEAD_B, content: "impl-v1" });
    assert.equal(other.specDigest, specDigest);
    // A content change moves the content digest but not the spec digest.
    const contentChanged = buildRevisionIdentity({ spec: SPEC, headSha: HEAD_A, content: "impl-v2" });
    assert.equal(contentChanged.specDigest, specDigest);
    assert.notEqual(contentChanged.contentDigest, contentDigest);
  });

  test("specCriterionIds always normalizes — a raw spec with empty items does not yield phantom ids that diverge from the digest", () => {
    const raw = {
      acceptanceCriteria: ["real ac", "   ", "second ac"],
      definitionOfDone: [""],
      nonGoals: ["  keep voice  "],
    };
    // The empty/whitespace items are dropped, so ids match the normalized shape
    // (2 AC + 0 DoD + 1 non-goal), NOT the raw array lengths.
    assert.deepEqual(specCriterionIds(raw), ["ac:0", "ac:1", "ng:0"]);
    // And the id count matches computeSpecDigest's normalized view of the same input.
    assert.equal(specCriterionIds(raw).length, specCriterionIds(normalizeSpec(raw)).length);
  });

  test("normalizeSpec fails closed on a spec with no acceptance criteria", () => {
    assert.throws(() => normalizeSpec({ acceptanceCriteria: [], definitionOfDone: ["x"], nonGoals: [] }), /no acceptance criteria/);
  });

  test("buildRevisionIdentity rejects a non-hex head SHA", () => {
    assert.throws(() => buildRevisionIdentity({ spec: SPEC, headSha: "not-a-sha", content: "x" }), /hex git SHA/);
  });

  test("buildRevisionIdentity fails closed when specDigest and contentDigest collide", () => {
    const d = computeSpecDigest(SPEC);
    assert.throws(() => buildRevisionIdentity({ specDigest: d, headSha: HEAD_A, contentDigest: d }), /distinct identities/);
  });

  test("buildRevisionIdentity fails closed when specDigest is the head SHA", () => {
    assert.throws(
      () => buildRevisionIdentity({ specDigest: `sha256:${HEAD_A.padEnd(64, "0")}`, headSha: HEAD_A.padEnd(64, "0"), content: "x" }),
      /must not be derived from|embed headSha/,
    );
  });

  test("buildRevisionIdentity rejects a specDigest that EMBEDS a normal 40-hex head SHA (guard is not a no-op)", () => {
    const sha = "a".repeat(40);
    // A 64-hex body that embeds the 40-hex head SHA — the exact-equality-only
    // guard would have missed this; the substring guard catches it.
    const embedding = `sha256:${sha}${"b".repeat(24)}`;
    assert.throws(() => buildRevisionIdentity({ specDigest: embedding, headSha: sha, content: "x" }), /embed headSha/);
  });
});

describe("whole-spec judge disposition", () => {
  test("all four named outcomes are exported and only spec_cannot_decide escalates", () => {
    assert.deepEqual(
      SPEC_AUTHORITY_OUTCOME_VALUES,
      ["valid_compliant", "finding_conflicts", "remediation_conflicts", "spec_cannot_decide"],
    );
    assert.equal(HUMAN_SPEC_DECISION_OUTCOME, "spec_cannot_decide");
    assert.equal(outcomeRequiresHumanDecision("spec_cannot_decide"), true);
    for (const o of ["valid_compliant", "finding_conflicts", "remediation_conflicts"]) {
      assert.equal(outcomeRequiresHumanDecision(o), false);
    }
  });

  test("a supportive-only / partial criterion citation cannot produce a valid disposition", () => {
    const id = identities();
    const partial = {
      ...wholeSpecDecision(SPEC),
      ...id,
      checkedCriteria: ["ac:0"], // only one supportive criterion
    };
    assert.throws(
      () => validateSpecAuthorityDecision(partial, { ...id, criterionIds: specCriterionIds(SPEC) }),
      /whole spec|uncovered/,
    );
  });

  test("a whole-spec valid_compliant decision is accepted", () => {
    const id = identities();
    const decision = { ...wholeSpecDecision(SPEC), ...id };
    const out = validateSpecAuthorityDecision(decision, { ...id, criterionIds: specCriterionIds(SPEC) });
    assert.equal(out.outcome, "valid_compliant");
    assert.equal(out.requiresHumanDecision, false);
    assert.equal(out.authorizedRemediation, "apply the compliant fix");
  });

  test("valid_compliant requires an authorized (compliant) remediation", () => {
    const id = identities();
    const decision = { ...wholeSpecDecision(SPEC), ...id, authorizedRemediation: "" };
    assert.throws(() => validateSpecAuthorityDecision(decision, { ...id, criterionIds: specCriterionIds(SPEC) }), /authorizedRemediation/);
  });

  describe("remediation scope (defect class and site query)", () => {
    const validate = (overrides) => {
      const id = identities();
      return validateSpecAuthorityDecision({ ...wholeSpecDecision(SPEC, overrides), ...id }, { ...id, criterionIds: specCriterionIds(SPEC) });
    };

    test("rejects a remedyKind outside evidence_only and pr_body, with or without a site", () => {
      assert.throws(() => validate({ remedyKind: "other" }), /remedyKind must be one of: evidence_only, pr_body/);
      assert.equal(validate({ remedyKind: "pr_body", defectClass: undefined, siteQuery: undefined }).remedyKind, "pr_body");
    });

    test("rejects an act remediation without a defect class", () => {
      assert.throws(() => validate({ defectClass: undefined }), /defectClass/);
      assert.throws(() => validate({ defectClass: "  " }), /defectClass/);
    });

    test("rejects an act remediation without a site query", () => {
      assert.throws(() => validate({ siteQuery: undefined }), /siteQuery/);
      assert.throws(() => validate({ siteQuery: "" }), /siteQuery/);
    });

    test("carries the class and query onto the normalized decision", () => {
      const out = validate({});
      assert.equal(out.defectClass, "stale wording");
      assert.equal(out.siteQuery, "git grep -n 'old wording'");
      assert.equal(out.defectKind, "other");
    });

    test("a matcher defect lists accepted and rejected input forms", () => {
      assert.throws(() => validate({ defectKind: "matcher" }), /acceptedForms/);
      assert.throws(() => validate({ defectKind: "matcher", acceptedForms: ["--ref x"] }), /rejectedForms/);
      const out = validate({ defectKind: "matcher", acceptedForms: ["--ref x", "--ref=x"], rejectedForms: ["prose mention"] });
      assert.deepEqual(out.acceptedForms, ["--ref x", "--ref=x"]);
      assert.deepEqual(out.rejectedForms, ["prose mention"]);
    });

    test("input forms stay verbatim: empty string allowed, no trim", () => {
      const out = validate({ defectKind: "matcher", acceptedForms: [" 1 ", "2"], rejectedForms: ["", "abc"] });
      assert.deepEqual(out.rejectedForms, ["", "abc"]);
      assert.deepEqual(out.acceptedForms, [" 1 ", "2"]);
      assert.deepEqual(validate({ defectKind: "matcher", acceptedForms: ["1"], rejectedForms: [" 12 "] }).rejectedForms, [" 12 "]);
      assert.throws(() => validate({ defectKind: "matcher", acceptedForms: ["1"], rejectedForms: [] }), /rejectedForms/);
      assert.throws(() => validate({ defectKind: "matcher", acceptedForms: ["1"], rejectedForms: ["a", 5] }), /rejectedForms/);
      assert.throws(() => validate({ defectKind: "matcher", acceptedForms: [], rejectedForms: ["a"] }), /acceptedForms/);
    });

    test("doc lag lists every stated surface of the changed rule", () => {
      assert.throws(() => validate({ defectKind: "doc_lag" }), /statedSurfaces/);
      const out = validate({ defectKind: "doc_lag", statedSurfaces: ["PR body scope", "changes fragment", "JSDoc", "hook header", "doc comment"] });
      assert.equal(out.statedSurfaces.length, 5);
    });

    test("form and surface lists must match the defect kind", () => {
      assert.throws(() => validate({ acceptedForms: ["--ref x"], rejectedForms: ["prose"] }), /defectKind/);
      assert.throws(() => validate({ defectKind: "other", acceptedForms: ["--ref x"] }), /defectKind/);
      assert.throws(() => validate({ defectKind: "doc_lag", statedSurfaces: ["s"], rejectedForms: ["p"] }), /defectKind/);
      assert.throws(() => validate({ statedSurfaces: ["PR body scope"] }), /defectKind/);
      assert.throws(() => validate({ defectKind: "matcher", acceptedForms: ["a"], rejectedForms: ["b"], statedSurfaces: ["s"] }), /defectKind/);
      assert.equal(validate({ defectKind: "other", acceptedForms: [], statedSurfaces: null }).defectKind, "other");
    });

    test("an unknown defect kind is rejected", () => {
      assert.throws(() => validate({ defectKind: "other-ish" }), /defectKind/);
    });

    test("conflict outcomes need no site query", () => {
      const out = validate({
        outcome: SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS,
        conflictingCriteria: [specCriterionIds(SPEC)[0]],
        authorizedRemediation: undefined, defectClass: undefined, siteQuery: undefined,
      });
      assert.equal(out.siteQuery, undefined);
    });
  });

  test("conflict outcomes require explicit conflicting criteria", () => {
    const id = identities();
    const base = {
      ...wholeSpecDecision(SPEC),
      ...id,
      outcome: SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS,
      authorizedRemediation: undefined,
    };
    assert.throws(() => validateSpecAuthorityDecision(base, { ...id, criterionIds: specCriterionIds(SPEC) }), /conflictingCriteria/);
    const ok = validateSpecAuthorityDecision(
      { ...base, conflictingCriteria: ["ng:0"] },
      { ...id, criterionIds: specCriterionIds(SPEC) },
    );
    assert.deepEqual(ok.conflictingCriteria, ["ng:0"]);
  });

  test("an absent conflictingCriteria on a conflict outcome routes to the named rule, not the generic id-set error (#2259)", () => {
    const id = identities();
    for (const outcome of SPEC_AUTHORITY_CONFLICT_OUTCOMES) {
      // rationale names the criteria in prose but leaves the machine-checked
      // field absent — the exact producer/enforcer mismatch from PR 2247.
      const rationaleOnly = {
        ...wholeSpecDecision(SPEC),
        ...id,
        outcome,
        authorizedRemediation: undefined,
        rationale: "conflicts with ng:0 (named here in prose only)",
      };
      assert.throws(
        () => validateSpecAuthorityDecision(rationaleOnly, { ...id, criterionIds: specCriterionIds(SPEC) }),
        (err) => {
          assert.match(err.message, /SPEC-AUTHORITY-CONFLICT-EVIDENCE/);
          assert.doesNotMatch(err.message, /must be an array of criterion ids/);
          return true;
        },
        `${outcome} with absent conflictingCriteria must name SPEC-AUTHORITY-CONFLICT-EVIDENCE`,
      );
      // An explicitly empty array is the same "no evidence" case.
      assert.throws(
        () => validateSpecAuthorityDecision({ ...rationaleOnly, conflictingCriteria: [] }, { ...id, criterionIds: specCriterionIds(SPEC) }),
        /SPEC-AUTHORITY-CONFLICT-EVIDENCE/,
      );
      // A present-but-non-array value (e.g. a bare string) is also routed to the
      // named rule — not the generic id-set shape error — before normalizeIdSet
      // runs. Guards against a reorder that would silently reintroduce it.
      assert.throws(
        () => validateSpecAuthorityDecision({ ...rationaleOnly, conflictingCriteria: "ng:0" }, { ...id, criterionIds: specCriterionIds(SPEC) }),
        (err) => {
          assert.match(err.message, /SPEC-AUTHORITY-CONFLICT-EVIDENCE/);
          assert.doesNotMatch(err.message, /must be an array of criterion ids/);
          return true;
        },
        `${outcome} with a bare-string conflictingCriteria must name SPEC-AUTHORITY-CONFLICT-EVIDENCE`,
      );
      // A contract-conformant verdict (populated array) is accepted with no edit.
      const ok = validateSpecAuthorityDecision(
        { ...rationaleOnly, conflictingCriteria: ["ng:0"] },
        { ...id, criterionIds: specCriterionIds(SPEC) },
      );
      assert.equal(ok.outcome, outcome);
      assert.deepEqual(ok.conflictingCriteria, ["ng:0"]);
    }
  });

  test("producer contract and enforcer name the same conflictingCriteria field+shape for both conflict outcomes (divergence guard, #2259)", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const path = await import("node:path");
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Enforcer side: the set of outcomes that REQUIRE conflictingCriteria is
    // exactly the two conflict outcomes, and each fails closed on the named rule
    // when the field is absent.
    assert.deepEqual(
      [...SPEC_AUTHORITY_CONFLICT_OUTCOMES].sort(),
      ["finding_conflicts", "remediation_conflicts"],
    );
    // Producer side: the documented judge contract names conflictingCriteria as
    // a non-empty array requirement for BOTH conflict outcomes, tied to the same
    // enforcer rule. Scope every assertion to the single requirement LINE (not
    // the whole doc) so weakening it — dropping "non-empty", dropping the
    // "of criterion ids" element shape, softening "MUST", or omitting an
    // outcome — fails the guard, not just a full revert. The judge role template
    // is the source (ADR 2482); no mirror ships it.
    for (const rel of ["../../../agents/templates/judge.md"]) {
      const doc = readFileSync(path.resolve(here, rel), "utf8");
      const line = doc.split("\n").find((l) => l.startsWith("Both conflict outcomes"));
      assert.ok(line, `${rel} must carry the conflictingCriteria requirement line`);
      assert.match(line, /MUST carry a non-empty `conflictingCriteria` array of (?:the )?criterion ids/, `${rel} requirement line must pin the full shape: a non-empty conflictingCriteria array OF CRITERION IDS (the element shape the enforcer's normalizeIdSet requires), not merely a non-empty array`);
      assert.match(line, /SPEC-AUTHORITY-CONFLICT-EVIDENCE/, `${rel} requirement line must name the enforcer rule`);
      for (const outcome of SPEC_AUTHORITY_CONFLICT_OUTCOMES) {
        assert.ok(line.includes(`\`${outcome}\``), `${rel} requirement line must name the conflict outcome ${outcome}`);
      }
    }
  });

  test("a non-conflict outcome must not smuggle a conflict list", () => {
    const id = identities();
    const decision = { ...wholeSpecDecision(SPEC), ...id, conflictingCriteria: ["ng:0"] };
    assert.throws(() => validateSpecAuthorityDecision(decision, { ...id, criterionIds: specCriterionIds(SPEC) }), /must not carry conflictingCriteria/);
  });

  test("a stale specDigest / headSha / contentDigest fails closed", () => {
    const id = identities();
    const ctx = { ...id, criterionIds: specCriterionIds(SPEC) };
    assert.throws(
      () => validateSpecAuthorityDecision({ ...wholeSpecDecision(SPEC), ...id, specDigest: computeSpecDigest({ ...SPEC, nonGoals: ["different"] }) }, ctx),
      /specDigest is stale/,
    );
    assert.throws(
      () => validateSpecAuthorityDecision({ ...wholeSpecDecision(SPEC), ...id, headSha: HEAD_B }, ctx),
      /headSha is stale/,
    );
    assert.throws(
      () => validateSpecAuthorityDecision({ ...wholeSpecDecision(SPEC), ...id, contentDigest: computeContentDigest("other") }, ctx),
      /contentDigest is stale/,
    );
  });
});

describe("verdict-level coverage and escalation", () => {
  describe("cluster expansion", () => {
    const ctx = (clusterIds, n = 5) => ({ findingsCount: n, criterionIds: specCriterionIds(SPEC), clusterIds });
    const verdictFor = (indexes, overrides = {}) => {
      const id = identities();
      return { ...id, decisions: indexes.map((index) => ({ ...wholeSpecDecision(SPEC), ...id, index, ...(overrides[index] ?? {}) })) };
    };

    test("a cluster decision expands to its member findings", () => {
      const out = validateSpecAuthorityVerdict(verdictFor([0, 1, 2, 4]), ctx([0, 1, 2, 0, 4]));
      assert.equal(out.decisions.length, 5);
      assert.deepEqual(out.decisions.map((d) => d.index), [0, 1, 2, 3, 4]);
      assert.equal(out.decisions[3].outcome, out.decisions[0].outcome);
      assert.equal(out.outcomeCounts.valid_compliant, 5);
    });

    test("an undecided cluster still refuses with spec_authority_uncovered_finding", () => {
      assert.throws(
        () => validateSpecAuthorityVerdict(verdictFor([0, 1, 2]), ctx([0, 1, 2, 0, 4])),
        (e) => /does not dispose/.test(e.message) && e.code === "spec_authority_uncovered_finding",
      );
    });

    test("a member decision that differs from its cluster decision refuses", () => {
      const v = verdictFor([0, 1, 2, 3, 4], { 3: { outcome: SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE } });
      assert.throws(
        () => validateSpecAuthorityVerdict(v, ctx([0, 1, 2, 0, 4])),
        (e) => e.code === "spec_authority_cluster_conflict" && /fail closed/.test(e.message),
      );
    });

    test("a malformed clusterIds array skips expansion and leaves the finding uncovered", () => {
      for (const [ids, n] of [[[undefined, 0], 2], [[1, 0], 2], [[0, 0.5], 2], [[0, "0"], 2]]) {
        assert.throws(
          () => validateSpecAuthorityVerdict(verdictFor([0]), ctx(ids, n)),
          (e) => e.code === "spec_authority_uncovered_finding",
        );
      }
    });

    test("a spec_cannot_decide cluster decision escalates every member finding", () => {
      const v = verdictFor([0], { 0: { outcome: SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE } });
      const out = validateSpecAuthorityVerdict(v, ctx([0, 0], 2));
      assert.equal(out.humanDecisionRequired, true);
      assert.deepEqual(out.humanDecisionIndices, [0, 1]);
    });

    test("per-finding decisions with identity clusterIds pass unchanged", () => {
      const out = validateSpecAuthorityVerdict(verdictFor([0, 1, 2]), ctx([0, 1, 2], 3));
      assert.equal(out.decisions.length, 3);
    });

    test("per-finding decisions with agreeing outcomes pass under a non-identity cluster stamp", () => {
      const out = validateSpecAuthorityVerdict(verdictFor([0, 1, 2, 3, 4]), ctx([0, 1, 2, 0, 4]));
      assert.equal(out.decisions.length, 5);
    });
  });

  test("every finding must be disposed exactly once", () => {
    const id = identities();
    const verdict = { ...id, decisions: [{ ...wholeSpecDecision(SPEC), ...id, index: 0 }] };
    assert.throws(
      () => validateSpecAuthorityVerdict(verdict, { findingsCount: 2, criterionIds: specCriterionIds(SPEC) }),
      /does not dispose/,
    );
  });

  test("a duplicate disposition for one finding fails closed", () => {
    const id = identities();
    const d = { ...wholeSpecDecision(SPEC), ...id };
    const verdict = { ...id, decisions: [{ ...d, index: 0 }, { ...d, index: 0 }] };
    assert.throws(() => validateSpecAuthorityVerdict(verdict, { findingsCount: 1, criterionIds: specCriterionIds(SPEC) }), /duplicate decision/);
  });

  test("decisions and humanDecisionIndices are returned in canonical (index-sorted) order regardless of submission order", () => {
    const id = identities();
    const mk = (index, outcome, extra = {}) => ({
      ...id, index, outcome, checkedCriteria: specCriterionIds(SPEC), rationale: "r", ...extra,
    });
    // Submit out of order: index 2 (human), then 0, then 1.
    const decisions = [
      mk(2, SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE),
      mk(0, SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT, { authorizedRemediation: "x", defectClass: "c", siteQuery: "q" }),
      mk(1, SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE),
    ];
    const out = validateSpecAuthorityVerdict({ ...id, decisions }, { findingsCount: 3, criterionIds: specCriterionIds(SPEC) });
    assert.deepEqual(out.decisions.map((d) => d.index), [0, 1, 2]);
    assert.deepEqual(out.humanDecisionIndices, [1, 2]);
  });

  test("a spec_cannot_decide decision surfaces the human-decision requirement", () => {
    const id = identities();
    const decisions = [
      { ...wholeSpecDecision(SPEC), ...id, index: 0 },
      {
        ...id,
        index: 1,
        outcome: SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE,
        checkedCriteria: specCriterionIds(SPEC),
        rationale: "the spec is internally contradictory on voice vs deduplication",
      },
    ];
    const out = validateSpecAuthorityVerdict({ ...id, decisions }, { findingsCount: 2, criterionIds: specCriterionIds(SPEC) });
    assert.equal(out.humanDecisionRequired, true);
    assert.deepEqual(out.humanDecisionIndices, [1]);
    assert.equal(out.outcomeCounts.spec_cannot_decide, 1);
  });
});

describe("revision-scoped invalidation", () => {
  const specDigest = computeSpecDigest(SPEC);
  const approved = specCriterionIds(SPEC);

  test("a spec change (new specDigest) stales every prior-derived approval", () => {
    const newDigest = computeSpecDigest({ ...SPEC, acceptanceCriteria: [...SPEC.acceptanceCriteria, "extra"] });
    const out = resolveCriterionInvalidation({
      priorSpecDigest: specDigest,
      currentSpecDigest: newDigest,
      priorApprovedCriteria: approved,
    });
    assert.equal(out.specChanged, true);
    assert.deepEqual(out.stale.sort(), [...approved].sort());
    assert.deepEqual(out.carried, []);
  });

  test("a fixer push stales only affected criteria; unaffected carry only with positive proof", () => {
    const out = resolveCriterionInvalidation({
      priorSpecDigest: specDigest,
      currentSpecDigest: specDigest,
      priorApprovedCriteria: ["ac:0", "ac:1", "dod:0"],
      affectedCriteria: ["ac:0"],
      carryForwardProof: {
        "ac:1": { specTextUnchanged: true, coveredSurfaceUnchanged: true },
        // dod:0 has no proof -> must fail closed to fresh review
      },
    });
    assert.equal(out.specChanged, false);
    assert.deepEqual(out.carried, ["ac:1"]);
    assert.deepEqual(out.stale.sort(), ["ac:0", "dod:0"]);
  });

  test("unknown / half-proven impact fails closed to fresh review", () => {
    const out = resolveCriterionInvalidation({
      priorSpecDigest: specDigest,
      currentSpecDigest: specDigest,
      priorApprovedCriteria: ["ac:1"],
      affectedCriteria: [],
      carryForwardProof: { "ac:1": { specTextUnchanged: true, coveredSurfaceUnchanged: false } },
    });
    assert.deepEqual(out.carried, []);
    assert.deepEqual(out.stale, ["ac:1"]);
  });
});

describe("spec extraction from a tracker body", () => {
  test("extractSpecFromBody pulls AC/DoD/Non-goals checklist items (no matrix: fallback)", () => {
    const body = [
      "## Acceptance criteria",
      "- [ ] Remove repetitive A/B contrast scaffolding",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not flatten the decks' voice or product identity",
    ].join("\n");
    const spec = extractSpecFromBody(body);
    assert.equal(spec.acceptanceCriteria.length, 2);
    assert.equal(spec.definitionOfDone.length, 1);
    assert.equal(spec.nonGoals.length, 1);
    // Digest of the extracted spec matches the structured spec.
    assert.equal(computeSpecDigest(spec), computeSpecDigest(SPEC));
  });

  test("extractSpecFromBody reads a typed matrix: AC items as criteria, prose evidence and DoD items as done, no non-goal", () => {
    const body = [
      "## AC / DoD matrix",
      "",
      "| Slice | Item | Type (AC/DoD/Non-goal) | Status (Met/Partial/Unmet/Unverified) | Evidence | Notes |",
      "|---|---|---|---|---|---|",
      "| S1 | The packer packs the units. | AC | Unmet | A pack fixture test. | |",
      "| S1 | The changelog fragment is recorded. | DoD | Unmet | The fragment file. | |",
      "| S1 | No change to the refiner output. | Non-goal | Met | None. | |",
      "",
      "## Non-goals",
      "",
      "- No change to the refiner output.",
    ].join("\n");
    const spec = normalizeSpec(extractSpecFromBody(body));
    assert.deepEqual(spec.acceptanceCriteria, ["The packer packs the units."]);
    assert.deepEqual(spec.definitionOfDone, ["A pack fixture test.", "The changelog fragment is recorded."]);
    const raw = extractSpecFromBody(body);
    assert.deepEqual(raw.acceptanceCriteria, ["The packer packs the units."]);
    assert.deepEqual(raw.definitionOfDone, ["A pack fixture test.", "The changelog fragment is recorded."]);
  });

  test("extractSpecFromBody reads a 3-column indexed AC→DoD matrix (columns resolved by name)", () => {
    const body = [
      "## Acceptance criteria / Definition of Done",
      "",
      "| # | Acceptance criterion | Definition of Done |",
      "|---|----------------------|--------------------|",
      "| AC1 | The schema accepts the documented config. | QueueConfig accepts statusColumns and stateColumnMap. |",
      "| AC2 | A consumer config loads. | Config load reports no validation error. |",
    ].join("\n");
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, [
      "The schema accepts the documented config.",
      "A consumer config loads.",
    ]);
    assert.deepEqual(spec.definitionOfDone, [
      "QueueConfig accepts statusColumns and stateColumnMap.",
      "Config load reports no validation error.",
    ]);
    // A non-empty authoritative spec so spec-context no longer fails closed.
    assert.ok(computeSpecDigest(spec).length > 0);
  });

  function checklistBody(level) {
    return [
      "# Title",
      `${level} Acceptance criteria`,
      "- [ ] Remove repetitive A/B contrast scaffolding",
      "- [ ] Ship a working demo",
      `${level} Definition of done`,
      "- [ ] npm run verify passes",
      `${level} Non-goals`,
      "- Do not flatten the decks' voice or product identity",
    ].join("\n");
  }

  test("a ### AC/DoD/Non-goals body yields the same spec and specDigest as the ## form", () => {
    const h2 = extractSpecFromBody(checklistBody("##"));
    const h3 = extractSpecFromBody(checklistBody("###"));
    assert.deepEqual(h3, h2);
    assert.equal(computeSpecDigest(h3), computeSpecDigest(h2));
    assert.equal(computeSpecDigest(h3), computeSpecDigest(SPEC));
  });

  test("a ## section keeps checklist items nested under a deeper sub-heading", () => {
    const body = [
      "## Acceptance criteria",
      "- [ ] Remove repetitive A/B contrast scaffolding",
      "### Demo",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not flatten the decks' voice or product identity",
    ].join("\n");
    assert.equal(computeSpecDigest(extractSpecFromBody(body)), computeSpecDigest(SPEC));
  });

  // A frozen copy of the former H2-only fallback reader, so the level-agnostic
  // reader is pinned to its result on canonical `##` bodies without a matrix.
  function h2OnlySpecFromBody(body) {
    const nonGoalsSection = extractSection(body, "Non-goals") ?? extractSection(body, "Non goals");
    const acSection = extractSection(body, "Acceptance criteria");
    const dodSection = extractSection(body, "Definition of done") ?? extractSection(body, "DoD");
    return {
      acceptanceCriteria: acSection ? extractChecklistItems(acSection) : [],
      definitionOfDone: dodSection ? extractChecklistItems(dodSection) : [],
      nonGoals: nonGoalsSection ? extractChecklistItems(nonGoalsSection) : [],
    };
  }

  test("a matrix-less canonical ## body yields exactly the H2-only reader's spec and specDigest", () => {
    const bodies = [
      checklistBody("##"),
      [
        "## Summary", "Text.",
        "## DoD", "- [ ] alias dod item",
        "## Acceptance criteria", "- [ ] first", "### Detail", "- [ ] nested second",
        "## Definition of done", "- [ ] canonical dod item",
        "## Non goals", "- none",
      ].join("\n"),
      [
        "## Acceptance criteria", "- [ ] only ac",
        "## DoD", "- [ ] only dod",
        "## Non-goals", "- a", "- b",
      ].join("\n"),
    ];
    for (const body of bodies) {
      const expected = h2OnlySpecFromBody(body);
      assert.deepEqual(extractSpecFromBody(body), expected);
      assert.equal(computeSpecDigest(extractSpecFromBody(body)), computeSpecDigest(expected));
    }
  });

  test("a quoted ### Acceptance criteria nested before the real ## section does not win", () => {
    const body = [
      "## Context",
      "An earlier issue said:",
      "### Acceptance criteria",
      "- [ ] quoted criterion from another issue",
      "## Acceptance criteria",
      "- [ ] Remove repetitive A/B contrast scaffolding",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not flatten the decks' voice or product identity",
    ].join("\n");
    assert.equal(computeSpecDigest(extractSpecFromBody(body)), computeSpecDigest(SPEC));
  });

  test("`## Done so far` is not a Definition of done section", () => {
    const body = [
      "## Acceptance criteria", "- [ ] Ship a working demo",
      "## Done so far", "- [ ] drafted the outline",
    ].join("\n");
    assert.deepEqual(extractSpecFromBody(body).definitionOfDone, []);
    assert.throws(() => requireSpecFromBody(body), /no definition of done/);
  });

  test("decorated or alias headings keep the H2-only reader's result", () => {
    const body = [
      "## Acceptance criteria (v2)", "- [ ] decorated ac",
      "## AC", "- [ ] alias ac",
      "## Definition of done (v2)", "- [ ] decorated dod",
      "## Non-goals (draft)", "- decorated non-goal",
    ].join("\n");
    const expected = h2OnlySpecFromBody(body);
    assert.deepEqual(expected, { acceptanceCriteria: [], definitionOfDone: [], nonGoals: [] });
    assert.deepEqual(extractSpecFromBody(body), expected);
  });

  test("a ### Definition of done nested under ## Acceptance criteria is not double-counted", () => {
    const body = [
      "## Acceptance criteria",
      "- [ ] Remove repetitive A/B contrast scaffolding",
      "- [ ] Ship a working demo",
      "### Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not flatten the decks' voice or product identity",
    ].join("\n");
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, SPEC.acceptanceCriteria);
    assert.deepEqual(spec.definitionOfDone, SPEC.definitionOfDone);
    assert.equal(computeSpecDigest(spec), computeSpecDigest(SPEC));
  });

  test("a quoted # H1 Acceptance criteria ranks below the real ## section", () => {
    const body = "# Acceptance criteria\n- [ ] quoted\n## Acceptance criteria\n- [ ] real\n## Definition of done\n- [ ] d";
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["real"]);
    assert.deepEqual(spec.definitionOfDone, ["d"]);
    assert.deepEqual(spec, h2OnlySpecFromBody(body));
  });

  test("an unselected nested spec-named heading and its siblings stay in the AC", () => {
    const body = "## Acceptance criteria\n- [ ] a\n### DoD\n- [ ] b\n### More\n- [ ] c\n## Definition of done\n- [ ] d";
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["a", "b", "c"]);
    assert.deepEqual(spec.definitionOfDone, ["d"]);
    assert.deepEqual(spec, h2OnlySpecFromBody(body));
  });

  test("a normalized-decorated heading matches where the H2-only reader did not", () => {
    const body = "## Acceptance criteria:\n- [ ] a\n## **Definition of done**\n- [ ] d";
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["a"]);
    assert.deepEqual(spec.definitionOfDone, ["d"]);
    assert.notDeepEqual(spec, h2OnlySpecFromBody(body));
  });

  test("a skipped nested section keeps its descendants and returns later siblings to the AC", () => {
    const body = "## Acceptance criteria\n- [ ] a\n### Definition of done\n- [ ] d\n#### Detail\n- [ ] d2\n### More\n- [ ] c";
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["a", "c"]);
    assert.deepEqual(spec.definitionOfDone, ["d", "d2"]);
  });

  test("a nested heading of the same family stays in the AC", () => {
    const body = "## Acceptance criteria\n- [ ] a\n#### Acceptance criteria\n- [ ] b\n## Definition of done\n- [ ] d";
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["a", "b"]);
    assert.deepEqual(spec.definitionOfDone, ["d"]);
  });

  test("requireSpecFromBody names the expected shape when AC or DoD is missing", () => {
    assert.throws(
      () => requireSpecFromBody("## Summary\nNo spec sections here."),
      (error) => /no acceptance criteria and no definition of done/.test(error.message)
        && error.message.includes(EXPECTED_SPEC_SHAPE),
    );
    assert.doesNotMatch(EXPECTED_SPEC_SHAPE, /## or ###/);
    const noDod = "### Acceptance criteria\n- [ ] Ship a working demo\n";
    assert.throws(
      () => requireSpecFromBody(noDod),
      /no definition of done; expected .*any heading level.*each with `- \[ \]` checkbox items or top-level `- ` bullets.*a PR-body spec must use `- \[ \]` checkbox items/,
    );
    assert.deepEqual(requireSpecFromBody(checklistBody("###")), extractSpecFromBody(checklistBody("##")));
  });

  test("a plain-bullet ### AC/DoD PR-body spec stays rejected", () => {
    const body = [
      "### Objective", "Ship it.",
      "### In scope", "The demo.",
      "### Acceptance criteria", "- Ship a working demo",
      "### Definition of done", "- npm run verify passes",
      "### Non-goals", "- None",
      "Closes #1",
    ].join("\n");
    const codes = validatePrBodySpec({ body, requireOpenQuestions: false }).errors.map((e) => e.code);
    assert.ok(codes.includes("acceptance_criteria_not_checkboxes"));
    assert.ok(codes.includes("definition_of_done_not_checkboxes"));
  });
});

// #2016 regression: the spec identity must be derived from the authoritative
// AC→DoD matrix, not the redundant list-form checklist projection of it. See
// extractSpecFromBody's ponytail comment for the equivalence boundary.
describe("extractSpecFromBody matrix-derived spec identity (#2016)", () => {
  function matrixBody({
    heading = "AC/DoD matrix",
    criterion1 = "Ship a working demo",
    evidence1 = "Demo recorded and linked in the PR description",
    criterion2 = "Verify contrast ratio meets WCAG AA",
    evidence2 = "Automated contrast check passes in CI",
    extraRow = null,
    nonGoal = "Do not rewrite the design system",
    checklistAlias = null,
  } = {}) {
    const rows = [
      `| ${criterion1} | ${evidence1} |`,
      `| ${criterion2} | ${evidence2} |`,
    ];
    if (extraRow) rows.push(extraRow);
    const lines = [
      `## ${heading}`,
      "",
      "| Acceptance criterion | Completion evidence |",
      "|---|---|",
      ...rows,
      "",
      "## Non-goals",
      `- ${nonGoal}`,
    ];
    if (checklistAlias) {
      lines.push("", ...checklistAlias);
    }
    return lines.join("\n");
  }

  test("adding a redundant checklist alias that projects an unchanged matrix leaves specDigest unchanged", () => {
    const withoutAlias = matrixBody();
    const withAlias = matrixBody({
      checklistAlias: [
        "## Acceptance criteria",
        "- [ ] Ship a working demo",
        "- [ ] Verify contrast ratio meets WCAG AA",
      ],
    });
    assert.equal(
      computeSpecDigest(extractSpecFromBody(withAlias)),
      computeSpecDigest(extractSpecFromBody(withoutAlias)),
      "a checklist alias projecting the same matrix must not change specDigest",
    );
  });

  test("removing a redundant checklist alias that projects an unchanged matrix leaves specDigest unchanged", () => {
    const withAlias = matrixBody({
      checklistAlias: ["## Definition of done", "- [ ] Demo recorded and linked in the PR description"],
    });
    const withoutAlias = matrixBody();
    assert.equal(
      computeSpecDigest(extractSpecFromBody(withAlias)),
      computeSpecDigest(extractSpecFromBody(withoutAlias)),
    );
  });

  test("changing a matrix criterion's text changes specDigest", () => {
    const original = matrixBody();
    const reworded = matrixBody({ criterion1: "Ship a fully working demo end to end" });
    assert.notEqual(
      computeSpecDigest(extractSpecFromBody(original)),
      computeSpecDigest(extractSpecFromBody(reworded)),
    );
  });

  // AC2 (matrix source, end-to-end): a matrix-derived specDigest change must
  // actually re-invalidate prior approvals via resolveCriterionInvalidation,
  // not just differ under notEqual. This is the composition the digest-only
  // assertions above never exercise for the matrix source specifically.
  test("a matrix criterion change stales prior approvals via resolveCriterionInvalidation (AC2, matrix source)", () => {
    const priorSpec = extractSpecFromBody(matrixBody());
    const currentSpec = extractSpecFromBody(matrixBody({ criterion1: "Ship a fully working demo end to end" }));
    const priorSpecDigest = computeSpecDigest(priorSpec);
    const currentSpecDigest = computeSpecDigest(currentSpec);
    assert.notEqual(currentSpecDigest, priorSpecDigest);

    const out = resolveCriterionInvalidation({
      priorSpecDigest,
      currentSpecDigest,
      priorApprovedCriteria: specCriterionIds(priorSpec),
    });
    assert.equal(out.specChanged, true);
    assert.deepEqual(out.carried, [], "prior approvals must not be carried across a matrix-derived spec change");
    assert.deepEqual(out.stale.sort(), specCriterionIds(priorSpec).sort());
  });

  test("changing a completion-evidence cell changes specDigest", () => {
    const original = matrixBody();
    const changed = matrixBody({ evidence1: "Demo recorded, linked, and reviewed live" });
    assert.notEqual(
      computeSpecDigest(extractSpecFromBody(original)),
      computeSpecDigest(extractSpecFromBody(changed)),
    );
  });

  test("adding a matrix row changes specDigest", () => {
    const original = matrixBody();
    const withExtraRow = matrixBody({ extraRow: "| Ship documentation updates | Docs page merged and linked |" });
    assert.notEqual(
      computeSpecDigest(extractSpecFromBody(original)),
      computeSpecDigest(extractSpecFromBody(withExtraRow)),
    );
  });

  test("removing a matrix row changes specDigest", () => {
    const extraRow = "| Ship documentation updates | Docs page merged and linked |";
    const withExtraRow = matrixBody({ extraRow });
    // Remove the row from the rendered body itself, not by rendering a different input.
    const removed = withExtraRow.replace(`${extraRow}\n`, "");
    assert.notEqual(removed, withExtraRow);
    assert.notEqual(
      computeSpecDigest(extractSpecFromBody(withExtraRow)),
      computeSpecDigest(extractSpecFromBody(removed)),
    );
  });

  test("changing a Non-goal changes specDigest", () => {
    const original = matrixBody();
    const changedNonGoal = matrixBody({ nonGoal: "Do not change the release cadence" });
    assert.notEqual(
      computeSpecDigest(extractSpecFromBody(original)),
      computeSpecDigest(extractSpecFromBody(changedNonGoal)),
    );
  });

  test("heading/whitespace normalization with an unchanged matrix leaves specDigest unchanged (checklist-alias marker choice is vacuous here: the valid-matrix path never hashes the checklist)", () => {
    const original = matrixBody({ heading: "AC/DoD matrix" });
    const normalizedVariant = matrixBody({
      heading: "AC → DoD mapping matrix",
      criterion1: "  Ship   a working   demo  ",
      evidence1: "  Demo recorded and linked in the PR description  ",
      checklistAlias: [
        "## Acceptance criteria",
        "* [ ] Ship a working demo",
        "1) [ ] Verify contrast ratio meets WCAG AA",
      ],
    });
    assert.equal(
      computeSpecDigest(extractSpecFromBody(original)),
      computeSpecDigest(extractSpecFromBody(normalizedVariant)),
    );
  });

  test("checklist-marker normalization is load-bearing in the FALLBACK (no-matrix) path, where the checklist IS hashed", () => {
    const dash = [
      "## Acceptance criteria",
      "- [ ] Ship a working demo",
      "- [ ] Verify contrast ratio meets WCAG AA",
      "## Definition of done",
      "- [ ] Demo recorded and linked in the PR description",
      "## Non-goals",
      "- Do not rewrite the design system",
    ].join("\n");
    const star = dash.replace(/^- \[ \]/gmu, "* [ ]");
    const ordered = dash.replace(/^- \[ \]/gmu, "1) [ ]");
    const digest = computeSpecDigest(extractSpecFromBody(dash));
    assert.equal(computeSpecDigest(extractSpecFromBody(star)), digest);
    assert.equal(computeSpecDigest(extractSpecFromBody(ordered)), digest);
  });

  test("a malformed/identifier-only matrix falls back to the checklist projection (fail-closed, not silently narrowed)", () => {
    const body = [
      "## AC/DoD matrix",
      "",
      "| AC | DoD |",
      "|---|---|",
      "| AC1 | D1 |",
      "",
      "## Acceptance criteria",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not rewrite the design system",
    ].join("\n");
    const spec = extractSpecFromBody(body);
    // Falls back to the checklist read rather than the tautological matrix rows.
    assert.deepEqual(spec.acceptanceCriteria, ["Ship a working demo"]);
    assert.deepEqual(spec.definitionOfDone, ["npm run verify passes"]);
  });

  test("an empty matrix (header/separator only, no data rows — distinct from identifier-only) falls back to the checklist projection (fail-closed, not narrowed)", () => {
    const body = [
      "## AC/DoD matrix",
      "",
      "| Acceptance criterion | Completion evidence |",
      "|---|---|",
      "",
      "## Acceptance criteria",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not rewrite the design system",
    ].join("\n");
    const matrix = detectAcDodMatrix(body);
    assert.equal(matrix.found, true);
    assert.equal(matrix.valid, false);
    assert.match(matrix.reason, /header\/separator only/);
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["Ship a working demo"]);
    assert.deepEqual(spec.definitionOfDone, ["npm run verify passes"]);
  });

  test("a body with no parseable matrix at all falls back to the checklist projection", () => {
    const body = [
      "## Acceptance criteria",
      "- [ ] Ship a working demo",
      "## Definition of done",
      "- [ ] npm run verify passes",
      "## Non-goals",
      "- Do not rewrite the design system",
    ].join("\n");
    const spec = extractSpecFromBody(body);
    assert.deepEqual(spec.acceptanceCriteria, ["Ship a working demo"]);
    assert.deepEqual(spec.definitionOfDone, ["npm run verify passes"]);
  });
});

describe("resolveAffectedCriteria (AC7, issue 2008)", () => {
  const coverage = {
    "ac:0": ["src/dedup.mjs", "src/lib/**"],
    "ac:1": ["src/demo/*.mjs"],
  };

  test("a changed path stales only the criteria whose coverage it matches", () => {
    const out = resolveAffectedCriteria({
      changedPaths: ["src/dedup.mjs", "src/lib/inner/helper.mjs", "src/demo/run.mjs"],
      criterionCoverage: coverage,
    });
    assert.deepEqual(out.affectedCriteria, ["ac:0", "ac:1"]);
    assert.equal(out.uncertain, false);
    assert.deepEqual(out.unmatchedPaths, []);
  });

  test("affectedCriteria is sorted+deduped even with overlapping coverage and repeated paths", () => {
    const out = resolveAffectedCriteria({
      changedPaths: ["src/lib/inner/helper.mjs", "src/lib/inner/helper.mjs"],
      criterionCoverage: { "ng:0": ["src/lib/**"], "ac:0": ["src/lib/**"] },
    });
    assert.deepEqual(out.affectedCriteria, ["ac:0", "ng:0"]);
  });

  test("a changed path matching zero criteria is fail-closed (uncertain, unmatched recorded)", () => {
    const out = resolveAffectedCriteria({
      changedPaths: ["src/dedup.mjs", "docs/unrelated.md"],
      criterionCoverage: coverage,
    });
    assert.deepEqual(out.affectedCriteria, ["ac:0"]);
    assert.equal(out.uncertain, true);
    assert.deepEqual(out.unmatchedPaths, ["docs/unrelated.md"]);
  });

  test("no changed paths is not uncertain (nothing to fail closed over)", () => {
    const out = resolveAffectedCriteria({ changedPaths: [], criterionCoverage: coverage });
    assert.deepEqual(out, { affectedCriteria: [], uncertain: false, unmatchedPaths: [] });
  });

  test("F3 (issue 2008 draft-gate review): a `?` in a coverage glob matches a literal `?` path, not a regex quantifier", () => {
    // "src/a?.mjs*" is not a supported glob token combination on its own —
    // `?` must match the literal character, never "zero-or-one of the
    // preceding token". A path containing the literal `?` must match; the
    // same path with the `?` character dropped must NOT.
    const out = resolveAffectedCriteria({
      changedPaths: ["src/a?.mjsONE", "src/a.mjsTWO"],
      criterionCoverage: { "ac:0": ["src/a?.mjs*"] },
    });
    assert.deepEqual(out.affectedCriteria, ["ac:0"]);
    assert.equal(out.uncertain, true, "the path missing the literal `?` must not match (fails closed as unmatched)");
    assert.deepEqual(out.unmatchedPaths, ["src/a.mjsTWO"]);
  });

  test("a whitespace-padded criterion-map key is trimmed and matched (never under-staled)", () => {
    const out = resolveAffectedCriteria({
      changedPaths: ["src/lib/inner/helper.mjs"],
      criterionCoverage: { " ac:0 ": ["src/lib/**"] },
    });
    assert.deepEqual(out.affectedCriteria, ["ac:0"]);
    assert.equal(out.uncertain, false);
  });

  test("fails closed on malformed input", () => {
    assert.throws(() => resolveAffectedCriteria({ changedPaths: "not-an-array", criterionCoverage: coverage }), /changedPaths must be an array/);
    assert.throws(() => resolveAffectedCriteria({ changedPaths: [""], criterionCoverage: coverage }), /changedPaths\[0\] must be a non-empty string/);
    assert.throws(() => resolveAffectedCriteria({ changedPaths: ["a"], criterionCoverage: null }), /criterionCoverage must be an object/);
    assert.throws(() => resolveAffectedCriteria({ changedPaths: ["a"], criterionCoverage: { "ac:0": "not-an-array" } }), /criterionCoverage\["ac:0"\] must be an array/);
    assert.throws(() => resolveAffectedCriteria({ changedPaths: ["a"], criterionCoverage: { "ac:0": [""] } }), /must be a non-empty glob string/);
  });
});

describe("stampSpecAuthorityIdentity (AC1, issue 2008)", () => {
  const id = identities();
  const checkedCriteria = specCriterionIds(SPEC);

  test("stamps the identity trio + sorted checked criteria under a specAuthority key without mutating the input", () => {
    const record = { foo: "bar" };
    const stamped = stampSpecAuthorityIdentity(record, { ...id, checkedCriteria: [...checkedCriteria].reverse() });
    assert.deepEqual(record, { foo: "bar" }, "input record must not be mutated");
    assert.deepEqual(stamped, {
      foo: "bar",
      specAuthority: { ...id, checkedCriteria: [...checkedCriteria].sort() },
    });
  });

  test("fails closed on a missing/invalid identity", () => {
    assert.throws(() => stampSpecAuthorityIdentity({}, { ...id, specDigest: "not-a-digest" }), /specDigest/);
    assert.throws(() => stampSpecAuthorityIdentity({}, { ...id, headSha: "zz" }), /hex git SHA/);
    assert.throws(() => stampSpecAuthorityIdentity({}, { ...id, contentDigest: undefined }), /contentDigest/);
    assert.throws(() => stampSpecAuthorityIdentity({}, { ...id, checkedCriteria: "nope" }), /checkedCriteria must be an array/);
  });

  test("fails closed on a non-object record", () => {
    assert.throws(() => stampSpecAuthorityIdentity(null, { ...id, checkedCriteria }), /record must be an object/);
    assert.throws(() => stampSpecAuthorityIdentity([1, 2], { ...id, checkedCriteria }), /record must be an object/);
  });
});

// Regression fixture combining "remove repetitive A/B rhetoric" with "preserve
// voice / product identity": a flattening finding/remedy is autonomously
// rejected, a valid repetition finding routes to a voice-preserving alternative,
// and only a deliberately contradictory spec escalates to a human decision.
describe("deduplication-vs-voice regression fixture", () => {
  const id = identities();
  const criterionIds = specCriterionIds(SPEC); // ac:0 dedup, ac:1 demo, dod:0 verify, ng:0 preserve-voice
  const ctx = { ...id, criterionIds };

  test("a flattening finding is autonomously rejected against the preserve-voice non-goal", () => {
    const decision = validateSpecAuthorityDecision(
      {
        index: 0,
        ...id,
        outcome: SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS,
        checkedCriteria: criterionIds,
        conflictingCriteria: ["ng:0"],
        rationale: "the finding demands flattening the deck voice, which the non-goal forbids",
      },
      ctx,
    );
    assert.equal(decision.outcome, "finding_conflicts");
    assert.equal(decision.requiresHumanDecision, false, "an ordinary conflict resolves autonomously, no human escalation");
  });

  test("a valid repetition finding whose proposed remedy flattens routes to a compliant alternative", () => {
    const decision = validateSpecAuthorityDecision(
      {
        index: 0,
        ...id,
        outcome: SPEC_AUTHORITY_OUTCOMES.REMEDIATION_CONFLICTS,
        checkedCriteria: criterionIds,
        conflictingCriteria: ["ng:0"],
        rationale: "repetition is real (ac:0) but the proposed rewrite flattens voice (ng:0) — keep finding, route to a voice-preserving dedup",
        rejectedRemediations: ["delete all contrast framing"],
      },
      ctx,
    );
    assert.equal(decision.outcome, "remediation_conflicts");
    assert.equal(decision.requiresHumanDecision, false);
    assert.deepEqual(decision.rejectedRemediations, ["delete all contrast framing"]);
  });

  test("only a deliberately contradictory spec escalates to a human decision", () => {
    const contradictory = {
      acceptanceCriteria: ["Delete every contrast sentence", "Keep every contrast sentence verbatim"],
      definitionOfDone: ["ship"],
      nonGoals: ["change nothing"],
    };
    const cid = buildRevisionIdentity({ spec: contradictory, headSha: HEAD_A, content: "impl" });
    const out = validateSpecAuthorityVerdict(
      {
        ...cid,
        decisions: [
          {
            ...cid,
            index: 0,
            outcome: SPEC_AUTHORITY_OUTCOMES.SPEC_CANNOT_DECIDE,
            checkedCriteria: specCriterionIds(contradictory),
            rationale: "ac:0 and ac:1 are mutually exclusive; compliant action is undecidable without a human spec decision",
          },
        ],
      },
      { findingsCount: 1, criterionIds: specCriterionIds(contradictory) },
    );
    assert.equal(out.humanDecisionRequired, true);
  });
});

describe("pr_scope spec kind (review gate)", () => {
  const SCOPE_SPEC = { specKind: "pr_scope", scope: ["Fix the stale cache in reload()", "Leave the build alone"] };

  test("normalizeSpec and specCriterionIds accept a pr_scope spec with no acceptance criteria and emit scope:<n> ids", () => {
    assert.deepEqual(normalizeSpec(SCOPE_SPEC).acceptanceCriteria, []);
    assert.deepEqual(specCriterionIds(SCOPE_SPEC), ["scope:0", "scope:1"]);
    assert.deepEqual(
      specCriterionIds({ ...SCOPE_SPEC, acceptanceCriteria: ["Ship it"] }),
      ["ac:0", "scope:0", "scope:1"],
    );
  });

  test("computeSpecDigest changes when a scope item changes", () => {
    const changed = { ...SCOPE_SPEC, scope: ["Fix the stale cache in reload()", "Leave the build scripts alone"] };
    assert.notEqual(computeSpecDigest(SCOPE_SPEC), computeSpecDigest(changed));
  });

  test("a spec with no acceptance criteria and no pr_scope kind still fails closed", () => {
    assert.throws(() => normalizeSpec({ acceptanceCriteria: [], definitionOfDone: ["x"] }), /no acceptance criteria/);
    assert.throws(() => normalizeSpec({ specKind: "pr_scope", scope: [] }), /no acceptance criteria/);
    assert.throws(() => normalizeSpec({ scope: ["x"], acceptanceCriteria: ["y"] }), /requires specKind "pr_scope"/);
  });

  test("a spec without scope keeps its existing digest and normalized shape", () => {
    assert.deepEqual(Object.keys(normalizeSpec(SPEC)).sort(), ["acceptanceCriteria", "definitionOfDone", "nonGoals"]);
  });

  test("resolvePrDescriptionSpec: formal body is pr_body, prose is pr_scope with verbatim excerpts, no usable text is none", () => {
    const formal = resolvePrDescriptionSpec("## Acceptance criteria\n- [ ] a\n## Definition of done\n- [ ] b\n");
    assert.equal(formal.specSource, "pr_body");
    assert.deepEqual(formal.spec.acceptanceCriteria, ["a"]);

    const prose = resolvePrDescriptionSpec([
      "<!-- template note -->",
      "## Summary",
      "Fixes the stale cache in reload().",
      "",
      "## Changes",
      "- Invalidate on reload",
      "  continued detail",
      "- Keep the build untouched",
      "## Test plan",
    ].join("\n"));
    assert.equal(prose.specSource, "pr_scope");
    assert.equal(prose.spec.specKind, "pr_scope");
    assert.deepEqual(prose.spec.scope, [
      "Fixes the stale cache in reload().",
      "- Invalidate on reload\n  continued detail",
      "- Keep the build untouched",
    ]);
    assert.deepEqual(prose.spec.acceptanceCriteria, []);
    assert.deepEqual(prose.spec.definitionOfDone, []);

    assert.deepEqual(resolvePrDescriptionSpec("<!-- only a comment -->\n## Summary\n\n## Test plan\n"), { specSource: "none", reason: "no_usable_scope" });
    assert.deepEqual(resolvePrDescriptionSpec(""), { specSource: "none", reason: "no_usable_scope" });
  });

  test("resolvePrDescriptionSpec: template boilerplate is not usable scope", () => {
    for (const body of ["- [ ]\n- [ ] \n", "## Test plan\n- [ ]\n", "---\n", "```\n```", "Summary\n-------\n\nTest plan\n---------\n", "Summary\n=======\n"]) {
      assert.deepEqual(resolvePrDescriptionSpec(body), { specSource: "none", reason: "no_usable_scope" }, JSON.stringify(body));
    }
    assert.deepEqual(resolvePrDescriptionSpec("Summary\n-------\nAdds the X flag.\n").spec.scope, ["Adds the X flag."]);
    assert.deepEqual(resolvePrDescriptionSpec("Adds the X flag.\n\n---\n").spec.scope, ["Adds the X flag."]);
    assert.deepEqual(resolvePrDescriptionSpec("## Summary\nAdds the X flag.\n").spec.scope, ["Adds the X flag."]);
    assert.deepEqual(resolvePrDescriptionSpec("- Fixes reload\n---\n").spec.scope, ["- Fixes reload"]);
    const mixed = resolvePrDescriptionSpec("Fixes reload.\n- [ ]\n- [ ] keep build\n");
    assert.equal(mixed.specSource, "pr_scope");
    assert.deepEqual(mixed.spec.scope, ["Fixes reload.", "- [ ] keep build"]);
  });

  test("resolvePrDescriptionSpec: ordered-list items are their own scope excerpts", () => {
    const { spec } = resolvePrDescriptionSpec("Fixes reload.\n1. Invalidate cache\n  1. indented continues\n2) Keep build\n10. Ten\n1.nospace\n");
    assert.deepEqual(spec.scope, ["Fixes reload.", "1. Invalidate cache\n  1. indented continues", "2) Keep build", "10. Ten\n1.nospace"]);
  });

  test("resolvePrDescriptionSpec keeps explicit AC and non-goals verbatim without a DoD", () => {
    const { specSource, spec } = resolvePrDescriptionSpec("Handles reload.\n## Acceptance criteria\n- [ ] reload is fresh\n## Non-goals\n- no build changes\n");
    assert.equal(specSource, "pr_scope");
    assert.deepEqual(spec.acceptanceCriteria, ["reload is fresh"]);
    assert.deepEqual(spec.definitionOfDone, []);
    assert.deepEqual(spec.nonGoals, ["no build changes"]);
    assert.ok(spec.scope.includes("Handles reload."));
  });
});
