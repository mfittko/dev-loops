import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "bun:test";

import {
  refinePlanFileInPlace,
  validatePhaseSizeEstimate,
  PLAN_FILE_REFINE_STOP,
  DOCS_GRILL_FINDINGS_HEADING,
  COVERAGE_MATRIX_HEADING,
  SIZE_ESTIMATE_HEADING,
} from "../src/loop/plan-file-refine-contract.mjs";
import { PLAN_FILE_INTAKE_STATE } from "../src/loop/plan-file-intake-contract.mjs";

const BASE_PLAN = [
  "# Plan",
  "",
  "## Status",
  "Draft.",
  "",
  "## Objective",
  "Do the thing.",
  "",
  "## In scope",
  "The thing.",
  "",
  "## Explicit non-goals",
  "Not the other thing.",
  "",
].join("\n");

const PAYLOAD = {
  acceptanceCriteria: "- The thing works.",
  definitionOfDone: "- Tests pass; CHANGELOG updated.",
  coverageMatrix: "| Item | Type | Status | Evidence | Notes |\n|---|---|---|---|---|\n| The thing works | AC | Met | test | |",
  sizeEstimate: { sourceFiles: ["src/a.mjs"], logicLoc: 90, tier: "default" },
  grillDispositions: [
    { kind: "drift", summary: "claim X contradicts contract Y", disposition: "record_finding" },
    { kind: "cosmetic", summary: "typo in heading", disposition: "ignore_cosmetic" },
  ],
};

function newPlanFacts(markdownText) {
  return {
    markdownText,
    baseSectionsValid: true,
    hasAcceptanceCriteria: false,
    hasDefinitionOfDone: false,
  };
}

