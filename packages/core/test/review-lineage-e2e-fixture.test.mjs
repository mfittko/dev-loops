import assert from "node:assert/strict";
import { test } from "bun:test";

import { consolidateFanin } from "../src/loop/gate-fanin.mts";
import { resolveRoleModel } from "../src/config/role-routing.mts";

// The mandatory primer barrier is retired, so this case keeps only the Codex
// model-inheritance assertions and the fan-in verdict, with no primer phase.
test("Codex resolves no pinned model and a clean angle result consolidates to a clean fan-in", () => {
  const config = { models: { tiers: { high: { claude: "opus", pi: "pi-review" } } } };
  assert.equal(resolveRoleModel(config, { role: "correctness", harness: "codex", kind: "angle" }), null);
  assert.equal(consolidateFanin({ angleResults: [{ angle: "correctness", verdict: "clean", findings: [] }] }).verdict, "clean");
});
