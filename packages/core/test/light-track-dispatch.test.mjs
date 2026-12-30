import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import { resolveGateDispatchMode, resolveReviewProportionality } from "../src/loop/gate-dispatch-policy.mts";

const lightConfig = () => ({
  version: 1,
  localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
  gates: { preApproval: { blockCleanOnFindingSeverities: ["high", "medium"] }, draft: { blockCleanOnFindingSeverities: ["high"] } },
});

// A small UI change over the file cap: three non-doc files, clean size outcome, nothing unclassified.
const CLEAN = { outcome: "pass", wholeLogicLoc: 5, tierLogicLoc: { t1: 0 }, unclassifiedPaths: [] };
const OVER = { changedFiles: ["src/a.css", "src/b.css", "src/c.css"], sizeOutcome: CLEAN };
const GRANT = { hasLightTrack: true, lightTrackSource: "issue #42" };

describe("resolveGateDispatchMode with a light-track grant", () => {
  test("without the grant an over-threshold diff is over_threshold", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", OVER);
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "over_threshold"]);
  });

  test("the grant lifts only the over check and names its source", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT });
    assert.equal(result.mode, "inline");
    assert.equal(result.reason, "operator_light_track");
    assert.equal(result.source, "issue #42");
  });

  test("a grant on a PR over the weighted line cap lifts that check as well", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { changedFiles: ["src/a.css"], sizeOutcome: { ...CLEAN, wholeLogicLoc: 500 }, hasLightTrack: true, lightTrackSource: "PR #7" });
    assert.deepEqual([result.mode, result.reason, result.source], ["inline", "operator_light_track", "PR #7"]);
  });

  test("an unclassified path in the size outcome gives full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, sizeOutcome: { ...CLEAN, unclassifiedPaths: ["src/odd.xyz"] } });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "size_outcome_unclassified_path"]);
  });

  test("a size outcome without the unclassifiedPaths field counts as ambiguity", () => {
    const { unclassifiedPaths: _omitted, ...withoutList } = CLEAN;
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, sizeOutcome: withoutList });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "size_outcome_unavailable"]);
  });

  test("the gate:full label still wins over the grant", () => {
    assert.equal(resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, hasFullLabel: true }).reason, "gate_full_label");
  });

  test("a risk-path touch still gives full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, changedFiles: [...OVER.changedFiles, "scripts/loop/check-size-budget.mjs"] });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "risk_path_touch"]);
  });

  test("a config-source touch still gives full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, changedFiles: [...OVER.changedFiles, ".devloops"] });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "config_source_touch"]);
  });

  test("unavailable changed files still give full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { sizeOutcome: CLEAN, ...GRANT });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "changed_files_unavailable"]);
  });

  for (const outcome of ["escalate", "block"]) {
    test(`a size outcome of ${outcome} still gives full_fanout`, () => {
      const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, sizeOutcome: { ...CLEAN, outcome } });
      assert.deepEqual([result.mode, result.reason], ["full_fanout", `size_outcome_${outcome}`]);
    });
  }

  test("a nonzero T1 slice still gives full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, sizeOutcome: { ...CLEAN, tierLogicLoc: { t1: 3 } } });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "size_outcome_t1"]);
  });

  test("a missing size outcome still gives full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { changedFiles: OVER.changedFiles, ...GRANT });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "size_outcome_unavailable"]);
  });

  test("a blocking inline finding on a light-track PR escalates to full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, inlineFindingSeverities: ["high"] });
    assert.deepEqual([result.mode, result.reason], ["full_fanout", "escalated"]);
    assert.equal(resolveGateDispatchMode(lightConfig(), "draft", { ...OVER, ...GRANT, inlineFindingSeverities: ["low"] }).mode, "inline");
  });

  test("an under-threshold diff without a grant still reports under_threshold and no source", () => {
    const result = resolveGateDispatchMode(lightConfig(), "draft", { changedFiles: ["src/a.css"], sizeOutcome: CLEAN });
    assert.deepEqual([result.mode, result.reason, "source" in result], ["inline", "under_threshold", false]);
  });
});

describe("resolveReviewProportionality with a light-track grant", () => {
  test("the plan is inline, carries its source and sets no size-cap floor", () => {
    const plan = resolveReviewProportionality(lightConfig(), "draft", { ...OVER, ...GRANT });
    assert.deepEqual([plan.mode, plan.reason, plan.source, plan.floors.sizeCap], ["inline", "operator_light_track", "issue #42", false]);
  });

  test("a plan without a grant carries no source key", () => {
    assert.equal("source" in resolveReviewProportionality(lightConfig(), "draft", OVER), false);
  });
});
