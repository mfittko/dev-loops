import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";

import {
  loadDevLoopConfig,
  resolveGateConfig,
} from "../src/config/config.mts";
import { resolveGateAnglesDynamic } from "../src/loop/gate-angle-selection.mts";

// packages/core/test -> repo root is three levels up.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe(".devloops mandatory angles (pre_approval_gate)", () => {
  test("every configured mandatory angle survives dynamic resolution (fully configurable, not AC/DoD-specific)", async () => {
    const { config } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    const gate = resolveGateConfig(config, "preApproval");
    // The mandatory set is config-driven — e.g. it also includes `contradiction-lens`.
    assert.ok(gate.mandatoryAngles.includes("contradiction-lens"), "contradiction-lens should be a configured mandatory angle");
    const result = await resolveGateAnglesDynamic(config, "preApproval", {
      diff: { nameStatusOutput: "M\tREADME.md\n" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    for (const angle of gate.mandatoryAngles) {
      assert.ok(
        result.recommendedAngles.includes(angle),
        `mandatory angle "${angle}" must survive dynamic resolution; got ${JSON.stringify(result.recommendedAngles)}`,
      );
      assert.ok(!result.skippedAngles.includes(angle), `mandatory angle "${angle}" must not be skipped`);
    }
  });
});

// Repo-root .devloops keeps only per-layer DELTAS on top of
// extension-defaults.yaml's shipped angle pools (#1415): byte-identical
// restatements were trimmed, leaving only the enabled:false drops and the
// mandatory/addition overrides above. This pins the draft-gate drops so a
// future edit can't silently let threat-model/renderer-security merge back in.
describe(".devloops draft-gate angle drops (draft gate)", () => {
  test("draft excludes threat-model and renderer-security, and the seam override restores threat-model", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

    const gate = resolveGateConfig(config, "draft");
    assert.deepEqual(gate.excludeAngles.sort(), ["renderer-security", "threat-model"]);

    // The SECURITY_SENSITIVE_SEAM override brings threat-model back despite the drop.
    const seam = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tscripts/x.mjs",
        diffOutput: "diff --git a/scripts/x.mjs b/scripts/x.mjs\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1 +1,2 @@\n a\n+spawn(cmd);\n",
      },
    });
    assert.ok(seam.recommendedAngles.includes("threat-model"));
    assert.ok(!seam.recommendedAngles.includes("renderer-security"));
  });
});

// DESIGN-SIMPLEST-FIRST (issue 3462): kiss and yagni are mandatory draft angles
// from round 1, and the shipped grill reviewers are kiss and yagni.
describe(".devloops mandatory kiss and yagni draft angles", () => {
  test("a code diff lists kiss and yagni in the draft round and the shipped refinement roles are kiss and yagni", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: { nameStatusOutput: "M\tscripts/x.mjs\n" } });
    for (const angle of ["kiss", "yagni"]) assert.ok(result.recommendedAngles.includes(angle), `${angle} must run for a code diff`);
    assert.deepEqual(config.refinement.roles, ["kiss", "yagni"]);
  });
});
