import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";

import {
  loadDevLoopConfig,
  resolveGateConfig,
  resolveGateAngles,
  resolveGateAnglesDynamic,
} from "../src/config/config.mjs";

// packages/core/test -> repo root is three levels up.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// The acceptance-criteria / definition-of-done verification angle must be a
// MANDATORY pre_approval_gate angle so dynamic angle resolution can never drop
// it (epic #867 / #878).
const AC_DOD_ANGLE = "acceptance-criteria";

describe(".devloops mandatory AC/DoD angle (pre_approval_gate)", () => {
  test("is listed in both angles and mandatoryAngles for preApproval", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

    const gate = resolveGateConfig(config, "preApproval");
    assert.ok(gate.angles?.includes(AC_DOD_ANGLE), "preApproval.angles must include acceptance-criteria");
    assert.ok(
      gate.mandatoryAngles.includes(AC_DOD_ANGLE),
      "preApproval.mandatoryAngles must include acceptance-criteria",
    );
    // pr-checklist stays mandatory alongside it.
    assert.ok(gate.mandatoryAngles.includes("pr-checklist"));
  });

  test("survives static resolveGateAngles", async () => {
    const { config } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    const angles = resolveGateAngles(config, "preApproval");
    assert.ok(Array.isArray(angles));
    assert.ok(angles.includes(AC_DOD_ANGLE));
  });

  test("survives dynamic angle resolution (mandatory floor) for an unrelated change", async () => {
    const { config } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    // Force dynamicAngles on for this gate and feed a docs-only diff that would
    // otherwise drop most code lenses — the mandatory floor must keep AC/DoD.
    const dynConfig = {
      ...config,
      gates: {
        ...config.gates,
        preApproval: { ...config.gates.preApproval, dynamicAngles: true },
      },
    };
    const result = await resolveGateAnglesDynamic(dynConfig, "preApproval", {
      diff: { nameStatusOutput: "M\tREADME.md\n" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(
      result.recommendedAngles.includes(AC_DOD_ANGLE),
      `acceptance-criteria must survive dynamic resolution; got ${JSON.stringify(result.recommendedAngles)}`,
    );
    assert.ok(!result.skippedAngles.includes(AC_DOD_ANGLE));
  });

  test("every configured mandatory angle survives dynamic resolution (fully configurable, not AC/DoD-specific)", async () => {
    const { config } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    const gate = resolveGateConfig(config, "preApproval");
    // The mandatory set is config-driven — e.g. it also includes `contradiction-lens`.
    assert.ok(gate.mandatoryAngles.includes("contradiction-lens"), "contradiction-lens should be a configured mandatory angle");
    const dynConfig = {
      ...config,
      gates: { ...config.gates, preApproval: { ...config.gates.preApproval, dynamicAngles: true } },
    };
    const result = await resolveGateAnglesDynamic(dynConfig, "preApproval", {
      diff: { nameStatusOutput: "M\tREADME.md\n" },
    });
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
  test("draft excludes threat-model and renderer-security but keeps the rest of the shipped draft pool", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

    const gate = resolveGateConfig(config, "draft");
    assert.deepEqual(gate.excludeAngles.sort(), ["renderer-security", "threat-model"]);

    const draftAngles = resolveGateAngles(config, "draft");
    assert.ok(!draftAngles.includes("threat-model"));
    assert.ok(!draftAngles.includes("renderer-security"));

    // The SECURITY_SENSITIVE_SEAM override brings threat-model back despite the drop.
    const seam = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tscripts/x.mjs",
        diffOutput: "diff --git a/scripts/x.mjs b/scripts/x.mjs\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1 +1,2 @@\n a\n+spawn(cmd);\n",
      },
    });
    assert.ok(seam.recommendedAngles.includes("threat-model"));
    assert.ok(!seam.recommendedAngles.includes("renderer-security"));
    // A handful of the shipped draft-pool angles this repo's .devloops no
    // longer restates must still resolve (inherited from extension-defaults).
    for (const angle of ["scope", "coverage", "ci-guard", "pr-description"]) {
      assert.ok(draftAngles.includes(angle), `draft angles must still include shipped angle "${angle}"`);
    }
  });
});

// DESIGN-SIMPLEST-FIRST (issue 3462): kiss and yagni are mandatory draft angles
// from round 1, and the shipped grill reviewers are kiss and yagni.
describe(".devloops mandatory kiss and yagni draft angles", () => {
  test("a code diff lists kiss and yagni in the draft round and the shipped refinement roles are kiss and yagni", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);
    const gate = resolveGateConfig(config, "draft");
    for (const angle of ["kiss", "yagni"]) assert.ok(gate.mandatoryAngles.includes(angle), `${angle} must be mandatory`);
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: { nameStatusOutput: "M\tscripts/x.mjs\n" } });
    for (const angle of ["kiss", "yagni"]) assert.ok(result.recommendedAngles.includes(angle), `${angle} must run for a code diff`);
    assert.deepEqual(config.refinement.roles, ["kiss", "yagni"]);
  });
});