describe("refinePlanFileInPlace", () => {
  test("from new_plan_needs_refinement: writes AC/DoD/matrix/grill in place, advances, stops local", () => {
    const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: PAYLOAD });
    assert.equal(result.ok, true);
    assert.equal(result.planFileIntakeState, PLAN_FILE_INTAKE_STATE.PLAN_REFINED_READY_FOR_PROMOTION);
    assert.deepEqual(result.stop, { kind: PLAN_FILE_REFINE_STOP.LOCAL_HUMAN_REVIEW });
    // Refined plan carries every refinement section in place.
    assert.match(result.refinedMarkdown, /^## Acceptance criteria$/mu);
    assert.match(result.refinedMarkdown, /^## Definition of done$/mu);
    assert.match(result.refinedMarkdown, new RegExp(`^## ${SIZE_ESTIMATE_HEADING}$`, "mu"));
    assert.match(result.refinedMarkdown, new RegExp(`^## ${COVERAGE_MATRIX_HEADING}$`, "mu"));
    assert.match(result.refinedMarkdown, new RegExp(`^## ${DOCS_GRILL_FINDINGS_HEADING}$`, "mu"));
    // Base sections survive untouched.
    assert.match(result.refinedMarkdown, /^## Status$/mu);
    assert.match(result.refinedMarkdown, /^## Objective$/mu);
  });

  test("docs-grill runs as a step: findings classified via #948 and recorded", () => {
    const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: PAYLOAD });
    assert.equal(result.ok, true);
    // drift (real) -> record_finding; cosmetic -> ignore_cosmetic.
    assert.deepEqual(
      result.grillDispositions.map((g) => g.disposition),
      ["record_finding", "ignore_cosmetic"],
    );
    assert.match(result.refinedMarkdown, /\[record_finding\] \(drift\) claim X contradicts contract Y/u);
    assert.match(result.refinedMarkdown, /\[ignore_cosmetic\] \(cosmetic\) typo in heading/u);
  });

  test("no grill findings still records an explicit none-recorded line", () => {
    const result = refinePlanFileInPlace({
      ...newPlanFacts(BASE_PLAN),
      payload: { ...PAYLOAD, grillDispositions: [] },
    });
    assert.equal(result.ok, true);
    assert.match(result.refinedMarkdown, /None recorded; the docs-grill step ran/u);
  });

  test("idempotent on re-run: second refine of the written plan reproduces the same text", () => {
    const first = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: PAYLOAD });
    assert.equal(first.ok, true);
    // The written plan now carries AC + DoD, so it classifies as already-refined.
    // Re-feeding it as new (facts say not-yet-refined) replaces in place rather
    // than duplicating: the section count stays at one each.
    const second = refinePlanFileInPlace({
      markdownText: first.refinedMarkdown,
      baseSectionsValid: true,
      hasAcceptanceCriteria: false,
      hasDefinitionOfDone: false,
      payload: PAYLOAD,
    });
    assert.equal(second.ok, true);
    const count = (text, heading) => (text.match(new RegExp(`^## ${heading}$`, "gmu")) ?? []).length;
    assert.equal(count(second.refinedMarkdown, "Acceptance criteria"), 1);
    assert.equal(count(second.refinedMarkdown, "Definition of done"), 1);
    assert.equal(count(second.refinedMarkdown, COVERAGE_MATRIX_HEADING), 1);
    assert.equal(count(second.refinedMarkdown, DOCS_GRILL_FINDINGS_HEADING), 1);
    assert.equal(second.refinedMarkdown, first.refinedMarkdown);
  });

  // ---- fail-closed cases ----

  test("fail closed: already-refined plan (not in needs_refinement) does not write or advance", () => {
    const result = refinePlanFileInPlace({
      markdownText: BASE_PLAN,
      baseSectionsValid: true,
      hasAcceptanceCriteria: true,
      hasDefinitionOfDone: true,
      payload: PAYLOAD,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_in_new_plan_needs_refinement");
    assert.equal(result.planFileIntakeState, PLAN_FILE_INTAKE_STATE.PLAN_REFINED_READY_FOR_PROMOTION);
    assert.equal(result.refinedMarkdown, undefined);
  });

  test("fail closed: ambiguous (base invalid) state does not write or advance", () => {
    const result = refinePlanFileInPlace({
      markdownText: BASE_PLAN,
      baseSectionsValid: false,
      hasAcceptanceCriteria: false,
      hasDefinitionOfDone: false,
      payload: PAYLOAD,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "not_in_new_plan_needs_refinement");
    assert.equal(result.planFileIntakeState, PLAN_FILE_INTAKE_STATE.AMBIGUOUS_FAIL_CLOSED);
  });

  test("fail closed: missing AC/DoD/matrix payload pieces", () => {
    for (const [missing, reason] of [
      ["acceptanceCriteria", "missing_acceptance_criteria"],
      ["definitionOfDone", "missing_definition_of_done"],
      ["coverageMatrix", "missing_coverage_matrix"],
    ]) {
      const payload = { ...PAYLOAD, [missing]: "" };
      const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload });
      assert.equal(result.ok, false, `expected fail for missing ${missing}`);
      assert.equal(result.reason, reason);
      assert.equal(result.refinedMarkdown, undefined);
    }
  });

  test("a missing size estimate is unknown, not a refusal", () => {
    const payload = { ...PAYLOAD, sizeEstimate: undefined };
    const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload });
    assert.equal(result.ok, true);
    assert.equal(result.sizeEstimate.logicLoc, null);
    assert.match(result.refinedMarkdown, /- Estimated logic LOC: unknown/u);
  });

  test("an invalid present size estimate fails closed and is never read as zero", () => {
    const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: { ...PAYLOAD, sizeEstimate: { logicLoc: "many" } } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_size_estimate_loc");
    assert.equal(result.refinedMarkdown, undefined);
  });

  test("a size estimate above softLoc or waiverLoc proceeds with no justification and writes no oversize line", () => {
    for (const logicLoc of [900, 5000]) {
      const payload = { ...PAYLOAD, sizeEstimate: { sourceFiles: ["src/a.mjs"], logicLoc, tier: "default" } };
      const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload, sizeSoftLoc: 400 });
      assert.equal(result.ok, true);
      assert.match(result.refinedMarkdown, new RegExp(`- Estimated logic LOC: ${logicLoc}`, "u"));
      assert.doesNotMatch(result.refinedMarkdown, /Oversize|Merge candidate/u);
    }
  });

  test("the four planning shapes (mixed-purpose, coherent cross-file, staged migration, mechanical) pass with no size refusal", () => {
    const shapes = [
      { logicLoc: 30, sourceFiles: ["src/a.mjs", "src/b.mjs"] },
      { logicLoc: 900, sourceFiles: ["src/a.mjs", "src/b.mjs", "test/a.test.mjs", "skills/docs/x.md"] },
      { logicLoc: 40, sourceFiles: ["src/compat.mjs"] },
      { logicLoc: 2500, sourceFiles: [] },
    ];
    for (const sizeEstimate of shapes) {
      const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: { ...PAYLOAD, sizeEstimate }, sizeSoftLoc: 400 });
      assert.equal(result.ok, true, JSON.stringify(sizeEstimate));
    }
  });

  test("a removed input field is ignored", () => {
    const sizeEstimate = { sourceFiles: ["src/a.mjs"], logicLoc: 900, oversizeJustification: "ok\n## Sneaky inner heading\nmore", mergeAssessment: "none" };
    const result = refinePlanFileInPlace({ ...newPlanFacts(BASE_PLAN), payload: { ...PAYLOAD, sizeEstimate }, sizeSoftLoc: 400 });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.refinedMarkdown, /Sneaky/u);
  });

  test("fail closed: a grill disposition that is missing/invalid fails the grill", () => {
    // The CLI classifies findings and passes dispositions in; an unclassifiable
    // finding arrives with a null disposition, which must fail the grill closed.
    const result = refinePlanFileInPlace({
      ...newPlanFacts(BASE_PLAN),
      payload: { ...PAYLOAD, grillDispositions: [{ kind: "x", summary: "", disposition: null }] },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "docs_grill_failed");
    assert.equal(result.refinedMarkdown, undefined);
  });

  test("fail closed: empty markdown", () => {
    const result = refinePlanFileInPlace({ markdownText: "", baseSectionsValid: true, payload: PAYLOAD });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "missing_plan_markdown");
  });

  test("fail closed: a section body containing a top-level heading", () => {
    // An embedded `## ` in a managed section body would break the strip-then-append
    // idempotency (stripSection scans to the next `## `), so it must fail closed.
    const result = refinePlanFileInPlace({
      ...newPlanFacts(BASE_PLAN),
      payload: { ...PAYLOAD, acceptanceCriteria: "- ok\n## Sneaky inner heading\nmore" },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "section_body_contains_heading");
    assert.equal(result.refinedMarkdown, undefined);
  });

  test("fail closed: a top-level heading smuggled into a source file entry", () => {
    const result = refinePlanFileInPlace({
      ...newPlanFacts(BASE_PLAN),
      payload: { ...PAYLOAD, sizeEstimate: { sourceFiles: ["ok\n## Sneaky inner heading\nmore"], logicLoc: 10, tier: "default" } },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "section_body_contains_heading");
    assert.equal(result.refinedMarkdown, undefined);
  });
});

