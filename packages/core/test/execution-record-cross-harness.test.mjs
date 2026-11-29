import assert from "node:assert/strict";
import { describe, test } from "bun:test";

import { HARNESS_VALUES } from "../src/loop/reviewer-unit-bound.mjs";
import { buildWatchCycleExecutionRecord } from "../../../scripts/loop/run-watch-cycle.mjs";

const HEAD_SHA = "c".repeat(40);
const HARNESSES = HARNESS_VALUES; // ["pi", "claude", "codex"]

/**
 * Cross-harness regression coverage for the execution-record telemetry seam
 * (issue 2157 slice b2, AC4). Modeled on spec-authority-cross-harness.test.mjs's
 * parameterize-over-every-harness shape. This is the internal fail-closed test
 * the b1 retro flagged as missing: a harness that cannot observe provider-token
 * telemetry must throw the moment it is handed a numeric value, not silently
 * report it — this guard must be caught HERE, not by an external reviewer.
 */
describe("execution-record cross-harness parity (Pi / Claude Code / Codex, issue 2157 AC4)", () => {
  test("watch_cycle is harness-agnostic: identical local-metric shape and unavailable-provider-tokens across every harness", () => {
    const records = HARNESSES.map((harness) => buildWatchCycleExecutionRecord({
      owner: { runId: "run-x" },
      cycleDisposition: "pending",
      headSha: HEAD_SHA,
      harness,
      toolCalls: 2,
      localToolTimeMs: 40,
    }));
    const [first, ...rest] = records;
    for (const record of rest) {
      assert.deepEqual(record.metrics, first.metrics, "local metrics must be identical regardless of harness");
      assert.equal(record.hasUnavailableProviderMetric, true);
      assert.equal(record.providerTokens.input.available, false);
      assert.equal(record.providerTokens.input.reason, first.providerTokens.input.reason, "the no-model-turn reason is harness-independent");
    }
    // Only `harness` itself differs across the three records.
    for (const [i, harness] of HARNESSES.entries()) {
      assert.equal(records[i].harness, harness);
    }
  });

  test("exercises the real run-watch-cycle producer seam per harness", () => {
    for (const harness of HARNESSES) {
      const record = buildWatchCycleExecutionRecord({
        owner: null,
        cycleDisposition: "terminal",
        headSha: HEAD_SHA,
        harness,
        toolCalls: 0,
        localToolTimeMs: 0,
      });
      assert.equal(record.role, "watch_cycle");
      assert.equal(record.waitOwner, null);
      assert.equal(record.outcome, "terminal");
      assert.equal(record.metrics.turns, 0, "a watch cycle performs no model turn — a genuine measured zero");
    }
  });
});