describe("validatePhaseSizeEstimate (pure)", () => {
  test("an estimate at any size is accepted without justification", () => {
    for (const logicLoc of [0, 100, 500, 1500, 5000]) {
      const result = validatePhaseSizeEstimate({ logicLoc, tier: "default" }, 400);
      assert.equal(result.ok, true, String(logicLoc));
      assert.equal(result.logicLoc, logicLoc);
    }
  });

  test("tier defaults to \"default\" when omitted", () => {
    const result = validatePhaseSizeEstimate({ sourceFiles: ["src/a.mjs"], logicLoc: 100 }, 400);
    assert.equal(result.ok, true);
    assert.equal(result.tier, "default");
  });

  test("a missing estimate is unknown", () => {
    for (const missing of [undefined, null]) {
      const result = validatePhaseSizeEstimate(missing);
      assert.equal(result.ok, true);
      assert.equal(result.logicLoc, null);
      assert.equal(result.body, "- Estimated logic LOC: unknown");
    }
  });

  test("the removed split and merge outputs are gone", () => {
    const result = validatePhaseSizeEstimate({ logicLoc: 5000, oversizeJustification: "x", mergeAssessment: "y" }, 400);
    for (const key of ["overBudget", "oversizeNote", "mergeCandidate"]) assert.equal(key in result, false, key);
  });

  test("non-integer or negative logicLoc fails closed", () => {
    assert.equal(validatePhaseSizeEstimate({ sourceFiles: ["src/a.mjs"], logicLoc: 1.5 }).reason, "invalid_size_estimate_loc");
    assert.equal(validatePhaseSizeEstimate({ sourceFiles: ["src/a.mjs"], logicLoc: -1 }).reason, "invalid_size_estimate_loc");
    assert.equal(validatePhaseSizeEstimate({ sourceFiles: ["src/a.mjs"], logicLoc: "100" }).reason, "invalid_size_estimate_loc");
  });

  test("a present non-object estimate fails closed and is never read as unknown", () => {
    for (const present of [500, "500", 0, false, ""]) {
      assert.equal(validatePhaseSizeEstimate(present).reason, "invalid_size_estimate_loc", JSON.stringify(present));
    }
  });

  test("an unrecognized tier fails closed", () => {
    const result = validatePhaseSizeEstimate({ sourceFiles: ["src/a.mjs"], logicLoc: 100, tier: "t2" }, 400);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid_size_estimate_tier");
  });

  test("falls back to the default softLoc when no threshold is passed", () => {
    assert.equal(validatePhaseSizeEstimate({ logicLoc: 400 }).softLoc, 400);
  });
});

describe("validatePhaseSizeEstimate PLAN-SIZE-BAND", () => {
  test("a present estimate with no source files is accepted at any LOC", () => {
    for (const sourceFiles of [undefined, [], ["  "]]) {
      const result = validatePhaseSizeEstimate({ logicLoc: 50, sourceFiles }, 400);
      assert.equal(result.ok, true);
      assert.match(result.body, /Source files: none/u);
    }
  });

  test("the body lists the source files", () => {
    assert.match(validatePhaseSizeEstimate({ sourceFiles: ["a.mjs", "b.mjs"], logicLoc: 10 }, 400).body, /Source files: a\.mjs, b\.mjs/u);
  });
});

describe("local-planning worked example", () => {
  test("the Size estimate section of the worked example is the validator's own output", () => {
    const doc = readFileSync(new URL("../../../skills/docs/local-planning.md", import.meta.url), "utf8");
    const example = doc.slice(doc.indexOf("### Stage 3 — Refined in place"));
    const section = example.match(/^## Size estimate\n\n((?:- .*\n)+)/mu)?.[1].trimEnd();
    assert.ok(section, "worked example carries a Size estimate section");
    const field = (label) => section.match(new RegExp(`^- ${label}: (.*)$`, "mu"))?.[1];
    const result = validatePhaseSizeEstimate(
      {
        logicLoc: Number(field("Estimated logic LOC")),
        tier: field("Tier"),
        sourceFiles: field("Source files").split(", "),
      },
      400,
    );
    assert.equal(result.ok, true);
    assert.equal(result.body, section);
  });
});
