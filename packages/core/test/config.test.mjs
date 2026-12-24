import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";

import {
  DevLoopConfigSchema,
  FileConfigSchema,
  BUILT_IN_DEFAULTS,
  BLOCKING_SEVERITY_SPELLINGS,
  DEFAULT_LABEL_ALLOWLIST,
  assertLabelsAllowed,
  loadLabelAllowlist,
  resolveLabelAllowlist,
} from "../src/config/config.mjs";
import { backoffMaxConcurrent, LEGACY_SEVERITY_ALIASES } from "../src/loop/gate-fanin.mjs";
import { NEUTRAL_RUN_ID_VAR, RUN_ID_MARKERS } from "../src/loop/run-context.mjs";
import {
  resolveConductorModel,
  resolveConductorSettings,
  resolveRoleSettings,
  resolveAutonomyStopAt,
  resolveHumanMergeOnly,
  resolveEffectiveMergeAuthorized,
  resolveEffectiveMergeAuthorizedFromLoad,
  resolveRefinementConfig,
  resolveRefinement,
  resolveGateConfig,
  loadDevLoopConfig,
  resolveGateAngles,
  resolveGateAngleContract,
  resolveRejectForeignAngles,
  resolveGateAnglesDynamic,
  resolveGateTier,
  resolveReviewerRole,
  resolveAnglePool,
  resolveWorkflowConfig,
  resolveLightMode,
  resolveIssuelessEnabled,
  resolveGateDispatchMode,
  countLightModeFiles,
  lightModeCapState,
  touchesConfigSource,
  resolveReviewProportionality,
  isSizeOutcomeT1Clean,
  touchesRiskPath,
  isVersionOnlyManifestChange,
  RISK_PATH_DENYLIST_DEFAULT,
  SCOPE_COUNT_EXCLUDE_GLOBS,
  GENERATED_MIRROR_GLOBS,
  isScopeCountExcluded,
  resolveFanoutGroups,
  resolveMaxAnglesPerGroup,
  resolveFanoutMaxConcurrent,
  resolveFanoutSequential,
  resolveFanoutEffectiveConcurrency,
  DEFAULT_MAX_ANGLES_PER_GROUP,
  DEFAULT_FANOUT_MAX_CONCURRENT,
  CLAUDE_MAX_EFFECTIVE_CONCURRENT,
  resolveGateAngleScope,
  resolveEffectiveCopilotRoundCap,
  GATE_FULL_LABEL,
  resolveRequireFanoutEvidence,
  resolveRequireFanoutProvenance,
  FANOUT_PROVENANCE_MIN_REVIEWERS,
  resolveGatePostFindingsComments,
  resolveRoleModel,
  resolveBaseBranch,
  resolveTrackerProvider,
  resolveTrackerBoard,
  resolvePostMergeActions,
} from "../src/config/config.mjs";
import { analyzeDiff } from "../src/analysis/diff-analyzer.mjs";

test("Codex conductor settings are strict, isolated, and merged field by field", async () => {
  const legacy = { conductor: "legacy", roles: { "dev-loop": "legacy-role" } };
  assert.deepEqual(resolveConductorSettings({ models: legacy }, { harness: "codex" }), { model: null, reasoningEffort: null });
  for (const conductor of [{ model: " native " }, { reasoningEffort: " medium " }, { model: null, reasoningEffort: null }]) {
    const parsed = FileConfigSchema.parse({ version: 1, models: { ...legacy, harnesses: { codex: { conductor } } } });
    assert.deepEqual(resolveConductorSettings(parsed, { harness: "codex" }), {
      model: conductor.model?.trim() ?? null, reasoningEffort: conductor.reasoningEffort?.trim() ?? null,
    });
    assert.equal(resolveConductorModel(parsed), "legacy");
    for (const harness of ["pi", "claude"]) assert.equal(resolveRoleModel(parsed, { role: "dev-loop", harness }), "legacy-role");
  }
  for (const codex of [{ conductor: {} }, { conductor: { model: " " } }, { conductor: { reasoningEffort: 1 } }, { conductor: { extra: true } }, { angles: {} }]) {
    assert.equal(FileConfigSchema.safeParse({ version: 1, models: { harnesses: { codex } } }).success, false, JSON.stringify(codex));
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-conductor-"));
  try {
    await mkdir(path.join(dir, ".pi/dev-loop"), { recursive: true });
    await writeFile(path.join(dir, ".pi/dev-loop/defaults.json"), JSON.stringify({ version: 1, models: { harnesses: { codex: { conductor: { model: "native", reasoningEffort: "medium" } } } } }));
    for (const conductor of [{ model: null }, { reasoningEffort: null }, { model: "other" }]) {
      await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { conductor } } } }));
      const loaded = await loadDevLoopConfig({ repoRoot: dir });
      assert.deepEqual(loaded.errors, []);
      assert.deepEqual(resolveConductorSettings(loaded.config, { harness: "codex" }), { model: "native", reasoningEffort: "medium", ...conductor });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("Codex roles select whole objects, isolate legacy values and reject malformed settings", () => {
  const models = { roles: { developer: "legacy" }, roleTiers: { developer: "low" }, harnesses: { codex: {
    tiers: { low: { model: "tier", reasoningEffort: "high" } }, roles: { developer: { model: "explicit" } },
  } } };
  const resolve = () => resolveRoleSettings({ models }, { role: "developer", harness: "codex" });
  assert.deepEqual(resolve(), { model: "explicit", reasoningEffort: null });
  models.roleTiers.developer = "inherit";
  assert.deepEqual(resolve(), { model: "explicit", reasoningEffort: null });
  models.harnesses.codex.roles.developer = { model: null, reasoningEffort: null };
  assert.deepEqual(resolve(), { model: null, reasoningEffort: null });
  delete models.harnesses.codex.roles.developer;
  assert.deepEqual(resolve(), { model: null, reasoningEffort: null });
  models.roleTiers.developer = "low";
  assert.deepEqual(resolve(), { model: "tier", reasoningEffort: "high" });
  assert.equal(resolveRoleModel({ models }, { role: "developer", harness: "codex" }), "tier");
  assert.equal(resolveRoleModel({ models }, { role: "developer", harness: "codex", kind: "angle" }), null);
  delete models.harnesses;
  assert.deepEqual(resolve(), { model: null, reasoningEffort: null });
  for (const harness of ["pi", "claude"]) assert.equal(resolveRoleModel({ models }, { role: "developer", harness }), "legacy");
  for (const map of ["roles", "tiers"]) {
    for (const value of [{}, null, [], "model", { model: " " }, { reasoningEffort: 2 }, { extra: true }]) {
      assert.equal(FileConfigSchema.safeParse({ version: 1, models: { harnesses: { codex: { [map]: { developer: value } } } } }).success, false);
    }
  }
});

test("Codex map keys normalize before layer merging and retain omitted fields", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-map-keys-"));
  try {
    await mkdir(path.join(dir, ".pi/dev-loop"), { recursive: true });
    for (const map of ["roles", "tiers"]) {
      for (const [lowerKey, upperKey] of [["docs", " docs "], [" docs ", "docs"]]) {
        const models = { ...(map === "tiers" ? { roleTiers: { docs: "docs" } } : {}), roles: { docs: "legacy" } };
        await writeFile(path.join(dir, ".pi/dev-loop/defaults.json"), JSON.stringify({ version: 1, models: {
          ...models, harnesses: { codex: { [map]: { [lowerKey]: { model: "lower", reasoningEffort: "high" } } } },
        } }));
        for (const override of [{ model: "upper" }, { model: null }, { reasoningEffort: null }]) {
          await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: {
            harnesses: { codex: { [map]: { [upperKey]: override } } },
          } }));
          const loaded = await loadDevLoopConfig({ repoRoot: dir });
          assert.deepEqual(loaded.errors, []);
          assert.deepEqual(resolveRoleSettings(loaded.config, { role: "docs", harness: "codex" }), {
            model: "lower", reasoningEffort: "high", ...override,
          });
          for (const harness of ["claude", "pi"]) {
            assert.equal(resolveRoleModel(loaded.config, { role: "docs", harness }), "legacy");
          }
        }
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Codex maps merge fields and validate aliases against final layers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codex-roles-"));
  try {
    await mkdir(path.join(dir, ".pi/dev-loop"), { recursive: true });
    const lower = { version: 1, models: { roleTiers: { developer: "custom" }, harnesses: { codex: {
      conductor: { model: "conductor" }, roles: { docs: { model: "writer", reasoningEffort: "medium" } },
      tiers: { low: { model: "low", reasoningEffort: "high" } },
    } } } };
    const upper = { version: 1, models: { harnesses: { codex: {
      roles: { docs: { model: null }, quality: { reasoningEffort: "low" } },
      tiers: { custom: { model: " custom " }, low: { reasoningEffort: null } },
    } } } };
    await writeFile(path.join(dir, ".pi/dev-loop/defaults.json"), JSON.stringify(lower));
    await writeFile(path.join(dir, ".devloops"), JSON.stringify(upper));
    const loaded = await loadDevLoopConfig({ repoRoot: dir });
    assert.deepEqual(loaded.errors, []);
    for (const [role, expected] of [["developer", { model: "custom", reasoningEffort: null }], ["docs", { model: null, reasoningEffort: "medium" }], ["quality", { model: null, reasoningEffort: "low" }], ["fixer", { model: "low", reasoningEffort: null }]]) {
      assert.deepEqual(resolveRoleSettings(loaded.config, { role, harness: "codex" }), expected);
    }
    assert.equal(resolveConductorSettings(loaded.config, { harness: "codex" }).model, "conductor");
    assert.equal(resolveRoleModel(loaded.config, { role: "developer", harness: "pi" }), null);
    delete upper.models.harnesses.codex.tiers.custom;
    await writeFile(path.join(dir, ".devloops"), JSON.stringify(upper));
    assert.match(JSON.stringify((await loadDevLoopConfig({ repoRoot: dir })).errors), /unknown model tier alias/);
    lower.models = { roleTiers: { developer: "legacy-custom" } };
    upper.models = { tiers: { "legacy-custom": { pi: "legacy" } } };
    await writeFile(path.join(dir, ".pi/dev-loop/defaults.json"), JSON.stringify(lower));
    await writeFile(path.join(dir, ".devloops"), JSON.stringify(upper));
    assert.deepEqual((await loadDevLoopConfig({ repoRoot: dir })).errors, []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// #1592: a few fixtures below deliberately keep pre-rename severity spellings
// ("must-fix"/"worth-fixing-now"/"nice-to-have") as INPUT — this is
// intentional backward-compat coverage (normalizeSeverity normalizes them on
// read), not stale fixture drift; do not mass-rewrite them to the canonical
// spelling.
// ============================================================================
// Schema validation tests (S1–S26)
// ============================================================================

describe("schema validation", () => {
  test("ci.headsNeverCheckless defaults to false when unset and rejects a non-boolean", () => {
    assert.equal(DevLoopConfigSchema.parse({ version: 1, ci: {} }).ci.headsNeverCheckless, false);
    assert.equal(DevLoopConfigSchema.parse({ version: 1, ci: { headsNeverCheckless: true } }).ci.headsNeverCheckless, true);
    assert.equal(DevLoopConfigSchema.safeParse({ version: 1, ci: { headsNeverCheckless: "yes" } }).success, false);
  });

  test("S1: full valid config parses successfully", () => {
    const input = {
      version: 1,
      strategy: "local-first",
      models: { conductor: "gpt-5", roles: { security: "gpt-5" } },
      refinement: { fanOut: 5, mode: "sequential", roles: ["security"] },
      gates: {
        draft: { angles: ["style", "correctness"], required: true, requireCi: true },
        preApproval: { angles: ["dry", "kiss", "yagni"], required: false, requireCi: true },
      },
      autonomy: { stopAt: ["draft-pr", "merge"] },
      workflow: {
        asyncStartMode: "required",
        requireRetrospective: true,
        requireDraftFirst: false,
        devModeDefault: true,
      },
    };
    const result = DevLoopConfigSchema.safeParse(input);
    assert.ok(result.success, "full config should parse");
    assert.equal(result.data.version, 1);
  });

  test("S2: minimal config (only version: 1) parses successfully", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 1 });
    assert.ok(result.success);
    assert.equal(result.data.version, 1);
    // Optional families are undefined — BUILT_IN_DEFAULTS fills gaps at load time
    assert.equal(result.data.strategy, undefined);
    assert.equal(result.data.refinement, undefined);
  });

  test("S3: missing version field", () => {
    const result = DevLoopConfigSchema.safeParse({});
    assert.ok(!result.success);
  });

  test("S4: wrong version (version: 2)", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 2 });
    assert.ok(!result.success);
  });

  test("S5: unknown top-level key rejected", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 1, unknownKey: true });
    assert.ok(!result.success);
  });

  test("the removed worktree.commitMsgGuard.requireClaudeSession key is rejected as an unrecognized key", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 1, worktree: { commitMsgGuard: { requireClaudeSession: true } } });
    assert.ok(!result.success);
    assert.ok(result.error.issues.some(
      (issue) => issue.code === "unrecognized_keys"
        && issue.path.join(".") === "worktree"
        && issue.keys.includes("commitMsgGuard"),
    ));
  });

  test("S6: strategy is a bare enum (flattened, #1404) — an object value is rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      strategy: { default: "tracker-first" },
    });
    assert.ok(!result.success);
  });

  test("S7: unknown nested key inside models rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { conductor: "gpt-5", unknownKey: true },
    });
    assert.ok(!result.success);
  });

  test("S8: unknown nested key inside refinement rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 3, unknownKey: true },
    });
    assert.ok(!result.success);
  });

  test("S9: unknown nested key inside gates rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { unknownKey: true },
    });
    assert.ok(!result.success);
  });

  test("S10: unknown nested key inside autonomy rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      autonomy: { stopAt: ["merge"], unknownKey: true },
    });
    assert.ok(!result.success);
  });

  test("S10b: workflow family parses when all supported keys are present", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      workflow: {
        asyncStartMode: "required",
        requireRetrospective: true,
        requireDraftFirst: false,
        devModeDefault: true,
      },
    });
    assert.ok(result.success);
    assert.equal(result.data.workflow.asyncStartMode, "required");
    assert.equal(result.data.workflow.requireRetrospective, true);
    assert.equal(result.data.workflow.requireDraftFirst, false);
    assert.equal(result.data.workflow.devModeDefault, true);
  });

  test("S10c: unknown nested key inside workflow rejected", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      workflow: {
        asyncStartMode: "required",
        requireRetrospective: true,
        requireDraftFirst: false,
        devModeDefault: true,
        unknownKey: true,
      },
    });
    assert.ok(!result.success);
  });

  test("S10d: workflow.stallDetection parses and resolves (#1669)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      workflow: {
        asyncStartMode: "required",
        requireRetrospective: false,
        requireDraftFirst: false,
        devModeDefault: false,
        stallDetection: { enabled: true, thresholdMinutes: 7 },
      },
    });
    assert.ok(result.success);
    assert.equal(result.data.workflow.stallDetection.enabled, true);
    assert.equal(result.data.workflow.stallDetection.thresholdMinutes, 7);

    // unknown key inside stallDetection rejected
    const bad = DevLoopConfigSchema.safeParse({
      version: 1,
      workflow: {
        requireRetrospective: false,
        requireDraftFirst: false,
        devModeDefault: false,
        stallDetection: { enabled: true, bogus: 1 },
      },
    });
    assert.ok(!bad.success);

    // resolver returns defaults when unset
    const resolved = resolveWorkflowConfig({}, "stallDetection");
    assert.equal(resolved.enabled, true);
    assert.equal(resolved.thresholdMinutes, 5);

    // resolver honors explicit override
    const overridden = resolveWorkflowConfig(
      { workflow: { stallDetection: { enabled: false, thresholdMinutes: 9 } } },
      "stallDetection"
    );
    assert.equal(overridden.enabled, false);
    assert.equal(overridden.thresholdMinutes, 9);

    // laneThresholdMinutes (#1963): default 120, int >= 1, configurable
    assert.equal(resolved.laneThresholdMinutes, 120);
    const lane = { version: 1, workflow: { requireRetrospective: false, requireDraftFirst: false, devModeDefault: false } };
    const withLane = DevLoopConfigSchema.safeParse({ ...lane, workflow: { ...lane.workflow, stallDetection: { laneThresholdMinutes: 30 } } });
    assert.ok(withLane.success);
    assert.equal(resolveWorkflowConfig(withLane.data, "stallDetection").laneThresholdMinutes, 30);
    assert.ok(!DevLoopConfigSchema.safeParse({ ...lane, workflow: { ...lane.workflow, stallDetection: { laneThresholdMinutes: 0 } } }).success);
  });

  test("S11: strategy.default bad enum", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      strategy: "neither",
    });
    assert.ok(!result.success);
  });

  test("S11b: inputSource.default bad enum", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      inputSource: "local-docs",
    });
    assert.ok(!result.success);
  });

  test("S12: refinement.mode bad enum", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 3, mode: "async" },
    });
    assert.ok(!result.success);
  });

  test("S13: refinement.fanOut is 0", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 0 },
    });
    assert.ok(!result.success);
  });

  test("S14: refinement.fanOut is 11", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 11 },
    });
    assert.ok(!result.success);
  });

  test("S15: refinement.fanOut is a float", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 2.5 },
    });
    assert.ok(!result.success);
  });

  test("S16: refinement.fanOut is negative", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: -1 },
    });
    assert.ok(!result.success);
  });

  test("S17: refinement.fanOut is a string", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: "three" },
    });
    assert.ok(!result.success);
  });

  test("S17b: refinement.maxCopilotRounds must be a non-negative integer (0 = Copilot gate disabled)", () => {
    // 0 is valid and disables the external Copilot review gate (#832).
    const zero = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 0 },
    });
    assert.ok(zero.success, "maxCopilotRounds: 0 must be accepted (Copilot opt-out)");
    assert.equal(zero.data.refinement.maxCopilotRounds, 0);
    // Negative is still rejected.
    const negative = DevLoopConfigSchema.safeParse({
      version: 1,
      refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: -1 },
    });
    assert.ok(!negative.success);
  });

  test("S18: autonomy.stopAt contains unknown gate name", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      autonomy: { stopAt: ["bad-gate"] },
    });
    assert.ok(!result.success);
  });

  test("S19: autonomy.stopAt is a string instead of array", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      autonomy: { stopAt: "merge" },
    });
    assert.ok(!result.success);
  });

  test("S19b: autonomy.humanMergeOnly accepted as boolean; absent → undefined (issue #910)", () => {
    const set = DevLoopConfigSchema.safeParse({
      version: 1,
      autonomy: { stopAt: [], humanMergeOnly: true },
    });
    assert.ok(set.success, "humanMergeOnly: true should parse");
    assert.equal(set.data.autonomy.humanMergeOnly, true);

    const absent = DevLoopConfigSchema.safeParse({ version: 1, autonomy: { stopAt: ["merge"] } });
    assert.ok(absent.success);
    assert.equal(absent.data.autonomy.humanMergeOnly, undefined);

    const bad = DevLoopConfigSchema.safeParse({
      version: 1,
      autonomy: { stopAt: ["merge"], humanMergeOnly: "yes" },
    });
    assert.ok(!bad.success, "non-boolean humanMergeOnly rejected");
  });

  test("S20: root is null", () => {
    const result = DevLoopConfigSchema.safeParse(null);
    assert.ok(!result.success);
  });

  test("S21: root is array", () => {
    const result = DevLoopConfigSchema.safeParse([{ version: 1 }]);
    assert.ok(!result.success);
  });

  test("S22: root is string", () => {
    const result = DevLoopConfigSchema.safeParse("not-an-object");
    assert.ok(!result.success);
  });

  test("S23: empty object", () => {
    const result = DevLoopConfigSchema.safeParse({});
    assert.ok(!result.success);
  });

  // S24 (strategy.byWorkflow rejected) removed: strategy is now a bare enum
  // (#1404), so "an object under strategy is rejected" is already covered by
  // S6 above — a second object-shape variant added nothing.

  test("S25: models.roles has empty string value", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { roles: { security: "" } },
    });
    assert.ok(!result.success);
  });

  test("S26: deeply nested unknown key inside gates.draft", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { draft: { angles: ["style"], unknownNested: true } },
    });
    assert.ok(!result.success);
  });

  test("S26b: angle categories/kinds bindings parse with known names (#1938 Gap 2)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: {
        draft: {
          angles: [
            { name: "blast-radius", categories: ["LOGIC_CHANGE", "SECURITY_SENSITIVE_SEAM"] },
            { name: "i18n-sync", kinds: ["config", "code"] },
          ],
        },
      },
    });
    assert.ok(result.success, "known category/kind names should parse");
  });

  test("S26c: angle categories rejects an unknown change-category name (#1938 Gap 2)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { draft: { angles: [{ name: "blast-radius", categories: ["NOT_A_CATEGORY"] }] } },
    });
    assert.ok(!result.success, "unknown category name must be rejected fail-closed");
  });

  test("S26d: angle kinds rejects an unknown file-kind name (#1938 Gap 2)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { draft: { angles: [{ name: "i18n-sync", kinds: ["ruby"] }] } },
    });
    assert.ok(!result.success, "unknown file-kind name must be rejected fail-closed");
  });

  test("S27: uiReview.run with a valid readyUrl parses", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { run: { command: "npm start", readyUrl: "http://127.0.0.1:3000/health" } },
    });
    assert.ok(result.success);
  });

  test("S28: uiReview.run.readyUrl rejects a malformed URL", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { run: { command: "npm start", readyUrl: "not-a-url" } },
    });
    assert.ok(!result.success);
  });

  test("S28b: uiReview.run.readyUrl rejects a non-http(s) URL", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { run: { command: "npm start", readyUrl: "ftp://example.com/health" } },
    });
    assert.ok(!result.success);
  });

  test("S28c: uiReview.run.readyUrl accepts https", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { run: { command: "npm start", readyUrl: "https://example.com/health" } },
    });
    assert.ok(result.success);
  });

  test("S29: uiReview.run.migrate.destructivePattern rejects a malformed regex", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: {
        run: {
          command: "npm start",
          readyUrl: "http://127.0.0.1:3000/health",
          migrate: { statusCommand: "s", applyCommand: "a", destructivePattern: "[" },
        },
      },
    });
    assert.ok(!result.success);
  });

  test("S30: uiReview.run.migrate.destructivePattern accepts a valid regex", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: {
        run: {
          command: "npm start",
          readyUrl: "http://127.0.0.1:3000/health",
          migrate: { statusCommand: "s", applyCommand: "a", destructivePattern: "drop|truncate" },
        },
      },
    });
    assert.ok(result.success);
  });

  test("S31: destructivePattern valid bare but invalid under `u` flag is rejected at load", () => {
    // `[a-\d]` compiles as `new RegExp(p)` but throws under `new RegExp(p, "iu")`,
    // the exact flags inspectMigrations uses at the destructive-migration boundary.
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: {
        run: {
          command: "npm start",
          readyUrl: "http://127.0.0.1:3000/health",
          migrate: { statusCommand: "s", applyCommand: "a", destructivePattern: "[a-\\d]" },
        },
      },
    });
    assert.ok(!result.success);
  });

  test("S32: uiReview.login with loginUrl + submit/success selectors parses", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { login: { loginUrl: "http://127.0.0.1:3000/login", submitSelector: "button", successSelector: "#home" } },
    });
    assert.ok(result.success);
  });

  test("S33: uiReview.login.loginUrl rejects a non-http(s) URL", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { login: { loginUrl: "ftp://x/login", submitSelector: "b", successSelector: "#h" } },
    });
    assert.ok(!result.success);
  });

  test("S34: uiReview.login requires submitSelector and successSelector", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { login: { loginUrl: "http://x/login", successSelector: "#h" } },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { login: { loginUrl: "http://x/login", submitSelector: "b" } },
    }).success);
  });

  describe("uiReview.light (issue 4191)", () => {
    const light = (over = {}) => ({
      states: [{ name: "summary", path: "/{locale}/summary" }],
      viewports: [{ width: 1280, height: 800 }],
      ...over,
    });
    const parse = (l) => DevLoopConfigSchema.safeParse({ version: 1, uiReview: { light: l } });
    const failsAt = (l, ...keyPath) => {
      const r = parse(l);
      assert.ok(!r.success);
      assert.ok(r.error.issues.some((i) => keyPath.every((k, n) => i.path[n + 2] === k)), JSON.stringify(r.error.issues));
    };

    test("a matrix with states, viewports and locales loads", () => {
      assert.ok(parse(light({ locales: ["en-US", "de-DE"] })).success);
      assert.ok(parse(light()).success);
    });
    test("an empty states list fails at states", () => failsAt(light({ states: [] }), "states"));
    test("an empty viewports list fails at viewports", () => failsAt(light({ viewports: [] }), "viewports"));
    test("a duplicate state name fails at the second state", () => failsAt(light({ states: [{ name: "a", path: "/a" }, { name: "a", path: "/b" }] }), "states", 1));
    test("a duplicate locale fails at the second locale", () => failsAt(light({ locales: ["en-US", "en-US"] }), "locales", 1));
    test("state names with one slug fail at the second state", () => failsAt(light({ states: [{ name: "Checkout Summary", path: "/a" }, { name: "checkout-summary", path: "/b" }] }), "states", 1));
    test("locales with one slug fail at the second locale", () => failsAt(light({ locales: ["en-US", "en_US"] }), "locales", 1));
    test("a state name with an empty slug fails at its name", () => failsAt(light({ states: [{ name: "概要", path: "/a" }] }), "states", 0, "name"));
    test("two state names with an empty slug fail as empty slugs, not duplicates", () => {
      const r = parse(light({ states: [{ name: "概要", path: "/a" }, { name: "---", path: "/b" }] }));
      assert.ok(!r.success);
      assert.ok(r.error.issues.every((i) => /ASCII letter or digit/.test(i.message)), JSON.stringify(r.error.issues));
    });
    test("a locale with an empty slug fails at the locale", () => failsAt(light({ locales: ["---"] }), "locales", 0));
    test("a name with spaces and an ASCII letter still loads", () => assert.ok(parse(light({ states: [{ name: "checkout summary", path: "/a" }, { name: "a", path: "/b" }], locales: ["en-US"] })).success));
    test("a state plus locale pair that collides with another pair fails", () => failsAt(light({ states: [{ name: "a b", path: "/a" }, { name: "a", path: "/b" }], locales: ["c", "b c"] }), "states"));
    test("two distinct state names and locales load", () => assert.ok(parse(light({ states: [{ name: "checkout summary", path: "/a" }, { name: "cart", path: "/b" }], locales: ["en-US", "de-DE"] })).success));
    test("an unknown key under light fails",() => assert.ok(!parse(light({ flows: [] })).success));
    test("an unknown key on a state fails", () => assert.ok(!parse(light({ states: [{ name: "a", path: "/a", click: "#x" }] })).success));
  });

  test("S35: uiReview.flows steps require a known action", () => {
    assert.ok(DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto", path: "/decks" }] }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "teleport" }] }] },
    }).success);
  });

  test("S35b: a selector-based step action requires a selector; goto does not", () => {
    assert.ok(DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "click", selector: "#save" }] }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "click" }] }] },
    }).success);
  });

  test("S35c: goto requires a path and upload requires a value; both rejected at parse time", () => {
    // goto: accepts with a path, rejects without one (a missing path would drive "/").
    assert.ok(DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto", path: "/decks" }] }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto" }] }] },
    }).success);
    // upload: accepts with a value (file path), rejects without one (setInputFiles("") throws).
    assert.ok(DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "upload", selector: "#file", value: "fixtures/a.png" }] }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "upload", selector: "#file" }] }] },
    }).success);
  });

  test("S35d: a step may declare a viewport and an interactionState; both are validated", () => {
    assert.ok(DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto", path: "/", viewport: { width: 390, height: 844 }, interactionState: "error" }] }] },
    }).success);
    // Non-positive viewport dimensions are rejected (a bad descriptor must fail closed).
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto", path: "/", viewport: { width: 0, height: 844 } }] }] },
    }).success);
    // Only the route-named interaction states are accepted.
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { flows: [{ name: "decks", steps: [{ action: "goto", path: "/", interactionState: "wiggle" }] }] },
    }).success);
  });

  test("S36: uiReview.serverLogExceptionPattern rejects a malformed regex", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      uiReview: { serverLogExceptionPattern: "[" },
    }).success);
  });

  // postMerge.actions (#1457): a repo's local post-merge hook actions.
  test("S36b: postMerge.actions with only name+run parses, applying default timeouts", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "sync-checkout", run: "git pull" }] },
    });
    assert.ok(result.success);
    const [action] = result.data.postMerge.actions;
    assert.equal(action.name, "sync-checkout");
    assert.equal(action.run, "git pull");
    assert.equal(action.onlyIfChanged, undefined);
    assert.equal(action.verify, undefined);
    assert.equal(action.timeoutMs, 120000);
    assert.equal(action.verifyTimeoutMs, 60000);
    assert.equal(action.verifyIntervalMs, 2000);
  });

  test("S36c: postMerge.actions with the full optional shape parses", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: {
        actions: [
          {
            name: "restart-service",
            run: "make restart",
            onlyIfChanged: ["src/", "config/"],
            verify: "curl -sf http://localhost:3000/health",
            timeoutMs: 30000,
            verifyTimeoutMs: 15000,
            verifyIntervalMs: 1000,
          },
        ],
      },
    });
    assert.ok(result.success);
  });

  test("S36d: postMerge.actions rejects an action missing name or run", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ run: "git pull" }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "sync-checkout" }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "", run: "git pull" }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "sync-checkout", run: "" }] },
    }).success);
  });

  test("S36e: postMerge.actions rejects an empty-string onlyIfChanged pattern", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "sync-checkout", run: "git pull", onlyIfChanged: [""] }] },
    }).success);
  });

  test("S36f: postMerge.actions rejects a timeoutMs/verifyTimeoutMs/verifyIntervalMs past the ceiling or non-positive", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "a", run: "r", timeoutMs: 600001 }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "a", run: "r", verifyTimeoutMs: 0 }] },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "a", run: "r", verifyIntervalMs: 60001 }] },
    }).success);
  });

  test("S36g: an unknown key inside postMerge or a postMerge action is rejected", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [], unknownKey: true },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      postMerge: { actions: [{ name: "a", run: "r", unknownKey: true }] },
    }).success);
  });

  test("S36h: a config without postMerge still parses exactly as before", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 1 });
    assert.ok(result.success);
    assert.equal(result.data.postMerge, undefined);
  });

  test("S36i: FileConfigSchema accepts postMerge.actions the same as DevLoopConfigSchema", () => {
    const config = { version: 1, postMerge: { actions: [{ name: "sync-checkout", run: "git pull" }] } };
    assert.ok(FileConfigSchema.safeParse(config).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, postMerge: { actions: [{ run: "git pull" }] } }).success);
  });

  // gates.size (fail-closed PR size/tier budget, Phase 1 — check-size-budget.mjs's
  // pure computation; no enforcement wiring yet). See extension-defaults.yaml
  // for the shipped defaults and BUILT_IN_DEFAULTS tests below for AC7.
  test("S37: gates.size accepts full tier config (t1 patterns + sliceHardLoc, t3 patterns)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: {
        size: {
          testDiscount: 0.25,
          absoluteHardLoc: 2000,
          tiers: {
            default: { softLoc: 400, waiverLoc: 1500 },
            t1: { patterns: ["app/models/subscription*", "config/routes.rb"], sliceHardLoc: 400 },
            t3: { patterns: ["app/frontends/*"] },
          },
        },
      },
    });
    assert.ok(result.success);
    assert.deepEqual(result.data.gates.size.tiers.t1.patterns, ["app/models/subscription*", "config/routes.rb"]);
    assert.deepEqual(result.data.gates.size.tiers.t3.patterns, ["app/frontends/*"]);
  });

  test("S37b: gates.size rejects t1 per-tier softLoc/waiverLoc and t3 sliceHardLoc (not honored)", () => {
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { size: { tiers: { t1: { patterns: ["app/models/*"], softLoc: 400 } } } },
    }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { size: { tiers: { t3: { patterns: ["app/frontends/*"], sliceHardLoc: 400 } } } },
    }).success);
  });

  test("S38: gates.size rejects an unknown key (strict schema)", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { size: { testDiscount: 0.25, bogusKey: true } },
    });
    assert.ok(!result.success);
  });

});

describe("decisions config", () => {
  test("loads decisions.triggerPaths and rejects an unknown key or a bad list", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "decisions-config-"));
    try {
      const load = async (decisions) => {
        await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, decisions }));
        return loadDevLoopConfig({ repoRoot: dir });
      };
      const ok = await load({ triggerPaths: ["infra/**"] });
      assert.deepEqual(ok.errors, []);
      assert.deepEqual(ok.config.decisions.triggerPaths, ["infra/**"]);
      for (const bad of [{ dir: "docs/adr" }, { triggerPaths: ["  "] }, { triggerPaths: "infra/**" }]) {
        assert.match(JSON.stringify((await load(bad)).errors), /decisions/u);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// DevLoopConfigSchema.safeParse tests
// ============================================================================

describe("DevLoopConfigSchema.safeParse", () => {
  test("returns { success: true, data } for valid config", () => {
    const result = DevLoopConfigSchema.safeParse({ version: 1 });
    assert.ok(result.success);
  });

  test("returns { success: false, error } for invalid config", () => {
    const result = DevLoopConfigSchema.safeParse({});
    assert.ok(!result.success);
    assert.ok(result.error !== undefined);
  });
});

// ============================================================================
// BUILT_IN_DEFAULTS tests
// ============================================================================

describe("BUILT_IN_DEFAULTS", () => {
  test("is frozen", () => {
    assert.throws(() => { BUILT_IN_DEFAULTS.version = 2; }, TypeError);
  });

  test("has version 1", () => {
    assert.equal(BUILT_IN_DEFAULTS.version, 1);
  });

  test("strategy.default is local-first", () => {
    assert.equal(BUILT_IN_DEFAULTS.strategy, "local-first");
  });

  test("inputSource.default is tracker", () => {
    assert.equal(BUILT_IN_DEFAULTS.inputSource, "tracker");
  });

  test("refinement defaults include fanOut 3, mode parallel, maxCopilotRounds 5, and low-signal defaults", () => {
    assert.equal(BUILT_IN_DEFAULTS.refinement.fanOut, 3);
    assert.equal(BUILT_IN_DEFAULTS.refinement.mode, "parallel");
    assert.equal(BUILT_IN_DEFAULTS.refinement.maxCopilotRounds, 5);
    assert.equal(BUILT_IN_DEFAULTS.refinement.lowSignal.enabled, false);
    assert.equal(BUILT_IN_DEFAULTS.refinement.lowSignal.roundThreshold, 3);
    assert.equal(BUILT_IN_DEFAULTS.refinement.lowSignal.maxComments, 2);
  });

  test("autonomy.stopAt is [merge]", () => {
    assert.deepEqual(BUILT_IN_DEFAULTS.autonomy.stopAt, ["merge"]);
  });

  test("autonomy.humanMergeOnly defaults to false", () => {
    assert.equal(BUILT_IN_DEFAULTS.autonomy.humanMergeOnly, false);
  });

  // P5 (#953) AC2: the tracker-first/built-in posture is unchanged by the
  // local-first extension-defaults opinion. These constants are the built-in
  // surface and must stay tracker-first / high-noise-tolerant.
  test("queue.ghMinIntervalMs defaults to 500 in the built-in defaults and the schema", () => {
    assert.equal(BUILT_IN_DEFAULTS.queue.ghMinIntervalMs, 500);
    assert.equal(FileConfigSchema.parse({ version: 1, queue: {} }).queue.ghMinIntervalMs, 500);
  });

  test("queue.ghMinIntervalMs accepts 0 and 10000 and rejects values outside 0..10000 (the sync slot timeout must cover queued slots)", () => {
    assert.ok(FileConfigSchema.safeParse({ version: 1, queue: { ghMinIntervalMs: 0 } }).success);
    assert.ok(FileConfigSchema.safeParse({ version: 1, queue: { ghMinIntervalMs: 10000 } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, queue: { ghMinIntervalMs: 10001 } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, queue: { ghMinIntervalMs: -1 } }).success);
  });

  test("gates.postFindingsComments built-in resolves false (opt-in second surface)", () => {
    // Built-in gates is empty; the consolidated findings comment duplicates the
    // round's verdict review, so it is off until a repo asks for it.
    assert.equal(resolveGatePostFindingsComments(BUILT_IN_DEFAULTS), false);
  });

  test("workflow defaults exist and use required async start with false boolean gates by default", () => {
    assert.deepEqual(BUILT_IN_DEFAULTS.workflow, {
      asyncStartMode: "required",
      requireRetrospective: false,
      requireDraftFirst: false,
      devModeDefault: false,
      stallDetection: { enabled: true, thresholdMinutes: 5, laneThresholdMinutes: 120 },
      labelAllowlist: DEFAULT_LABEL_ALLOWLIST,
    });
  });

  test("workflow.labelAllowlist (#3796): the default holds the 17 labels, a .devloops value replaces it, and assertLabelsAllowed refuses others", async () => {
    assert.deepEqual([...DEFAULT_LABEL_ALLOWLIST], [
      "prio:0", "prio:1", "prio:2", "prio:3", "gate:full", "bug", "enhancement", "documentation",
      "workflow", "v2-input", "deslag:superseded", "deslag:rescope", "refine:discuss",
      "rfc:draft", "rfc:proposed", "rfc:submitted", "rfc:approved",
    ]);
    const dir = await mkdtemp(path.join(os.tmpdir(), "label-allowlist-"));
    try {
      const loaded = await loadDevLoopConfig({ repoRoot: dir });
      assert.deepEqual([...resolveLabelAllowlist(loaded.config)], [...DEFAULT_LABEL_ALLOWLIST]);
      await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, workflow: { labelAllowlist: ["custom"] } }));
      const overridden = await loadDevLoopConfig({ repoRoot: dir });
      assert.deepEqual([...resolveLabelAllowlist(overridden.config)], ["custom"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    assert.doesNotThrow(() => assertLabelsAllowed(["bug"], ["bug"]));
    // gh CSV-splits label arguments: a comma or quote in an allowlisted name must not pass.
    assert.throws(() => assertLabelsAllowed(["bug,rogue"], ["bug,rogue"]), /comma or double quote/);
    assert.throws(() => assertLabelsAllowed(['bu"g'], ['bu"g']), /comma or double quote/);
    assert.throws(
      () => assertLabelsAllowed(["bug", "rogue"], ["bug"]),
      (error) => /rogue/.test(error.message) && /bug/.test(error.message) && /workflow\.labelAllowlist/.test(error.message) && /\.devloops/.test(error.recovery)
        && /use an allowed label, or operator: /.test(error.recovery),
    );
  });

  test("loadLabelAllowlist (#3796): an unrelated invalid .devloops key rethrows the ConfigLoadFailedError with a recovery that does not blame workflow.labelAllowlist", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "label-allowlist-bad-"));
    try {
      await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, strategy: "bogus-strategy", workflow: { labelAllowlist: ["bug"] } }));
      await assert.rejects(
        loadLabelAllowlist({ repoRoot: dir }),
        (error) => error.name === "ConfigLoadFailedError" && error.configError !== undefined
          && /\.devloops errors named in the message/.test(error.recovery) && !/workflow\.labelAllowlist/.test(error.recovery),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("assertLabelsAllowed matches label names case-insensitively (#3796)", () => {
    assert.doesNotThrow(() => assertLabelsAllowed(["Bug"], ["bug"]));
    assert.doesNotThrow(() => assertLabelsAllowed(["bug"], ["BUG"]));
  });

  test("assertLabelsAllowed with an empty allowlist says no labels are allowed (#3796)", () => {
    assert.throws(() => assertLabelsAllowed(["bug"], []), (error) => /no labels are allowed/.test(error.message) && !/allowed labels:/.test(error.message));
  });

  test("assertLabelsAllowed recovery says a configured allowlist replaces the default (#3796)", () => {
    assert.throws(() => assertLabelsAllowed(["x"], ["bug"]), (error) => /replaces the default/.test(error.recovery));
  });
});

// ============================================================================
// Loader — graceful degradation tests (L1–L17)
// ============================================================================

describe("loader — graceful degradation", () => {
  /** @type {import("../src/config/config.mjs").loadDevLoopConfig} */
  let loadDevLoopConfig;

  test("loader module imports without I/O", async () => {
    // Schema module must not throw on import
    const schema = await import("../src/config/config.mjs");
    assert.ok(schema.DevLoopConfigSchema);
  });

  test("L1: both config files missing", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L1-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.deepEqual(result.warnings, [], "a missing .pi/dev-loop/defaults layer adds no warning");
      const missingExtension = await loadDevLoopConfig({ repoRoot: tmpDir, extensionDefaultsBasePath: path.join(tmpDir, "no-such-extension-defaults") });
      assert.ok(missingExtension.warnings.some((w) => w.startsWith("extensionDefaults config not found")), "a missing extension-defaults layer still warns");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1b: gates.size shipped defaults are active with empty t1/t3 (AC7)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-size-budget-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.config.gates.size, {
        testDiscount: 0.25,
        deletionDiscount: 0.25,
        absoluteHardLoc: 2000,
        tiers: { default: { softLoc: 400, waiverLoc: 1500 } },
        planningBand: { minLoc: 150 },
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1-validation: invalid .devloops returns non-empty errors without throwing", async () => {
    // FIX C: loadDevLoopConfig never throws on a validation failure. Callers that
    // previously wrapped it in try/catch expecting a throw must instead treat a
    // non-empty errors array as "config unavailable".
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-invalid-"));
    try {
      // gates.requireFanoutEvidence must be a boolean; a string value fails schema validation.
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\ngates:\n  requireFanoutEvidence: \"yes\"\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      let result;
      await assert.doesNotReject(async () => {
        result = await loadDevLoopConfig({ repoRoot: tmpDir });
      });
      assert.ok(Array.isArray(result.errors) && result.errors.length > 0, "validation failure should populate errors");
      // config object is still returned (merged), so callers can inspect errors and decide.
      assert.ok(result.config);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  // #1578: a config layer carrying raw gates.<gate>.mandatoryAngles/
  // excludeAngles keys is rejected by the strict GateConfig schema. The
  // whole layer is dropped (packaged defaults remain), but the drop MUST NOT
  // be silent — a visible warning naming the offending keys is pushed to the
  // `warnings` channel (consistent with existing config warnings), not just
  // the `errors` channel that many consumers ignore.
  test("#1578: a raw-key gate layer is dropped with a visible warning naming the offending keys", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-raw-gate-keys-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        [
          "version: 1",
          "gates:",
          "  preApproval:",
          "    angles: [dry]",
          "    mandatoryAngles: [pr-checklist]",
          "    excludeAngles: [yagni]",
          "",
        ].join("\n"),
        "utf8",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      // The layer was rejected — errors is non-empty.
      assert.ok(Array.isArray(result.errors) && result.errors.length > 0, "raw-key layer should populate errors");
      // A visible warning names the offending keys — not a silent drop.
      // Assert the full prefixed key paths appear (e.g.
      // gates.preApproval.mandatoryAngles) — the migration hint uses the
      // placeholder form gates.<gate>.mandatoryAngles, so matching the real
      // gate name proves the key-extraction worked, not the boilerplate. (#1578)
      assert.ok(
        result.warnings.some((w) =>
          /Offending key\(s\):/.test(w) &&
          /gates\.preApproval\.mandatoryAngles/.test(w) &&
          /gates\.preApproval\.excludeAngles/.test(w),
        ),
        "warnings should name the offending raw keys with their full path in the Offending key(s) segment",
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1b: a plain consumer (no .devloops) defaults the retrospective gate OFF (#841)", async () => {
    // The retrospective is a dev-loop-development artifact; shipped defaults must be permissive so
    // an ordinary consumer's product PRs do not carry the meta-process gate. extension-defaults
    // must not force it on (this asserts the resolved/merged value, not just the code default).
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-retro-off-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.workflow.requireRetrospective, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1b2: a plain consumer (no .devloops) ships grouped fan-out dispatch with a default grouping table (AC6)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-fanout-default-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.gates.fanout.mode, "grouped");
      assert.ok(Array.isArray(result.config.gates.fanout.groups) && result.config.gates.fanout.groups.length > 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1c: a consumer can opt INTO the retrospective gate via .devloops (#841)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-retro-on-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nworkflow:\n  requireRetrospective: true\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.workflow.requireRetrospective, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1d: a plain consumer (no .devloops) defaults devModeDefault OFF (#846)", async () => {
    // Dev mode is the dev-loop self-improvement mode (it edits the loop's own skill/agent prompts
    // after a phase); shipped defaults must not force it on consumers' ordinary product phases.
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-devmode-off-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.workflow.devModeDefault, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L1e: a consumer can opt INTO dev mode via .devloops (#846)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-devmode-on-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nworkflow:\n  devModeDefault: true\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.workflow.devModeDefault, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L2: only defaults.json present, valid", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L2-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
      assert.equal(result.warnings.length, 0);
      assert.equal(result.errors.length, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L3: both layers present, valid", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L3-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first", refinement: { fanOut: 5 } }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, strategy: "tracker-first" }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      // .devloops beats .pi/dev-loop/defaults.json for strategy, but refinement falls through
      assert.equal(result.config.strategy, "tracker-first");
      assert.equal(result.config.refinement.fanOut, 5);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L4: defaults.json exists but is not valid JSON", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L4-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"), "not json {{{");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.ok(result.errors.length > 0, "should have errors for invalid JSON");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L5: defaults.json is valid JSON but fails schema", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L5-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, unknownKey: true }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.ok(result.errors.length > 0, "should error for schema violation");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L6: .devloops exists but is not valid JSON", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L6-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      await writeFile(path.join(tmpDir, ".devloops"), "broken json [[[");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
      assert.ok(result.errors.length > 0, "should error for broken .devloops");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1: defaults.yaml loads with YAML comments and parses correctly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L7-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), [
        "version: 1",
        "# This is a comment",
        "strategy: local-first",
        "gates:",
        "  draft:",
        "    angles:",
        "      - name: scope",
        "        persona: review",
        "        prompt: Check scope",
        "    required: true",
      ].join("\n"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
      // Angle arrays merge BY NAME across layers (D3): this repo-defaults.yaml
      // layer overrides just the "scope" entry's prompt without restating the
      // packaged extension-defaults angle list.
      const scopeEntry = result.config.gates.draft.angles.find((a) => a.name === "scope");
      assert.equal(scopeEntry.prompt, "Check scope");
      assert.equal(result.config.refinement.maxCopilotRounds, 5);
      assert.equal(result.warnings.length, 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1b: loader fills default maxCopilotRounds when refinement omits it", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-max-rounds-default-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), [
        "version: 1",
        "refinement:",
        "  fanOut: 2",
        "  mode: parallel",
      ].join("\n"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.errors.length, 0);
      assert.equal(result.config.refinement.maxCopilotRounds, 5);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1c: workflow family merges correctly from defaults.yaml and .devloops", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-workflow-yaml-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), [
        "version: 1",
        "workflow:",
        "  asyncStartMode: required",
        "  requireRetrospective: true",
        "  requireDraftFirst: false",
        "  devModeDefault: false",
      ].join("\n"));
      await writeFile(path.join(tmpDir, ".devloops"), [
        "version: 1",
        "workflow:",
        "  requireDraftFirst: true",
      ].join("\n"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.config.workflow, {
        asyncStartMode: "required",
        requireRetrospective: true,
        requireDraftFirst: true,
        devModeDefault: false,
        stallDetection: { enabled: true, thresholdMinutes: 5, laneThresholdMinutes: 120 },
        labelAllowlist: [...DEFAULT_LABEL_ALLOWLIST],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1d: legacy .pi/dev-loop/settings.yaml is ignored (removed #1701) — no values load, no deprecation warning", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-legacy-ignored-yaml-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "settings.yaml"), [
        "version: 1",
        // A value NO shipped/extension layer would set — if the legacy path
        // were ever read again, this would surface in resolved config.
        "refinement:",
        "  fanOut: 9",
      ].join("\n"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      // No values are applied from the removed legacy path: fanOut stays the
      // shipped extension default (3), never the settings.yaml value (9).
      assert.equal(result.config.refinement.fanOut, 3);
      assert.equal(
        result.warnings.some((w) => /deprecated/i.test(w)),
        false,
        "no legacy deprecation warning should fire",
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1e: .devloops takes precedence over .pi/dev-loop/defaults.yaml", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-devloops-preferred-yaml-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), [
        "version: 1",
        "strategy: local-first",
      ].join("\n"));
      await writeFile(path.join(tmpDir, ".devloops"), [
        "version: 1",
        "strategy: tracker-first",
      ].join("\n"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.equal(result.config.strategy, "tracker-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1g: .devloops can override only gates.draft.requireCi without losing default draft angles", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-gate-require-ci-yaml-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), [
        "version: 1",
        "gates:",
        "  draft:",
        "    angles:",
        "      - scope",
        "      - coverage",
        "    required: true",
        "    requireCi: true",
      ].join("\n"));
      await writeFile(path.join(tmpDir, ".devloops"), [
        "version: 1",
        "gates:",
        "  draft:",
        "    requireCi: false",
      ].join("\n"));
      const { loadDevLoopConfig, resolveGateAngles } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      const angleNames = resolveGateAngles(result.config, "draft");
      assert.ok(angleNames.includes("scope"), "scope angle preserved");
      assert.ok(angleNames.includes("coverage"), "coverage angle preserved");
      assert.equal(result.config.gates?.draft?.requireCi, false);
      assert.equal(result.config.gates?.draft?.required, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y1f: .devloops.json takes precedence over .pi/dev-loop/defaults.json", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-devloops-preferred-json-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops.json"),
        JSON.stringify({ version: 1, strategy: "tracker-first" }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.equal(result.config.strategy, "tracker-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Y2: YAML (.yml) preferred over JSON when both exist", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L8-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }));
      await writeFile(path.join(piDir, "defaults.yml"),
        "version: 1\nstrategy: tracker-first");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.strategy, "tracker-first", ".yml should take priority over JSON");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L7: .devloops is valid JSON but fails schema", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L7-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, unknownKey: true }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
      assert.ok(result.errors.length > 0, "should error for bad .devloops schema");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L8: defaults.json is a directory (EISDIR)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L8-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      // create a directory where defaults.json should be
      await mkdir(path.join(piDir, "defaults.json"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.ok(result.errors.length > 0, "should error for EISDIR");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L8b: .devloops is a directory (EISDIR) names the .devloops layer and the defaults still load", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L8b-"));
    try {
      await mkdir(path.join(tmpDir, ".devloops"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.version, 1);
      assert.ok(result.errors.some((error) => JSON.stringify(error).includes(".devloops")), `errors: ${JSON.stringify(result.errors)}`);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L10: defaults.json is empty file", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L10-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"), "");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.ok(result.errors.length > 0, "empty JSON should error");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L12: defaults.json has only version: 1 — all else defaulted", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L12-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"), JSON.stringify({ version: 1 }));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L13: .devloops has only refinement.fanOut: 7", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L13-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, refinement: { fanOut: 7 } }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.refinement.fanOut, 7);
      assert.equal(result.config.strategy, "local-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L14: both layers invalid — still returns extension defaults", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L14-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"), "bad json");
      await writeFile(path.join(tmpDir, ".devloops"), "also bad");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.equal(result.config.strategy, "local-first");
      assert.ok(result.errors.length >= 2, "should have errors for both files");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L15: defaults.json has version: 1 but .devloops has version: 2", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L15-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "local-first" }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 2, strategy: "tracker-first" }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      // .devloops rejected (version mismatch), defaults.json applied
      assert.equal(result.config.strategy, "local-first");
      assert.ok(result.errors.length > 0, "should error for version mismatch");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L16: .pi/ exists but no dev-loop/ subdirectory", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L16-"));
    try {
      await mkdir(path.join(tmpDir, ".pi"));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
      assert.deepEqual(result.warnings, []);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("L17: defaults.json with only version: 1 — all families from extension defaults", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-L17-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.json"), JSON.stringify({ version: 1 }));
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(result.config);
      assert.equal(result.config.strategy, "local-first");
      assert.equal(result.config.refinement.fanOut, 3);
      assert.equal(result.config.refinement.mode, "parallel");
      assert.deepEqual(result.config.autonomy.stopAt, ["merge"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// loadDevLoopConfig — devloopsOverride (#1972): sources the devloops (primary
// override) layer from a raw string (e.g. a PR head commit's `.devloops` read
// via git) instead of reading `<repoRoot>/.devloops*` off disk.
// ============================================================================

describe("loadDevLoopConfig — devloopsOverride (#1972)", () => {
  test("#1972: raw sources the devloops layer instead of repoRoot's on-disk .devloops", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-override-layering-"));
    try {
      // On-disk .devloops differs from the raw override below — proves the
      // override, not disk, is what gets merged.
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nworkflow:\n  requireRetrospective: true\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({
        repoRoot: tmpDir,
        devloopsOverride: { raw: "version: 1\ngates:\n  requireFanoutEvidence: false\n" },
      });
      assert.deepEqual(result.errors, []);
      // The raw override's value (false) wins over the built-in default (true).
      assert.equal(result.config.gates.requireFanoutEvidence, false);
      // The on-disk .devloops's requireRetrospective: true was never read —
      // the merged config stays at the built-in default (false).
      assert.equal(result.config.workflow.requireRetrospective, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("#1972: raw: null skips the devloops layer entirely, even with a .devloops on disk", async () => {
    const tmpDirWithDisk = await mkdtemp(path.join(os.tmpdir(), "devloop-config-override-null-disk-"));
    const tmpDirNoDevloops = await mkdtemp(path.join(os.tmpdir(), "devloop-config-override-null-bare-"));
    try {
      // A .devloops exists on disk at repoRoot and would change the config if read.
      await writeFile(
        path.join(tmpDirWithDisk, ".devloops"),
        "version: 1\nworkflow:\n  requireRetrospective: true\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const overridden = await loadDevLoopConfig({
        repoRoot: tmpDirWithDisk,
        devloopsOverride: { raw: null },
      });
      // A genuinely bare repoRoot (no .devloops, no override option at all).
      const bare = await loadDevLoopConfig({ repoRoot: tmpDirNoDevloops });

      assert.deepEqual(overridden.errors, []);
      // Merged config stays at extensionDefaults+defaults — identical to the
      // no-.devloops-at-all case — despite the on-disk file existing.
      assert.deepEqual(overridden.config, bare.config);
      assert.equal(overridden.config.workflow.requireRetrospective, false);
    } finally {
      await rm(tmpDirWithDisk, { recursive: true, force: true });
      await rm(tmpDirNoDevloops, { recursive: true, force: true });
    }
  });

  test("#1972: malformed raw YAML records a structured devloops-layer error instead of throwing", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-override-malformed-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      let result;
      await assert.doesNotReject(async () => {
        result = await loadDevLoopConfig({
          repoRoot: tmpDir,
          devloopsOverride: { raw: "gates: [unterminated" },
        });
      });
      assert.ok(Array.isArray(result.errors) && result.errors.length > 0, "malformed raw override should populate errors");
      assert.ok(
        result.errors.some((e) => e.layer === "devloops"),
        "the recorded error should be attributed to the devloops layer",
      );
      // Never throws, and still returns a usable (extensionDefaults+defaults) config.
      assert.ok(result.config);
      assert.equal(result.config.version, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("loadDevLoopConfig — defaultsOverride", () => {
  // Disk defaults would set requireRetrospective; an applied override must hide it.
  async function loadWithDiskDefaults(defaultsOverride) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-defaults-override-"));
    try {
      await mkdir(path.join(tmpDir, ".pi", "dev-loop"), { recursive: true });
      await writeFile(path.join(tmpDir, ".pi", "dev-loop", "defaults.yaml"), "version: 1\nworkflow:\n  requireRetrospective: true\n");
      return await loadDevLoopConfig({ repoRoot: tmpDir, defaultsOverride });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  test("a string raw is applied as the defaults layer instead of the disk file", async () => {
    const { config, errors } = await loadWithDiskDefaults({ raw: "version: 1\ngates:\n  requireFanoutEvidence: false\n" });
    assert.deepEqual(errors, []);
    assert.equal(config.gates.requireFanoutEvidence, false);
    assert.equal(config.workflow.requireRetrospective, false);
  });

  test("raw: null adds no defaults layer", async () => {
    const { config, errors } = await loadWithDiskDefaults({ raw: null });
    assert.deepEqual(errors, []);
    assert.equal(config.workflow.requireRetrospective, false);
  });

  test("a parse failure is recorded as a defaults layer error", async () => {
    const { errors } = await loadWithDiskDefaults({ raw: "gates: [unterminated" });
    assert.deepEqual(errors.map((e) => e.layer), ["defaults"]);
  });
});

// ============================================================================
// Loader — precedence tests (M1–M6)
// ============================================================================

describe("loader — precedence", () => {
  test("M1: defaults.json overrides built-in strategy.default", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M1-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, strategy: "tracker-first" }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.strategy, "tracker-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M2: .devloops beats .pi/dev-loop/defaults.json", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M2-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, refinement: { fanOut: 5 } }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, refinement: { fanOut: 7 } }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.refinement.fanOut, 7);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M3: missing key in .devloops falls through to defaults", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M3-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, refinement: { fanOut: 5, mode: "sequential" } }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, refinement: { fanOut: 7 } }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.refinement.fanOut, 7);
      assert.equal(result.config.refinement.mode, "sequential");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M4: missing key in both falls through to built-in", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M4-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1 }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.config.autonomy.stopAt, ["merge"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M5: .devloops sets a key defaults.json doesn't mention", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M5-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1 }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, models: { conductor: "gpt-5" } }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.models.conductor, "gpt-5");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M6: shallow merge — models.roles in .devloops replaces entire models.roles", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M6-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({
          version: 1,
          models: { roles: { security: "gpt-5", style: "claude" } },
        }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({
          version: 1,
          models: { roles: { correctness: "gpt-4" } },
        }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      const roles = result.config.models.roles;
      // Shallow merge: .devloops replaces entire models.roles
      assert.ok(roles.correctness, "should have correctness from .devloops");
      assert.ok(!roles.security, "should NOT have security (replaced by shallow merge)");
      assert.ok(!roles.style, "should NOT have style (replaced by shallow merge)");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M7: overriding just an angle's persona preserves its prompt (D3 per-entry merge, not a whole-array restate)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M7-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({
          version: 1,
          gates: { draft: { angles: [{ name: "dry", persona: "review", prompt: "Built-in DRY prompt" }] } },
        }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({
          version: 1,
          gates: { draft: { angles: [{ name: "dry", persona: "custom-dry-reviewer" }] } },
        }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      const dryEntry = result.config.gates.draft.angles.find((a) => a.name === "dry");
      assert.equal(dryEntry.persona, "custom-dry-reviewer");
      // The overriding layer only restated `persona` — merge-by-name (D3)
      // shallow-merges the rest of the entry, so `prompt` from the base layer
      // survives rather than being dropped by a whole-array replace.
      assert.equal(dryEntry.prompt, "Built-in DRY prompt");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("M8: workflow family merges correctly from defaults.json and .devloops", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-M8-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({
          version: 1,
          workflow: {
            asyncStartMode: "allowed",
            requireRetrospective: false,
            requireDraftFirst: false,
            devModeDefault: true,
          },
        }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({
          version: 1,
          workflow: {
            asyncStartMode: "required",
            requireRetrospective: true,
          },
        }),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.config.workflow, {
        asyncStartMode: "required",
        requireRetrospective: true,
        requireDraftFirst: false,
        devModeDefault: true,
        stallDetection: { enabled: true, thresholdMinutes: 5, laneThresholdMinutes: 120 },
        labelAllowlist: [...DEFAULT_LABEL_ALLOWLIST],
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// tracker: config block + deprecated aliases (issue #1408, the
// tracker-agnostic seam)
// ============================================================================

describe("tracker config (#1408)", () => {
  test("BUILT_IN_DEFAULTS.tracker.provider is github", () => {
    assert.equal(BUILT_IN_DEFAULTS.tracker.provider, "github");
  });

  test("resolveTrackerProvider defaults to github when unset", () => {
    assert.equal(resolveTrackerProvider({}), "github");
    assert.equal(resolveTrackerProvider({ tracker: { provider: "jira" } }), "jira");
  });

  test("resolveTrackerBoard resolves tracker.board and ignores removed legacy keys", () => {
    assert.equal(resolveTrackerBoard({}), null);
    assert.deepEqual(resolveTrackerBoard({ tracker: { board: { number: 3 } } }), { number: 3 });
    assert.equal(resolveTrackerBoard({ queue: { board: { title: "Q" } } }), null, "queue.board is no longer an alias (removed #1701)");
  });

  test("tracker.provider accepts any non-empty string (schema does not preclude an external provider)", () => {
    const result = FileConfigSchema.safeParse({ version: 1, tracker: { provider: "jira" } });
    assert.ok(result.success);
  });

  test("tracker has no fieldMappings key — the github provider's logical-column mapping is queue.statusColumns", () => {
    const result = FileConfigSchema.safeParse({
      version: 1,
      tracker: { fieldMappings: { next_up: "Ready" } },
    });
    assert.ok(!result.success);
  });

  test("tracker.board validation error names tracker.board", () => {
    const result = FileConfigSchema.safeParse({ version: 1, tracker: { board: {} } });
    assert.ok(!result.success);
    assert.ok(result.error.issues.some((i) => i.message === "tracker.board must set number or title"));
  });

  test("queue.board is no longer a valid config key (#1701 removal)", () => {
    const result = FileConfigSchema.safeParse({ version: 1, queue: { board: { title: "Legacy Board" } } });
    assert.ok(!result.success, "queue.board must fail schema validation");
  });

  test("strategy: \"github-first\" is accepted as a deprecated alias for tracker-first, with a warning", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-tracker-alias-strategy-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), "version: 1\nstrategy: github-first\n");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.equal(result.config.strategy, "tracker-first");
      assert.ok(result.warnings.some((w) => /strategy: "github-first" is a deprecated alias/.test(w)));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("gates.primeSharedPrefix (removed #1462) is stripped with a warning, not a hard fail", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-prime-removed-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  primeSharedPrefix: false\n  maxFanoutReviewers: 4\n");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, [], "stale key must not drop the gates layer");
      assert.equal(result.config.gates.maxFanoutReviewers, 4, "rest of the gates layer still loads");
      assert.equal("primeSharedPrefix" in result.config.gates, false, "removed key does not survive into resolved config");
      const warning = result.warnings.find((w) => /gates\.primeSharedPrefix is removed/.test(w));
      assert.match(warning ?? "", /cache priming is an optional, non-semantic execution optimization, no longer configurable via this key/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("queue.maxAutoFiledIssues (removed #3479) is stripped with a warning, not a hard fail", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-autofiled-removed-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), "version: 1\nqueue:\n  maxAutoFiledIssues: 10\n  maxParallel: 2\n");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, [], "stale key must not drop the queue layer");
      assert.equal(result.config.queue.maxParallel, 2);
      assert.equal("maxAutoFiledIssues" in result.config.queue, false);
      assert.ok(result.warnings.some((w) => /queue\.maxAutoFiledIssues is removed/.test(w)));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("a .devloops setting only queue.board yields no board and no alias warning", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-tracker-board-only-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nqueue:\n  board:\n    title: Legacy Board\n",
      );
      const { loadDevLoopConfig, resolveTrackerBoard } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.ok(
        result.errors.length > 0,
        "queue.board must fail schema validation",
      );
      assert.ok(
        result.config.tracker?.board == null,
        "queue.board must not resolve onto tracker.board",
      );
      assert.equal(
        result.warnings.some((w) => /deprecated alias for tracker\.board/.test(w)),
        false,
        "no alias warning should fire",
      );
      assert.deepEqual(resolveTrackerBoard(result.config), null);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("tracker.board set directly is not flagged as using the deprecated alias", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-tracker-board-canonical-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\ntracker:\n  board:\n    title: New Board\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(result.config.tracker.board, { title: "New Board" });
      assert.equal(result.warnings.some((w) => /deprecated alias/.test(w)), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// queue.statusColumns / queue.stateColumnMap — strict schema now accepts what
// the runtime reader (loadStateColumnMap) already consumes. Closes the drift
// where a documented consumer `.devloops` failed strict validation and degraded
// gate verdict posting to the fallback poster.
// ============================================================================

describe("queue.statusColumns / queue.stateColumnMap schema", () => {
  test("a consumer .devloops with queue.statusColumns + stateColumnMap validates and round-trips into loadStateColumnMap", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-status-columns-"));
    try {
      // The repro shape from the issue, plus a per-state override.
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nqueue:\n  statusColumns:\n    next_up: Ready\n  stateColumnMap:\n    pr_draft: in_progress\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const { loadStateColumnMap } = await import("../src/loop/queue-board-sync.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      // AC1/AC2: no "Unrecognized key" validation error; config loads.
      assert.deepEqual(result.errors, [], "queue.statusColumns/stateColumnMap must validate without error");
      assert.equal(result.config.queue.statusColumns.next_up, "Ready");
      assert.equal(result.config.queue.stateColumnMap.pr_draft, "in_progress");
      // AC3: same raw config round-trips through the runtime reader.
      const mapping = loadStateColumnMap(tmpDir);
      assert.equal(mapping.columnNames.next_up, "Ready", "renamed display name observed");
      assert.equal(mapping.stateColumnMap.pr_draft, "in_progress", "per-state override observed");
      assert.equal(mapping.error, null);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("queue.statusColumns.on_hold validates, reaches loadStateColumnMap and is no stateColumnMap target", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-on-hold-"));
    try {
      const { loadStateColumnMap } = await import("../src/loop/queue-board-sync.mjs");
      assert.equal(loadStateColumnMap(tmpDir).columnNames.on_hold, undefined, "no default");
      await writeFile(path.join(tmpDir, ".devloops"), "version: 1\nqueue:\n  statusColumns:\n    on_hold: Waiting\n");
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      assert.deepEqual((await loadDevLoopConfig({ repoRoot: tmpDir })).errors, []);
      assert.equal(loadStateColumnMap(tmpDir).columnNames.on_hold, "Waiting");
      assert.ok(!FileConfigSchema.safeParse({ version: 1, queue: { stateColumnMap: { pr_draft: "on_hold" } } }).success);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("the schema's logical-column allow-list stays in lockstep with LOGICAL_COLUMN", async () => {
    // Pins the inline QueueLogicalColumn enum to queue-board-sync's LOGICAL_COLUMN:
    // if a 5th logical column is added there without updating the schema, the
    // loop below fails on the new value (schema rejects it), catching the drift.
    const { LOGICAL_COLUMN } = await import("../src/loop/queue-board-sync.mjs");
    const columns = Object.values(LOGICAL_COLUMN);
    assert.equal(columns.length, 4, "LOGICAL_COLUMN has four columns; expand the schema enum if this changes");
    for (const col of columns) {
      assert.ok(
        FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: { [col]: "X" } } }).success,
        `statusColumns must accept the known logical column "${col}"`,
      );
      assert.ok(
        FileConfigSchema.safeParse({ version: 1, queue: { stateColumnMap: { some_state: col } } }).success,
        `stateColumnMap must accept the known logical column "${col}" as a value`,
      );
    }
  });

  test("AC4: invalid queue.statusColumns/stateColumnMap shapes and unknown queue keys fail closed", () => {
    // Unknown logical-column key in statusColumns (strictObject rejects).
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: { bogus: "X" } } }).success,
      "unknown logical-column key must be rejected",
    );
    // Non-string display-name value.
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: { next_up: 5 } } }).success,
      "non-string display name must be rejected",
    );
    // Empty display-name value.
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: { next_up: "  " } } }).success,
      "empty/whitespace display name must be rejected",
    );
    // Non-object statusColumns.
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: "Ready" } }).success,
      "non-object statusColumns must be rejected",
    );
    // stateColumnMap value that is not a known logical column.
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { stateColumnMap: { pr_draft: "sideways" } } }).success,
      "non-known logical-column value must be rejected",
    );
    // Every other unknown queue key still fails (QueueConfig stays strict).
    assert.ok(
      !FileConfigSchema.safeParse({ version: 1, queue: { bogusKey: true } }).success,
      "unknown queue key must still fail closed",
    );
    // Valid shape still passes.
    assert.ok(
      FileConfigSchema.safeParse({ version: 1, queue: { statusColumns: { next_up: "Ready" }, stateColumnMap: { pr_draft: "in_progress" } } }).success,
      "the documented valid shape must pass",
    );
  });
});

// ============================================================================
// mergeConfigLayers — angle arrays merge BY NAME across layers (D3)
//
// gates.<gate>.angles is the one place `mergeConfigLayers` does NOT wholesale-
// replace an array across layers: entries merge by `name`, so a later layer
// can add a new angle or disable/override an existing one without restating
// the whole upstream list — the ergonomic mandatoryAngles/excludeAngles used
// to provide via separate flat keys.
// ============================================================================

describe("mergeConfigLayers — angle arrays merge by name (D3)", () => {
  // These tests override extensionDefaultsBasePath with a minimal stub layer
  // (no gates) so the shipped extension-defaults.yaml angle set never merges
  // in and interferes with the layering assertions below.
  async function stubExtensionDefaults(tmpDir) {
    const extDir = path.join(tmpDir, "stub-extension");
    await mkdir(extDir, { recursive: true });
    await writeFile(path.join(extDir, "extension-defaults.yaml"), "version: 1\n");
    return path.join(extDir, "extension-defaults");
  }

  test("a later layer ADDS a new angle without restating the base list", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-angle-add-"));
    try {
      const extensionDefaultsBasePath = await stubExtensionDefaults(tmpDir);
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, gates: { draft: { angles: ["scope", "coverage"] } } }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        // Adds "custom-lens" only — does not restate scope/coverage.
        JSON.stringify({ version: 1, gates: { draft: { angles: ["custom-lens"] } } }),
      );
      const { loadDevLoopConfig, resolveGateAngles } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir, extensionDefaultsBasePath });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(resolveGateAngles(result.config, "draft"), ["scope", "coverage", "custom-lens"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("a later layer DISABLES a base angle (enabled: false) without restating the base list", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-angle-disable-"));
    try {
      const extensionDefaultsBasePath = await stubExtensionDefaults(tmpDir);
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({ version: 1, gates: { draft: { angles: ["scope", "coverage", "correctness"] } } }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        // Drops "coverage" only — does not restate scope/correctness.
        JSON.stringify({ version: 1, gates: { draft: { angles: [{ name: "coverage", enabled: false }] } } }),
      );
      const { loadDevLoopConfig, resolveGateAngles } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir, extensionDefaultsBasePath });
      assert.deepEqual(result.errors, []);
      assert.deepEqual(resolveGateAngles(result.config, "draft"), ["scope", "correctness"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("a later layer overrides one angle's flags (mandatory) while a sibling angle's persona/prompt survive untouched", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-angle-override-"));
    try {
      const extensionDefaultsBasePath = await stubExtensionDefaults(tmpDir);
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.json"),
        JSON.stringify({
          version: 1,
          gates: {
            draft: {
              angles: [
                { name: "scope", persona: "review", prompt: "Check scope" },
                "coverage",
              ],
            },
          },
        }),
      );
      await writeFile(
        path.join(tmpDir, ".devloops"),
        JSON.stringify({ version: 1, gates: { draft: { angles: [{ name: "coverage", mandatory: true }] } } }),
      );
      const { loadDevLoopConfig, resolveGateConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir, extensionDefaultsBasePath });
      assert.deepEqual(result.errors, []);
      const gateConfig = resolveGateConfig(result.config, "draft");
      assert.deepEqual(gateConfig.mandatoryAngles, ["coverage"]);
      const scopeEntry = result.config.gates.draft.angles.find((a) => a.name === "scope");
      assert.equal(scopeEntry.persona, "review");
      assert.equal(scopeEntry.prompt, "Check scope");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// Extension defaults precedence tests (E1–E4)
// ============================================================================

describe("extension defaults", () => {
  test("E1: extension defaults are loaded from the installed package", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-E1-"));
    try {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      // Extension defaults intend local-first; built-in defaults are tracker-first.
      assert.equal(result.config.strategy, "local-first");
      assert.equal(result.config.workflow.requireDraftFirst, true);
      assert.equal(result.config.localImplementation.lightMode.enabled, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("E1b: shipped extension defaults yield the local-first low-noise posture (#953 AC1)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-E1b-"));
    try {
      const { loadDevLoopConfig, resolveGatePostFindingsComments } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      // Local-first never auto-merges; a human always merges.
      assert.equal(result.config.autonomy.humanMergeOnly, true);
      // Gate findings already live on the PR as the round's verdict review, so
      // the consolidated second comment stays off.
      assert.equal(result.config.gates.postFindingsComments, false);
      assert.equal(resolveGatePostFindingsComments(result.config), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("E2: repo .pi/dev-loop/defaults.* overrides extension defaults", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-E2-"));
    try {
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(
        path.join(piDir, "defaults.yaml"),
        "version: 1\nstrategy: tracker-first\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.strategy, "tracker-first");
      // Workflow still comes from extension defaults because repo defaults did not set it.
      assert.equal(result.config.workflow.requireDraftFirst, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("E3: .devloops overrides extension defaults", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-E3-"));
    try {
      await writeFile(
        path.join(tmpDir, ".devloops"),
        "version: 1\nstrategy: tracker-first\n",
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      assert.equal(result.config.strategy, "tracker-first");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("E4: extension defaults merge from a mock extension directory", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-E4-"));
    try {
      const extDir = path.join(tmpDir, "mock-extension");
      await mkdir(extDir, { recursive: true });
      await writeFile(
        path.join(extDir, "extension-defaults.yaml"),
        [
          "version: 1",
          "strategy: local-first",
          "refinement:",
          "  fanOut: 7",
          "  mode: sequential",
        ].join("\n"),
      );
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({
        repoRoot: tmpDir,
        extensionDefaultsBasePath: path.join(extDir, "extension-defaults"),
      });
      assert.equal(result.config.strategy, "local-first");
      assert.equal(result.config.refinement.fanOut, 7);
      assert.equal(result.config.refinement.mode, "sequential");
      // Missing keys still fall through to built-in defaults.
      assert.equal(result.config.refinement.maxCopilotRounds, 5);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// Role resolution tests (R1–R9)
// ============================================================================

describe("role resolution", () => {
  test("R1: all angles fall back when registry is empty", () => {
    const result = resolveReviewerRole({}, "security");
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.fallback, true);
  });

  test("R2: unknown angle falls back", () => {
    const result = resolveReviewerRole({}, "custom-lens");
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.fallback, true);
  });

  test("R3: angle with model override applies override even when falling back", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "style", model: "gpt-5" }] } } },
      "style",
    );
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.model, "gpt-5");
    assert.equal(result.fallback, true);
  });

  test("R4: unknown angle with model override", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "unknown", model: "claude-opus" }] } } },
      "unknown",
    );
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.model, "claude-opus");
    assert.equal(result.fallback, true);
  });

  test("R5: empty config — all angles resolve to built-in defaults (fallback)", () => {
    const result = resolveReviewerRole({}, "security");
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.model, null);
    assert.equal(result.fallback, true);
  });

  test("R6: absent gate config", () => {
    const result = resolveReviewerRole({ gates: {} }, "security");
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.model, null);
  });

  test("R7: null or undefined angle returns fallback", () => {
    const r1 = resolveReviewerRole({}, null);
    assert.equal(r1.persona, "default-reviewer");
    assert.equal(r1.fallback, true);

    const r2 = resolveReviewerRole({}, undefined);
    assert.equal(r2.persona, "default-reviewer");
    assert.equal(r2.fallback, true);
  });

  test("R9: model override with empty string ignored", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "security", model: "" }] } } },
      "security",
    );
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.model, null);
  });

  // --- Known angles (populated registry) ---

  test("R10: known draft-gate angle resolves to review persona", () => {
    const result = resolveReviewerRole({}, "scope");
    assert.equal(result.persona, "review");
    assert.equal(result.model, null);
    assert.equal(result.fallback, false);
  });

  test("R11: known pre-approval angle resolves to review persona", () => {
    const result = resolveReviewerRole({}, "dry");
    assert.equal(result.persona, "review");
    assert.equal(result.model, null);
    assert.equal(result.fallback, false);
  });

  test("R11b: known opt-in docs angle resolves to docs persona", () => {
    const result = resolveReviewerRole({}, "docs");
    assert.equal(result.persona, "docs");
    assert.equal(result.model, null);
    assert.equal(result.fallback, false);
  });

  test("R11c: known opt-in deep angle resolves to review persona", () => {
    const result = resolveReviewerRole({}, "deep");
    assert.equal(result.persona, "review");
    assert.equal(result.model, null);
    assert.equal(result.fallback, false);
  });

  // #1442: the required deslop gate angle resolves to the review persona.
  test("R11d: deslop angle resolves to review persona (ADR 0041 prose half)", () => {
    const result = resolveReviewerRole({}, "deslop");
    assert.equal(result.persona, "review");
    assert.equal(result.model, null);
    assert.equal(result.fallback, false);
  });

  test("R12: all 21 known angles resolve without fallback (deslop added in #1442)", () => {
    const expectedPersonas = {
      scope: "review",
      coverage: "review",
      correctness: "review",
      docs: "docs",
      deep: "review",
      dry: "review",
      kiss: "review",
      srp: "review",
      ocp: "review",
      lsp: "review",
      isp: "review",
      dip: "review",
      soc: "review",
      yagni: "review",
      "contract-surface": "review",
      "input-validation": "review",
      "packaging-runtime": "review",
      "state-concurrency": "review",
      "renderer-security": "review",
      determinism: "review",
      deslop: "review", // #1442 (ADR 0041 prose half)
    };

    for (const [angle, expectedPersona] of Object.entries(expectedPersonas)) {
      const result = resolveReviewerRole({}, angle);
      assert.equal(result.persona, expectedPersona, `angle ${angle}`);
      assert.equal(result.fallback, false, `angle ${angle}`);
    }
  });

  // #1442 review finding (coverage, AC2): AC2 — "a prose diff with a planted
  // binary-contrast construction is BLOCKED; a clean prose diff passes" — is
  // enforced entirely by the fail-closed deslop persona prompt. No test bound
  // the shipped prompt to that directive, so a regression that softens or drops
  // fail-closed would pass the whole suite. This binds it so it cannot silently
  // regress (the fail-closed blocking behavior itself runs as an LLM over this
  // exact prompt).
  test("R11e: shipped deslop prompt retains the fail-closed directive (AC2 binding)", async () => {
    const { readFile } = await import("node:fs/promises");
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const sourceDefaults = await readFile(
      path.join(repoRoot, "packages", "core", "src", "config", "extension-defaults.yaml"),
      "utf8",
    );
    const deslopBlock = sourceDefaults.match(
      /- name: deslop[\s\S]*?prompt: >-[\s\S]*?fail closed when any survives/,
    );
    assert.ok(deslopBlock, "deslop persona prompt must exist in shipped extension-defaults.yaml");
    const prompt = deslopBlock[0];
    // Every surviving binary-contrast construction must block (`fail closed when
    // any survives`), a missed instance is the failure mode (`Be exhaustive`),
    // and skills/docs on the diff still respected.
    assert.match(prompt, /fail closed when any survives/);
    assert.match(prompt, /Be exhaustive/);
    assert.match(prompt, /skills\/docs/);
  });

  test("R13: known angle with model override applies override", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", model: "gpt-5" }] } } },
      "dry",
    );
    assert.equal(result.persona, "review");
    assert.equal(result.model, "gpt-5");
    assert.equal(result.fallback, false);
  });

  // --- Config-driven persona overrides (now per-gate angle entries, D4) ---

  test("R14: config angle entry overrides built-in persona for same angle", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", persona: "custom-dry-reviewer" }] } } },
      "dry",
    );
    assert.equal(result.persona, "custom-dry-reviewer");
    assert.equal(result.fallback, false);
  });

  test("R15: config angle entry adds new angle not in built-in registry", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "security", persona: "security-reviewer", model: "claude-opus" }] } } },
      "security",
    );
    assert.equal(result.persona, "security-reviewer");
    assert.equal(result.model, "claude-opus");
    assert.equal(result.fallback, false);
  });

  test("R16: angle entry model wins over persona", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", persona: "review", model: "gpt-5" }] } } },
      "dry",
    );
    assert.equal(result.persona, "review");
    assert.equal(result.model, "gpt-5");
  });

  test("R17: unknown angle without a config entry still falls back to BUILTIN_PERSONAS", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [] } } },
      "scope",
    );
    assert.equal(result.persona, "review");
    assert.equal(result.fallback, false);
  });

  test("R18: consumer overrides built-in persona and sets a model", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "correctness", persona: "my-correctness-agent", model: "claude-sonnet" }] } } },
      "correctness",
    );
    assert.equal(result.persona, "my-correctness-agent");
    assert.equal(result.model, "claude-sonnet");
    assert.equal(result.fallback, false);
  });

  test("R19: built-in fallback returns null prompt when no config entry is present", () => {
    const result = resolveReviewerRole({}, "dry");
    assert.equal(result.persona, "review");
    assert.equal(result.prompt, null, "prompt should be null when the angle has no config entry");
    assert.equal(result.fallback, false);
  });

  test("R20: config angle entry provides a prompt; fallback does not duplicate it", () => {
    // Without config: persona resolves, prompt is null (lives in config only)
    const noConfig = resolveReviewerRole({}, "dry");
    assert.equal(noConfig.prompt, null);
    // With config: persona resolves with prompt from the angle entry
    const withConfig = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", persona: "review", prompt: "Check duplication" }] } } },
      "dry",
    );
    assert.equal(withConfig.prompt, "Check duplication");
    assert.equal(withConfig.fallback, false);
  });

  test("R21: config angle entry prompt overrides built-in prompt", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", persona: "review", prompt: "Custom DRY prompt for this project" }] } } },
      "dry",
    );
    assert.equal(result.prompt, "Custom DRY prompt for this project");
    assert.equal(result.fallback, false);
  });

  test("R22: fallback angles return null prompt", () => {
    const result = resolveReviewerRole({}, "unknown-angle");
    assert.equal(result.persona, "default-reviewer");
    assert.equal(result.prompt, null);
    assert.equal(result.fallback, true);
  });

  test("R23: config angle entry without a prompt resolves with null prompt", () => {
    const result = resolveReviewerRole(
      { gates: { draft: { angles: [{ name: "dry", persona: "custom-dry-reviewer" }] } } },
      "dry",
    );
    assert.equal(result.persona, "custom-dry-reviewer");
    assert.equal(result.prompt, null);
    assert.equal(result.fallback, false);
  });

  test("R24: an angle disabled on one gate does NOT shadow its real, enabled override on another gate (the shipped renderer-security case)", () => {
    // Mirrors this repo's own shipped .devloops: draft disables
    // renderer-security (a phantom enabled:false placeholder, no persona/
    // prompt) while preApproval configures it as a real, enabled angle with
    // its own persona/prompt. findAngleEntry searches draft first — if it
    // returned the disabled draft placeholder instead of skipping it, this
    // would resolve fallback:true / prompt:null instead of the real override.
    const config = {
      gates: {
        draft: { angles: ["scope", { name: "renderer-security", enabled: false }] },
        preApproval: { angles: ["dry", { name: "renderer-security", persona: "review", prompt: "Check renderer security." }] },
      },
    };
    const role = resolveReviewerRole(config, "renderer-security");
    assert.equal(role.persona, "review", "must resolve preApproval's real persona, not fall back");
    assert.equal(role.prompt, "Check renderer security.", "must resolve preApproval's real prompt");
    assert.equal(role.fallback, false, "must not report a fallback — a real override exists on preApproval");

    // The disabled placeholder must still do its OWN job: dropping
    // renderer-security from draft's own resolved angle list.
    const draftAngles = resolveGateAngles(config, "draft");
    assert.ok(!draftAngles.includes("renderer-security"), "renderer-security must stay excluded from draft's resolved angles");
  });

  describe("model and config resolution", () => {
    test("resolveConductorModel returns model when present in config", () => {
      const result = resolveConductorModel({ version: 1, models: { conductor: "gpt-5" } });
      assert.equal(result, "gpt-5");
    });

    test("resolveConductorModel returns null when models key is missing", () => {
      const result = resolveConductorModel({ version: 1 });
      assert.equal(result, null);
    });

    test("resolveConductorModel returns null when models.conductor is absent", () => {
      const result = resolveConductorModel({ version: 1, models: { roles: { security: "gpt-5" } } });
      assert.equal(result, null);
    });

    test("resolveConductorModel returns null for empty string", () => {
      const result = resolveConductorModel({ version: 1, models: { conductor: "" } });
      assert.equal(result, null);
    });

    test("resolveConductorModel returns null for whitespace-only string", () => {
      const result = resolveConductorModel({ version: 1, models: { conductor: "   " } });
      assert.equal(result, null);
    });

    test("resolveConductorModel returns trimmed value for whitespace-padded string", () => {
      const result = resolveConductorModel({ version: 1, models: { conductor: "  gpt-5  " } });
      assert.equal(result, "gpt-5");
    });


    test("resolveConductorModel returns null when models is empty object", () => {
      const result = resolveConductorModel({ version: 1, models: {} });
      assert.equal(result, null);
    });

    // Autonomy stop-at resolution
    test("resolveAutonomyStopAt returns configured gates when present", () => {
      const result = resolveAutonomyStopAt({ version: 1, autonomy: { stopAt: ["draft-pr", "merge"] } });
      assert.deepEqual(result, ["draft-pr", "merge"]);
    });

    test("resolveAutonomyStopAt defaults to ['merge'] when autonomy key is missing", () => {
      const result = resolveAutonomyStopAt({ version: 1 });
      assert.deepEqual(result, ["merge"]);
    });

    test("resolveAutonomyStopAt returns empty array when stopAt is explicitly empty", () => {
      const result = resolveAutonomyStopAt({ version: 1, autonomy: { stopAt: [] } });
      assert.deepEqual(result, []);
    });

    test("resolveAutonomyStopAt returns new array (not reference to config)", () => {
      const config = { version: 1, autonomy: { stopAt: ["merge"] } };
      const result = resolveAutonomyStopAt(config);
      result.push("draft-pr");
      assert.deepEqual(config.autonomy.stopAt, ["merge"]);
    });

    test("resolveAutonomyStopAt returns all four gates when configured", () => {
      const result = resolveAutonomyStopAt({
        version: 1,
        autonomy: { stopAt: ["refinement", "draft-pr", "pre-approval", "merge"] },
      });
      assert.deepEqual(result, ["refinement", "draft-pr", "pre-approval", "merge"]);
    });

    // humanMergeOnly — fixed, non-overridable human-merge rule (issue #910)
    test("resolveHumanMergeOnly defaults to false when absent", () => {
      assert.equal(resolveHumanMergeOnly({ version: 1 }), false);
      assert.equal(resolveHumanMergeOnly({ version: 1, autonomy: { stopAt: ["merge"] } }), false);
    });

    test("resolveHumanMergeOnly is true when set", () => {
      assert.equal(
        resolveHumanMergeOnly({ version: 1, autonomy: { stopAt: [], humanMergeOnly: true } }),
        true
      );
    });

    test("resolveAutonomyStopAt always includes 'merge' when humanMergeOnly true (even with stopAt: [])", () => {
      const result = resolveAutonomyStopAt({
        version: 1,
        autonomy: { stopAt: [], humanMergeOnly: true },
      });
      assert.ok(result.includes("merge"), "merge must be a forced human stop");
    });

    test("resolveAutonomyStopAt does not duplicate 'merge' when already present + humanMergeOnly", () => {
      const result = resolveAutonomyStopAt({
        version: 1,
        autonomy: { stopAt: ["merge"], humanMergeOnly: true },
      });
      assert.deepEqual(result, ["merge"]);
    });

    test("resolveEffectiveMergeAuthorized returns false when humanMergeOnly true even if mergeAuthorized true", () => {
      const config = { version: 1, autonomy: { stopAt: ["merge"], humanMergeOnly: true } };
      assert.equal(resolveEffectiveMergeAuthorized(true, config), false);
      assert.equal(resolveEffectiveMergeAuthorized(false, config), false);
    });

    test("resolveEffectiveMergeAuthorized honors mergeAuthorized when humanMergeOnly false/absent", () => {
      assert.equal(resolveEffectiveMergeAuthorized(true, { version: 1 }), true);
      assert.equal(resolveEffectiveMergeAuthorized(false, { version: 1 }), false);
      // fail closed on a non-boolean signal
      assert.equal(resolveEffectiveMergeAuthorized("yes", { version: 1 }), false);
    });

    test("resolveEffectiveMergeAuthorizedFromLoad fails closed when the config load has errors", () => {
      // The .devloops that would declare humanMergeOnly may be the very file that
      // failed to load — never grant merge authorization from an unverified config.
      assert.equal(
        resolveEffectiveMergeAuthorizedFromLoad(true, { config: { version: 1 }, errors: [new Error("invalid YAML")] }),
        false,
      );
    });

    test("resolveEffectiveMergeAuthorizedFromLoad honors the gate when load is clean", () => {
      // clean load, no humanMergeOnly → honors the flag
      assert.equal(resolveEffectiveMergeAuthorizedFromLoad(true, { config: { version: 1 }, errors: [] }), true);
      // clean load, humanMergeOnly → still false
      assert.equal(
        resolveEffectiveMergeAuthorizedFromLoad(true, { config: { version: 1, autonomy: { humanMergeOnly: true } }, errors: [] }),
        false,
      );
      // missing errors array treated as clean
      assert.equal(resolveEffectiveMergeAuthorizedFromLoad(true, { config: { version: 1 } }), true);
    });

    // Refinement resolution
    test("resolveRefinement returns defaults when config is absent", () => {
      const result = resolveRefinement({ version: 1 });
      assert.equal(result.fanOut, 3);
      assert.equal(result.mode, "parallel");
      assert.equal(result.roles, null);
      assert.equal(result.maxCopilotRounds, 5);
      assert.equal(result.stopOnLowSignal, false);
      assert.equal(result.lowSignalRoundThreshold, 3);
      assert.equal(result.lowSignalMaxComments, 2);
      assert.equal(result.preApprovalRequireCi, true);
    });

    test("resolveRefinement centralizes preApprovalRequireCi (#1337) from gates.preApproval.requireCi", () => {
      // Default true; explicit false is surfaced so every interpretLoopState caller
      // that builds refinement from resolveRefinement(config) honors the opt-out.
      assert.equal(resolveRefinement({ version: 1 }).preApprovalRequireCi, true);
      assert.equal(
        resolveRefinement({ version: 1, gates: { preApproval: { requireCi: false } } }).preApprovalRequireCi,
        false,
      );
      assert.equal(
        resolveRefinement({ version: 1, gates: { preApproval: { requireCi: true } } }).preApprovalRequireCi,
        true,
      );
    });

    test("resolveRefinement returns configured values", () => {
      const result = resolveRefinement({
        version: 1,
        refinement: { fanOut: 5, mode: "sequential", maxCopilotRounds: 7, lowSignal: { enabled: true, roundThreshold: 5, maxComments: 1 }, roles: ["security", "style"] }
      });
      assert.equal(result.fanOut, 5);
      assert.equal(result.mode, "sequential");
      assert.equal(result.maxCopilotRounds, 7);
      assert.equal(result.stopOnLowSignal, true);
      assert.equal(result.lowSignalRoundThreshold, 5);
      assert.equal(result.lowSignalMaxComments, 1);
      assert.deepEqual(result.roles, ["security", "style"]);
    });

    test("resolveRefinement returns empty roles array when explicitly empty", () => {
      const result = resolveRefinement({ version: 1, refinement: { fanOut: 2, mode: "parallel", roles: [] } });
      assert.deepEqual(result.roles, []);
    });

    test("resolveRefinementConfig resolves maxCopilotRounds with a default of 5", () => {
      assert.equal(resolveRefinementConfig({ version: 1 }, "maxCopilotRounds"), 5);
      assert.equal(resolveRefinementConfig({
        version: 1,
        refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 9 },
      }, "maxCopilotRounds"), 9);
    });

    test("resolveRefinementConfig resolves low-signal keys with defaults", () => {
      assert.equal(resolveRefinementConfig({ version: 1 }, "stopOnLowSignal"), false);
      assert.equal(resolveRefinementConfig({ version: 1 }, "lowSignalRoundThreshold"), 3);
      assert.equal(resolveRefinementConfig({ version: 1 }, "lowSignalMaxComments"), 2);
    });

    test("resolveRefinementConfig resolves low-signal keys from config", () => {
      const config = {
        version: 1,
        refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 5, lowSignal: { enabled: true, roundThreshold: 4, maxComments: 1 } },
      };
      assert.equal(resolveRefinementConfig(config, "stopOnLowSignal"), true);
      assert.equal(resolveRefinementConfig(config, "lowSignalRoundThreshold"), 4);
      assert.equal(resolveRefinementConfig(config, "lowSignalMaxComments"), 1);
    });

    // Gate angles resolution
    test("resolveGateAngles returns null when gates config is absent", () => {
      const result = resolveGateAngles({ version: 1 }, "draft");
      assert.deepEqual(result, null);
    });

    test("resolveGateAngles returns configured draft angles", () => {
      const result = resolveGateAngles({
        version: 1,
        gates: { draft: { angles: ["scope", "coverage"], required: true, requireCi: false } }
      }, "draft");
      assert.deepEqual(result, ["scope", "coverage"]);
    });

    test("resolveGateConfig returns default booleans when gates config is absent", () => {
      const result = resolveGateConfig({ version: 1 }, "draft");
      assert.deepEqual(result, {
        angles: null,
        excludeAngles: [],
        mandatoryAngles: [],
        required: true,
        requireCi: true,
        dynamicAngles: true,
        additiveAngles: false,
        blockCleanOnFindingSeverities: ["high"],
        mediumFixWindow: 3,
        maxReviewRounds: 2,
        inlineSeverityFloor: "medium",
        tiers: [],
        angleCategoryBindings: {},
      });
    });

    test("resolveGateConfig returns configured gate booleans and cloned angles", () => {
      const config = {
        version: 1,
        gates: { draft: { angles: ["scope", "coverage"], required: false, requireCi: false } },
      };
      const result = resolveGateConfig(config, "draft");
      result.angles.push("correctness");
      assert.deepEqual(result, {
        angles: ["scope", "coverage", "correctness"],
        excludeAngles: [],
        mandatoryAngles: [],
        required: false,
        requireCi: false,
        dynamicAngles: true,
        additiveAngles: false,
        blockCleanOnFindingSeverities: ["high"],
        mediumFixWindow: 3,
        maxReviewRounds: 2,
        inlineSeverityFloor: "medium",
        tiers: [],
        angleCategoryBindings: {},
      });
      assert.deepEqual(config.gates.draft.angles, ["scope", "coverage"]);
    });

    test("resolveGateAngles returns configured preApproval angles", () => {
      const result = resolveGateAngles({
        version: 1,
        gates: { preApproval: { angles: ["dry", "kiss"], required: false } }
      }, "preApproval");
      assert.deepEqual(result, ["dry", "kiss"]);
    });

    test("resolveGateAngles returns null for missing gate config", () => {
      const result = resolveGateAngles({
        version: 1,
        gates: { draft: { angles: ["scope"], required: true } }
      }, "preApproval");
      assert.deepEqual(result, null);
    });

    test("resolveGateAngles returns empty array when angles explicitly empty", () => {
      const result = resolveGateAngles({
        version: 1,
        gates: { draft: { angles: [], required: true } }
      }, "draft");
      assert.deepEqual(result, []);
    });

    test("resolveGateAngles returns new array (not reference to config)", () => {
      const config = { version: 1, gates: { draft: { angles: ["scope"] } } };
      const result = resolveGateAngles(config, "draft");
      result.push("coverage");
      assert.deepEqual(config.gates.draft.angles, ["scope"]);
    });

    test("resolveGateAngles filters excluded angles", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", "coverage", "correctness", { name: "dry", enabled: false }],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["scope", "coverage", "correctness"]);
    });

    test("resolveGateAngles filters multiple excluded angles", () => {
      const config = {
        version: 1,
        gates: {
          preApproval: {
            angles: ["dry", { name: "kiss", enabled: false }, "yagni", "deep", { name: "docs", enabled: false }],
          },
        },
      };
      const result = resolveGateAngles(config, "preApproval");
      assert.deepEqual(result, ["dry", "yagni", "deep"]);
    });

    test("resolveGateAngles with no disabled angles returns all angles", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", "coverage"],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["scope", "coverage"]);
    });

    test("resolveGateAngles with all angles disabled returns empty array", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [{ name: "scope", enabled: false }, { name: "coverage", enabled: false }],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, []);
    });

    test("resolveGateAngles handles non-string/malformed entries gracefully", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", 42, null, "coverage", { name: "scope", enabled: false }],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      // Non-strings/malformed entries are dropped; the later `{name: "scope",
      // enabled: false}` entry merges by name with the earlier bare "scope",
      // disabling it.
      assert.deepEqual(result, ["coverage"]);
    });

    test("resolveGateAngles handles all non-string angles", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [null, 123, undefined],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      // The array key is present (not absent), so an all-garbage array still
      // resolves to an explicit empty list, not the "unconfigured" null.
      assert.deepEqual(result, []);
    });

    test("resolveGateAngles trims whitespace from angle names", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [{ name: " scope ", enabled: false }, "  coverage  ", "correctness"],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["coverage", "correctness"]);
    });

    test("resolveGateConfig trims whitespace and filters empty strings from angles", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [" scope ", "  ", "coverage"],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.angles, ["scope", "coverage"]);
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high"]);
    });

    test("resolveGateConfig returns configured blockCleanOnFindingSeverities", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            blockCleanOnFindingSeverities: ["high", "medium"],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high", "medium"]);
    });

    test("resolveGateConfig returns default blockCleanOnFindingSeverities for missing field", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            required: true,
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high"]);
    });

    test("resolveGateConfig blockCleanOnFindingSeverities returns a copy, not reference", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            blockCleanOnFindingSeverities: ["high", "medium"],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      result.blockCleanOnFindingSeverities.push("defer");
      assert.deepEqual(config.gates.draft.blockCleanOnFindingSeverities, ["high", "medium"]);
    });

    test("resolveGateConfig returns blockCleanOnFindingSeverities for preApproval gate", () => {
      const config = {
        version: 1,
        gates: {
          preApproval: {
            angles: ["dry"],
            blockCleanOnFindingSeverities: ["high", "medium", "defer"],
          },
        },
      };
      const result = resolveGateConfig(config, "preApproval");
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high", "medium", "low"]);
    });

    test("resolveGateConfig normalizes and dedupes legacy blockCleanOnFindingSeverities spellings", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            blockCleanOnFindingSeverities: ["must-fix", "nice-to-have", "defer"],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high", "low"]);
    });

    // Backward compatibility (#1592): every pre-rename spelling still resolves
    // to its canonical replacement, so a live PR / unmigrated config carrying
    // the old vocabulary keeps behaving identically.
    test("resolveGateConfig normalizes a fully legacy-spelled blockCleanOnFindingSeverities list", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            blockCleanOnFindingSeverities: ["must-fix", "worth-fixing-now"],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.blockCleanOnFindingSeverities, ["high", "medium"]);
    });

    // Fail-closed posture: an out-of-vocabulary blocking severity can only
    // arrive through a config that failed schema validation (the schema enum
    // rejects it; loadDevLoopConfig returns the raw merged config alongside
    // its errors). Passing it through would make the gate silently block on
    // nothing, so the resolve boundary refuses instead.
    test("resolveGateConfig throws on an out-of-vocabulary blockCleanOnFindingSeverities value, naming the value and the gate key", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope"],
            blockCleanOnFindingSeverities: ["high", "critical"],
          },
        },
      };
      assert.throws(
        () => resolveGateConfig(config, "draft"),
        (err) =>
          err instanceof Error &&
          err.message.includes("Config validation failed") &&
          err.message.includes("gates.draft.blockCleanOnFindingSeverities") &&
          err.message.includes('"critical"'),
      );
    });

    test("resolveGateConfig throws on a non-string blockCleanOnFindingSeverities entry", () => {
      const config = {
        version: 1,
        gates: { preApproval: { blockCleanOnFindingSeverities: ["high", 3] } },
      };
      assert.throws(
        () => resolveGateConfig(config, "preApproval"),
        (err) => err instanceof Error && err.message.includes("gates.preApproval.blockCleanOnFindingSeverities"),
      );
    });

    test("resolveGateConfig names every out-of-vocabulary value when several are invalid", () => {
      const config = {
        version: 1,
        gates: { draft: { blockCleanOnFindingSeverities: ["critical", "blocker", "high"] } },
      };
      assert.throws(
        () => resolveGateConfig(config, "draft"),
        (err) => err.message.includes('"critical"') && err.message.includes('"blocker"') && !err.message.includes('"high"'),
      );
    });

    test("resolveGateConfig refuses an entry JSON.stringify cannot render instead of crashing the renderer", () => {
      const circular = {};
      circular.self = circular;
      const nullProtoCycle = Object.create(null);
      nullProtoCycle.self = nullProtoCycle;
      for (const entry of [10n, circular, nullProtoCycle]) {
        assert.throws(
          () => resolveGateConfig({ version: 1, gates: { draft: { blockCleanOnFindingSeverities: [entry] } } }, "draft"),
          /outside the schema's severity vocabulary/,
        );
      }
    });

    // JSON.stringify returns undefined (without throwing) for symbol values;
    // the formatter's String() fallback must render a real token so the
    // refusal message never carries an empty slot.
    test("resolveGateConfig renders a non-empty token for a symbol entry in the refusal message", () => {
      assert.throws(
        () => resolveGateConfig({ version: 1, gates: { draft: { blockCleanOnFindingSeverities: [Symbol("oops")] } } }, "draft"),
        (err) => err.message.includes("Symbol(oops)"),
      );
    });

    // The guard's accept set is exact-spelling parity with the schema enum:
    // a whitespace-varied entry fails schema validation, so it must refuse
    // here too rather than being trim-normalized into acceptance.
    test("resolveGateConfig refuses a whitespace-varied spelling the schema rejects", () => {
      assert.throws(
        () => resolveGateConfig({ version: 1, gates: { draft: { blockCleanOnFindingSeverities: ["high "] } } }, "draft"),
        /outside the schema's severity vocabulary/,
      );
    });

    // The schema requires min 1; an empty list reaches this resolver only
    // through a config that failed validation, and passing it through would
    // make the gate block on nothing (and severity consumers diverge on it).
    test("resolveGateConfig throws on an explicitly-empty blockCleanOnFindingSeverities array, naming the gate key", () => {
      const config = {
        version: 1,
        gates: { draft: { blockCleanOnFindingSeverities: [] } },
      };
      assert.throws(
        () => resolveGateConfig(config, "draft"),
        (err) => err instanceof Error && err.message.includes("gates.draft.blockCleanOnFindingSeverities") && /is empty/.test(err.message),
      );
    });

    // The schema requires an array; a scalar or mapping here is the same
    // failed-validation channel and previously fell back to the high default
    // silently, under-blocking relative to the author's intent.
    test("resolveGateConfig throws on a present-but-non-array blockCleanOnFindingSeverities value, naming the gate key", () => {
      for (const value of ["medium", { medium: true }, 3, null]) {
        assert.throws(
          () => resolveGateConfig({ version: 1, gates: { draft: { blockCleanOnFindingSeverities: value } } }, "draft"),
          (err) => err instanceof Error && err.message.includes("gates.draft.blockCleanOnFindingSeverities") && /must be an array/.test(err.message),
          String(value),
        );
      }
    });

    // Parity pin for the derived vocabulary: every spelling the schema enum
    // accepts must resolve to its canonical value without refusal, so the
    // guard can never drift ahead of the schema. Derives the expected
    // spelling set from BLOCKING_SEVERITY_SPELLINGS (config.mjs's single
    // source for the vocabulary) instead of a hand-typed literal copy, so
    // widening the vocabulary can't silently strand this pin behind the real
    // list, and asserts the actual canonical resolved value (not just a
    // length) so a resolver that returns the WRONG canonical spelling still
    // fails this test.
    test("resolveGateConfig accepts every schema-enum blockCleanOnFindingSeverities spelling and resolves it to its canonical value", () => {
      for (const spelling of BLOCKING_SEVERITY_SPELLINGS) {
        const result = resolveGateConfig({ version: 1, gates: { draft: { blockCleanOnFindingSeverities: [spelling] } } }, "draft");
        const canonical = Object.hasOwn(LEGACY_SEVERITY_ALIASES, spelling) ? LEGACY_SEVERITY_ALIASES[spelling] : spelling;
        assert.deepEqual(result.blockCleanOnFindingSeverities, [canonical], spelling);
        assert.ok(BLOCKING_SEVERITY_SPELLINGS.includes(canonical), `canonical value "${canonical}" for "${spelling}" must itself be schema-enum vocabulary`);
      }
    });

    // Case-sensitivity is deliberate (normalizeSeverity never lowercases):
    // a mixed-case spelling is out of vocabulary and must refuse, not coerce.
    test("resolveGateConfig throws on a mixed-case blockCleanOnFindingSeverities spelling", () => {
      const config = {
        version: 1,
        gates: { draft: { blockCleanOnFindingSeverities: ["HIGH"] } },
      };
      assert.throws(() => resolveGateConfig(config, "draft"), /outside the schema's severity vocabulary/);
    });

    // Fail-closed posture (issue #1761): resolveGateConfig validates every
    // GateConfig-typed gate's blockCleanOnFindingSeverities together, eagerly,
    // on every call — not only the requested gate's. Without this, a
    // single-gate consumer (e.g. a draft-only fan-in consolidation) could
    // resolve draft's (valid) config, consolidate a round, and flip
    // ready-for-review before a later dual-gate call site (e.g. verdict
    // posting) ever resolved preApproval and threw on ITS invalid list —
    // leaving a written ledger artifact and no verdict. Requesting "draft"
    // here must throw on preApproval's invalid list even though draft's own
    // list is valid and draft is the only gate being resolved.
    test("resolveGateConfig throws on an out-of-vocabulary blockCleanOnFindingSeverities value on a DIFFERENT gate than the one requested (eager cross-gate validation)", () => {
      const config = {
        version: 1,
        gates: {
          draft: { blockCleanOnFindingSeverities: ["high"] },
          preApproval: { blockCleanOnFindingSeverities: ["critical"] },
        },
      };
      assert.throws(
        () => resolveGateConfig(config, "draft"),
        (err) =>
          err instanceof Error &&
          err.message.includes("Config validation failed") &&
          err.message.includes("gates.preApproval.blockCleanOnFindingSeverities") &&
          err.message.includes('"critical"'),
      );
    });

    // Same eager cross-gate guarantee for the third GateConfig-typed gate,
    // spike. Without a spike pin, dropping "spike" from the eager loop (or
    // regressing spike to lazy validation) would escape the suite and silently
    // reintroduce the side-effect race for the spike gate.
    test("resolveGateConfig throws on an out-of-vocabulary blockCleanOnFindingSeverities value on the spike gate when a DIFFERENT gate is requested (eager cross-gate validation)", () => {
      const config = {
        version: 1,
        gates: {
          draft: { blockCleanOnFindingSeverities: ["high"] },
          spike: { blockCleanOnFindingSeverities: ["critical"] },
        },
      };
      assert.throws(
        () => resolveGateConfig(config, "draft"),
        (err) =>
          err instanceof Error &&
          err.message.includes("Config validation failed") &&
          err.message.includes("gates.spike.blockCleanOnFindingSeverities") &&
          err.message.includes('"critical"'),
      );
    });

    test("resolveGateConfig resolves maxReviewRounds: default 2, override, 0 kill switch", () => {
      assert.equal(resolveGateConfig({ version: 1 }, "draft").maxReviewRounds, 2);
      assert.equal(resolveGateConfig({ version: 1, gates: { draft: { maxReviewRounds: 6 } } }, "draft").maxReviewRounds, 6);
      assert.equal(resolveGateConfig({ version: 1, gates: { draft: { maxReviewRounds: 0 } } }, "draft").maxReviewRounds, 0);
      assert.equal(resolveGateConfig({ version: 1, gates: { draft: { maxReviewRounds: 0 } } }, "preApproval").maxReviewRounds, 2);
    });

    test("resolveGateConfig resolves gates.preApproval.maxReviewRounds: default 2, override, 0 kill switch", () => {
      assert.equal(resolveGateConfig({ version: 1 }, "preApproval").maxReviewRounds, 2);
      assert.equal(resolveGateConfig({ version: 1, gates: { preApproval: { maxReviewRounds: 3 } } }, "preApproval").maxReviewRounds, 3);
      assert.equal(resolveGateConfig({ version: 1, gates: { preApproval: { maxReviewRounds: 0 } } }, "preApproval").maxReviewRounds, 0);
    });

    test("gates.capFixMaxLines still loads and has no effect (the cap fix budget is deleted)", async () => {
      const config = await import("../src/config/config.mjs");
      assert.equal(config.resolveCapFixMaxLines, undefined);
      const { loadDevLoopConfig } = config;
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-capfix-"));
      try {
        await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  capFixMaxLines: 30\n  preApproval:\n    maxReviewRounds: 3\n");
        const { errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
        assert.deepEqual(errors, []);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    for (const bad of [-1, 1.5, "4"]) {
      test(`resolveGateConfig throws on invalid maxReviewRounds ${JSON.stringify(bad)}`, () => {
        assert.throws(
          () => resolveGateConfig({ version: 1, gates: { draft: { maxReviewRounds: bad } } }, "draft"),
          /gates\.draft\.maxReviewRounds/,
        );
      });
    }

    for (const gate of ["spike"]) {
      test(`loadDevLoopConfig rejects maxReviewRounds on gates.${gate}`, async () => {
        const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-maxrounds-nondraft-"));
        try {
          await writeFile(path.join(tmpDir, ".devloops"), `version: 1\ngates:\n  ${gate}:\n    maxReviewRounds: 2\n`);
          const { loadDevLoopConfig } = await import("../src/config/config.mjs");
          const { errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
          assert.ok(errors.length > 0);
        } finally {
          await rm(tmpDir, { recursive: true, force: true });
        }
      });
    }

    test("loadDevLoopConfig rejects a negative maxReviewRounds", async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-maxrounds-"));
      try {
        await writeFile(path.join(tmpDir, ".devloops"), "version: 1\ngates:\n  draft:\n    maxReviewRounds: -1\n");
        const { loadDevLoopConfig } = await import("../src/config/config.mjs");
        const { errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
        assert.ok(errors.length > 0);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    test("resolveGateConfig honors the deprecated worthFixingNowFixWindow alias when mediumFixWindow is absent", () => {
      const config = {
        version: 1,
        gates: { draft: { worthFixingNowFixWindow: 5 } },
      };
      assert.equal(resolveGateConfig(config, "draft").mediumFixWindow, 5);
    });

    test("resolveGateConfig prefers mediumFixWindow over the deprecated worthFixingNowFixWindow alias when both are set", () => {
      const config = {
        version: 1,
        gates: { draft: { mediumFixWindow: 2, worthFixingNowFixWindow: 5 } },
      };
      assert.equal(resolveGateConfig(config, "draft").mediumFixWindow, 2);
    });

    // The canonical key must round-trip through the REAL loader (per-layer
    // FileConfigSchema parse + mergeGateObject), not just a hand-built plain
    // object — every prior test in this describe block only exercised the
    // alias, never this key, through loadDevLoopConfig.
    test("loadDevLoopConfig + resolveGateConfig honor a real .devloops file's canonical mediumFixWindow", async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-mediumfixwindow-"));
      try {
        await writeFile(
          path.join(tmpDir, ".devloops"),
          "version: 1\ngates:\n  draft:\n    mediumFixWindow: 7\n",
        );
        const { loadDevLoopConfig } = await import("../src/config/config.mjs");
        const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
        assert.deepEqual(errors, []);
        assert.equal(resolveGateConfig(config, "draft").mediumFixWindow, 7);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    // This is the test that actually catches a schema-level `.default()` on
    // `mediumFixWindow` poisoning the deprecated-alias fallback: a layer that
    // sets ONLY the alias. Each config layer is parsed independently through
    // the FULL schema before merging (applyLayer → FileConfigSchema.safeParse
    // per layer), so a `.default(3)` on `mediumFixWindow` would fill it on
    // THIS layer's own parse even though the raw YAML never mentions it —
    // permanently shadowing the real `worthFixingNowFixWindow: 5` override the
    // test above alone would never expose (it never omits the canonical key).
    test("loadDevLoopConfig + resolveGateConfig honor a real .devloops file setting ONLY the deprecated worthFixingNowFixWindow alias", async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-wfn-alias-only-"));
      try {
        await writeFile(
          path.join(tmpDir, ".devloops"),
          "version: 1\ngates:\n  draft:\n    worthFixingNowFixWindow: 5\n",
        );
        const { loadDevLoopConfig } = await import("../src/config/config.mjs");
        const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
        assert.deepEqual(errors, []);
        assert.equal(resolveGateConfig(config, "draft").mediumFixWindow, 5);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    // inlineSeverityFloor (#2263): mirrors the mediumFixWindow no-schema-default
    // pattern above — resolveGateConfig, not the schema, supplies the fallback.
    test("FileConfigSchema accepts every inlineSeverityFloor enum value", () => {
      for (const floor of ["medium", "low", "nit"]) {
        const result = FileConfigSchema.safeParse({ version: 1, gates: { draft: { inlineSeverityFloor: floor } } });
        assert.equal(result.success, true, `expected "${floor}" to be accepted`);
      }
    });

    // #2263 non-goal: the floor can never be raised above "medium", so "high"
    // is schema-invalid — a medium (or higher) finding can never fold.
    test("FileConfigSchema rejects an out-of-enum inlineSeverityFloor value (including \"high\")", () => {
      for (const floor of ["high", "bogus"]) {
        const result = FileConfigSchema.safeParse({ version: 1, gates: { draft: { inlineSeverityFloor: floor } } });
        assert.equal(result.success, false, `expected "${floor}" to be rejected`);
      }
    });

    test("resolveGateConfig resolves inlineSeverityFloor to the default \"medium\" when absent", () => {
      const config = { version: 1, gates: { draft: {} } };
      assert.equal(resolveGateConfig(config, "draft").inlineSeverityFloor, "medium");
    });

    test("resolveGateConfig resolves a configured inlineSeverityFloor", () => {
      const config = { version: 1, gates: { draft: { inlineSeverityFloor: "low" } } };
      assert.equal(resolveGateConfig(config, "draft").inlineSeverityFloor, "low");
    });

    test("resolveGateConfig resolves inlineSeverityFloor independently per gate", () => {
      const config = {
        version: 1,
        gates: { draft: { inlineSeverityFloor: "nit" }, preApproval: {} },
      };
      assert.equal(resolveGateConfig(config, "draft").inlineSeverityFloor, "nit");
      assert.equal(resolveGateConfig(config, "preApproval").inlineSeverityFloor, "medium");
    });

    // The canonical no-schema-default hazard test (mirrors the mediumFixWindow
    // alias-only test above): a real .devloops layer setting ONLY this key must
    // round-trip through the REAL loader, not just a hand-built plain object.
    test("loadDevLoopConfig + resolveGateConfig honor a real .devloops file's inlineSeverityFloor", async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-inline-floor-"));
      try {
        await writeFile(
          path.join(tmpDir, ".devloops"),
          "version: 1\ngates:\n  draft:\n    inlineSeverityFloor: low\n",
        );
        const { loadDevLoopConfig } = await import("../src/config/config.mjs");
        const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
        assert.deepEqual(errors, []);
        assert.equal(resolveGateConfig(config, "draft").inlineSeverityFloor, "low");
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    test("FileConfigSchema accepts every canonical and legacy DEFECT severity spelling, plus the deprecated worthFixingNowFixWindow alias", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            blockCleanOnFindingSeverities: ["high", "medium", "low", "must-fix", "worth-fixing-now", "nice-to-have", "defer"],
            worthFixingNowFixWindow: 5,
          },
        },
      };
      assert.equal(FileConfigSchema.safeParse(config).success, true);
    });

    // #1592 follow-up: question/nit never block by severity — a config
    // blocking on either would fight the disposition pass, which
    // simultaneously closes them (question: answered/never-deferred;
    // nit: closed on a judge reject, a judge defer or an evidence-only judge act) regardless of what blocks a clean verdict.
    test("GateConfig rejects question/nit in blockCleanOnFindingSeverities (non-defect categories never block by severity)", () => {
      for (const severity of ["question", "nit"]) {
        const result = FileConfigSchema.safeParse({
          version: 1,
          gates: { draft: { blockCleanOnFindingSeverities: [severity] } },
        });
        assert.equal(result.success, false, severity);
      }
    });

    test("GateConfig rejects invalid blockCleanOnFindingSeverities tokens", () => {
      const invalid = {
        version: 1,
        gates: {
          draft: {
            blockCleanOnFindingSeverities: ["invalid-severity"],
          },
        },
      };
      const result = FileConfigSchema.safeParse(invalid);
      assert.equal(result.success, false);
    });

    test("GateConfig rejects empty blockCleanOnFindingSeverities (min 1)", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            blockCleanOnFindingSeverities: [],
          },
        },
      };
      const result = FileConfigSchema.safeParse(config);
      assert.equal(result.success, false);
    });

    test("GateConfig accepts a mandatory angle entry (was mandatoryAngles)", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", { name: "pr-description", mandatory: true }, { name: "correctness", mandatory: true }],
          },
        },
      };
      const result = FileConfigSchema.safeParse(config);
      assert.equal(result.success, true);
    });

    test("GateConfig rejects an angle entry with an empty name", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [{ name: "", mandatory: true }],
          },
        },
      };
      const result = FileConfigSchema.safeParse(config);
      assert.equal(result.success, false);
    });

    test("GateConfig accepts angles as optional (absent)", () => {
      const config = {
        version: 1,
        gates: {
          draft: { required: true },
        },
      };
      const result = FileConfigSchema.safeParse(config);
      assert.equal(result.success, true);
    });

    // --- mandatoryAngles (now a per-entry `mandatory: true`, folded off gates.<gate>.angles) ---
    test("resolveGateConfig returns mandatoryAngles", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", "coverage", { name: "pr-description", mandatory: true }, { name: "correctness", mandatory: true }],
          },
        },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.mandatoryAngles, ["pr-description", "correctness"]);
    });

    test("resolveGateConfig returns empty mandatoryAngles when absent", () => {
      const config = {
        version: 1,
        gates: { draft: { angles: ["scope"] } },
      };
      const result = resolveGateConfig(config, "draft");
      assert.deepEqual(result.mandatoryAngles, []);
    });

    test("resolveGateAngles merges mandatoryAngles with regular angles (no duplicates)", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: ["scope", "coverage", { name: "pr-description", mandatory: true }, { name: "correctness", mandatory: true }],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["pr-description", "correctness", "scope", "coverage"]);
    });

    test("resolveGateAngles excludes mandatoryAngles matching a disabled entry", () => {
      const config = {
        version: 1,
        gates: {
          draft: {
            angles: [
              "scope",
              { name: "pr-description", mandatory: true },
              { name: "correctness", mandatory: true, enabled: false },
              { name: "gate-evidence", mandatory: true },
            ],
          },
        },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["pr-description", "gate-evidence", "scope"]);
    });

    test("resolveGateAngles returns null when angles absent", () => {
      const config = {
        version: 1,
        gates: { draft: {} },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, null);
    });

    test("resolveGateAngles returns only mandatoryAngles when angles configured with only mandatory entries", () => {
      const config = {
        version: 1,
        gates: { draft: { angles: [{ name: "pr-description", mandatory: true }, { name: "correctness", mandatory: true }] } },
      };
      const result = resolveGateAngles(config, "draft");
      assert.deepEqual(result, ["pr-description", "correctness"]);
    });

    test("resolveGateConfig default booleans include empty mandatoryAngles", () => {
      const result = resolveGateConfig({ version: 1 }, "draft");
      assert.deepEqual(result.mandatoryAngles, []);
    });

    // extraAngles (#1392) removed: D3's merge-by-name lets a later config layer
    // add a plain (non-mandatory) angle to gates.<gate>.angles directly, without
    // restating the list — the exact "add without restating" ergonomic
    // extraAngles used to provide at the single-layer level. See the
    // "mergeConfigLayers — angle arrays merge by name (D3)" describe block for
    // the layering-level add/disable-without-restate contract tests.

        test("resolveRefinement returns new roles array (not reference to config)", () => {
      const config = { version: 1, refinement: { fanOut: 2, mode: "parallel", roles: ["security"] } };
      const result = resolveRefinement(config);
      result.roles.push("style");
      assert.deepEqual(config.refinement.roles, ["security"]);
    });

    test("resolveWorkflowConfig returns built-in defaults when workflow family is absent", () => {
      assert.equal(resolveWorkflowConfig({ version: 1 }, "asyncStartMode"), "required");
      assert.equal(resolveWorkflowConfig({ version: 1 }, "requireRetrospective"), false);
      assert.equal(resolveWorkflowConfig({ version: 1 }, "requireDraftFirst"), false);
      assert.equal(resolveWorkflowConfig({ version: 1 }, "devModeDefault"), false);
    });

    test("resolveWorkflowConfig returns configured workflow values", () => {
      const config = {
        version: 1,
        workflow: {
          asyncStartMode: "allowed",
          requireRetrospective: true,
          requireDraftFirst: true,
          devModeDefault: false,
        },
      };
      assert.equal(resolveWorkflowConfig(config, "asyncStartMode"), "allowed");
      assert.equal(resolveWorkflowConfig(config, "requireRetrospective"), true);
      assert.equal(resolveWorkflowConfig(config, "requireDraftFirst"), true);
      assert.equal(resolveWorkflowConfig(config, "devModeDefault"), false);
    });

    test("resolveWorkflowConfig falls through to built-in false when an individual key is absent", () => {
      const config = { version: 1, workflow: { requireDraftFirst: true } };
      assert.equal(resolveWorkflowConfig(config, "asyncStartMode"), "required");
      assert.equal(resolveWorkflowConfig(config, "requireRetrospective"), false);
      assert.equal(resolveWorkflowConfig(config, "requireDraftFirst"), true);
      assert.equal(resolveWorkflowConfig(config, "devModeDefault"), false);
    });

    test("resolveWorkflowConfig throws on unknown key", () => {
      assert.throws(() => resolveWorkflowConfig({ version: 1 }, "unknownKey"), /Unknown workflow config key/);
    });
  });

});

// ============================================================================
// Byte-identical shipped-config parity guard (post #1404 config-schema
// redesign): D3's merge-by-name change means gates.<gate>.angles no longer
// wholesale-replaces the extension-defaults angle list across layers — a
// consumer .devloops must now explicitly disable a shipped angle it doesn't
// want (enabled: false), or the angle silently merges back in by name. Pins
// this repo's own shipped .devloops + extension-defaults.yaml against the
// exact angle sets / mandatory sets the pre-redesign flat-key config
// resolved (blockCleanOnFindingSeverities is pinned to the current shipped
// baseline instead — see CURRENT_BLOCK_CLEAN below), so a future edit can't
// silently regrow (or shrink) the effective gate-review surface.
// ============================================================================

describe("shipped .devloops + extension-defaults.yaml resolve byte-identically to pre-#1404 for angle/mandatory sets; blockCleanOnFindingSeverities tracks the current shipped baseline for draft/preApproval and stays pinned to pre-#1404 for spike (D3 regression guard)", () => {
  const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

  // The exact sets origin/main (pre-#1404, flat mandatoryAngles/excludeAngles
  // keys, wholesale-replace merge) resolved for this repo's own shipped
  // .devloops + extension-defaults.yaml. Order is NOT pinned — resolveGateAngles
  // never documented a specific order, and D3's merge-by-name (target-then-
  // append) inherently can't preserve a later layer's reordering of names the
  // base layer already declared; only set membership is a real contract.
  const PRE_1404_ANGLE_SETS = {
    draft: [
      "scope", "coverage", "correctness", "ci-guard", "contract-surface",
      "input-validation", "determinism", "no-op", "link-check",
      "packaging-runtime", "state-concurrency", "config-drift", "gate-evidence",
      "pr-description", "pr-comments", "contradiction-lens", "code-conformance",
      "kiss", "yagni", // #3462 — DESIGN-SIMPLEST-FIRST mandatory draft angles
      "dry", // issue 3784 — moved from the shipped preApproval pool to the shipped draft pool
      "semantic-drift", "deslop", // #1442 (ADR 0041 prose half) — deliberate addition atop the pre-#1404 pinned baseline
      "holistic", // #2307 — independent, un-briefed holistic reviewer added atop the pre-#1404 pinned baseline
    ],
    preApproval: [
      "kiss", "srp", "soc", "deep", "docs", "ocp", "lsp", "isp", // issue 3784 — dry moved to draft, yagni left preApproval
      "dip", "renderer-security", "pr-checklist", "acceptance-criteria",
      "contradiction-lens", "correctness-final", "ui-validation",
      "holistic", // #2307 — independent, un-briefed holistic reviewer added atop the pre-#1404 pinned baseline
    ],
    spike: ["scope", "docs"],
  };
  const PRE_1404_MANDATORY_SETS = {
    draft: ["pr-description", "holistic", "kiss", "yagni"], // #3462 — DESIGN-SIMPLEST-FIRST: kiss and yagni run from draft round 1
    preApproval: ["pr-checklist", "acceptance-criteria", "contradiction-lens", "holistic"],
    spike: [],
  };
  // draft's and preApproval's blocking sets are NOT the pre-#1404 baseline:
  // both were deliberately narrowed to high only (see the .devloops
  // gates.draft and gates.preApproval comments / issue #1527) because
  // medium churns every gate round on a non-trivial change and
  // never converges. spike is still pinned to its pre-#1404 value — draft's
  // and preApproval's entries here track the current shipped baseline
  // rather than the pre-#1404 one.
  const CURRENT_BLOCK_CLEAN = {
    draft: ["high"],
    preApproval: ["high"],
    spike: ["high"],
  };

  const sortedSet = (arr) => [...new Set(arr)].sort();

  for (const gate of /** @type {const} */ (["draft", "preApproval", "spike"])) {
    test(`${gate} gate: resolved angle set and mandatory set match pre-#1404; blockCleanOnFindingSeverities matches the current shipped baseline for draft/preApproval and the pre-#1404 baseline for spike (see CURRENT_BLOCK_CLEAN comment above)`, async () => {
      const { loadDevLoopConfig, resolveGateAngles, resolveGateConfig } = await import("../src/config/config.mjs");
      const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
      assert.deepEqual(errors, []);
      const angles = resolveGateAngles(config, gate);
      const gateConfig = resolveGateConfig(config, gate);
      assert.deepEqual(sortedSet(angles), sortedSet(PRE_1404_ANGLE_SETS[gate]), `${gate} angle set`);
      assert.deepEqual(sortedSet(gateConfig.mandatoryAngles), sortedSet(PRE_1404_MANDATORY_SETS[gate]), `${gate} mandatory set`);
      assert.deepEqual(sortedSet(gateConfig.blockCleanOnFindingSeverities), sortedSet(CURRENT_BLOCK_CLEAN[gate]), `${gate} blockCleanOnFindingSeverities`);
    });
  }

  test("holistic is a member of each gate's angle pool, so provenance membership never flags it foreign", async () => {
    const { loadDevLoopConfig, resolveGateAngleContract } = await import("../src/config/config.mjs");
    const { checkFanoutAngleCoverage } = await import("../src/loop/gate-fanin.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, []);
    for (const gate of /** @type {const} */ (["draft", "preApproval"])) {
      const { pool } = resolveGateAngleContract(config, gate);
      assert.ok(pool.includes("holistic"), `${gate}: "holistic" must be in the resolved angle pool`);
      const { foreignAngles } = checkFanoutAngleCoverage([{ angle: "holistic" }], { pool });
      assert.equal(foreignAngles.includes("holistic"), false, `${gate}: holistic must not be flagged foreign`);
    }
  });

  // The moved-code guarantee check lives in the existing correctness angle;
  // the angle sets above stay unchanged (no new angle).
  test("the correctness angle prompt carries the moved-code guarantee check", async () => {
    const { loadDevLoopConfig, resolveReviewerRole } = await import("../src/config/config.mjs");
    const { config } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.match(resolveReviewerRole(config, "correctness").prompt, /moves or re-hosts code, list what the old code path guaranteed \(bounds, timeouts, injected dependencies, error handling\) and flag each guarantee that the new path drops/);
  });

  // Every angle that had a real config.personas[angle] entry pre-#1404 (a
  // persona + a written prompt, not just a BUILTIN_PERSONAS fallback) must
  // still resolve to the SAME persona and a prompt with the same recognizable
  // opening text now that the override lives on the gate's own angle entry.
  // A dropped prompt (persona still matching by coincidence, e.g. both
  // resolve to the generic "review" persona, while the prompt silently goes
  // null) is exactly the class of regression this guards — acceptance-criteria
  // was found missing its prompt this way during review.
  const PRE_1404_PERSONA_PROMPTS = {
    scope: ["review", "Check whether every changed file belongs in this PR"],
    coverage: ["review", "Check whether tests cover the changed behavior adequately"],
    correctness: ["review", "Check whether the implementation matches the acceptance criteria"],
    "ci-guard": ["review", "Audit CI/workflow semantics for reproducibility"],
    "contract-surface": ["review", "Review this change for public contract-surface drift"],
    "input-validation": ["review", "Review this change for input-validation drift"],
    determinism: ["review", "Review this change for determinism"],
    "no-op": ["review", "Flag workflow or tool invocations that are effectively no-ops"],
    "link-check": ["review", "Validate link and path correctness"],
    "packaging-runtime": ["review", "Review this change for packaging/runtime asset contract gaps"],
    "state-concurrency": ["review", "Review this change for state concurrency and locking risks"],
    "config-drift": ["review", "Cross-check config, schema, and documentation for contract drift"],
    "gate-evidence": ["review", "Verify that required workflow checkpoint evidence is present"],
    "pr-description": ["review", "Review the PR description for completeness"],
    "pr-comments": ["review", "Scan PR comments for unresolved issues"],
    dry: ["review", "Flag duplicated logic, repeated patterns"],
    kiss: ["review", "Flag over-engineering and unnecessary complexity"],
    yagni: ["review", "Flag speculative features, future-proofing"],
    srp: ["review", "Single Responsibility Principle"],
    soc: ["review", "Separation of Concerns"],
    deep: ["review", "Perform a structural code quality audit"],
    docs: ["docs", "Review documentation correctness"],
    ocp: ["review", "Open/Closed Principle"],
    lsp: ["review", "Liskov Substitution Principle"],
    isp: ["review", "Interface Segregation Principle"],
    dip: ["review", "Dependency Inversion Principle"],
    "renderer-security": ["review", "Review this change for renderer security"],
    // #1877/#1951: the prompt is the truthfulness + derivation-fidelity
    // backstop behind the deterministic pre-approval block; it opens by naming
    // the PR's list-form checklists derived from the issue matrix.
    "pr-checklist": ["review", "Verify the PR carries self-contained list-form"],
    "acceptance-criteria": ["review", "Verify that each acceptance criterion and definition-of-done item"],
  };
  // Invariant: every resolved gate angle carries a persona + prompt from its
  // gate entry, never a null-prompt fallback. These five resolve their own
  // persona + prompt, same as the map above.
  const NEWLY_PROMPTED_ANGLES = {
    "contradiction-lens": ["review", "Apply STYLE-CONTRADICTION-LENS when the repo defines it"],
    "code-conformance": ["review", "Review this change for conformance to existing repo code conventions"],
    "semantic-drift": ["review", "Review this change for semantic drift between code and its documented behavior"],
    "correctness-final": ["review", "Perform a final correctness pass on the current head"],
    "ui-validation": ["review", "Review this change against the repo's UI validation contract"],
  };

  test("every pre-#1404 personas[angle] entry still resolves the same persona + prompt from its gate entry", async () => {
    const { loadDevLoopConfig, resolveReviewerRole } = await import("../src/config/config.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, []);
    for (const [angle, [persona, promptStart]] of Object.entries(PRE_1404_PERSONA_PROMPTS)) {
      const role = resolveReviewerRole(config, angle);
      assert.equal(role.persona, persona, `${angle} persona`);
      assert.ok(role.prompt && role.prompt.startsWith(promptStart), `${angle} prompt should start with ${JSON.stringify(promptStart)}, got ${JSON.stringify(role.prompt?.slice(0, 60))}`);
    }
    for (const [angle, [persona, promptStart]] of Object.entries(NEWLY_PROMPTED_ANGLES)) {
      const role = resolveReviewerRole(config, angle);
      assert.equal(role.persona, persona, `${angle} persona`);
      assert.ok(role.prompt && role.prompt.startsWith(promptStart), `${angle} prompt should start with ${JSON.stringify(promptStart)}, got ${JSON.stringify(role.prompt?.slice(0, 60))}`);
    }

    // "threat-model" is disabled in every one of this repo's shipped gates, but
    // the SECURITY_SENSITIVE_SEAM override can still add it to a round, so
    // findAngleEntry falls back to the disabled entry and the role carries the
    // shipped trust-boundary checklist prompt.
    const threatModel = resolveReviewerRole(config, "threat-model");
    assert.equal(threatModel.persona, "review");
    assert.match(threatModel.prompt, /trust-boundary CHECKLIST/);
    assert.equal(threatModel.fallback, false);
  });

  // gate(angles): every angle a gate actually resolves must carry a non-empty
  // prompt, both under this repo's shipped .devloops and under defaults alone
  // (no .pi/dev-loop/defaults.* layer exists in this repo to interfere with
  // the defaults-only load below).
  test("every angle resolved for draft and preApproval has a non-empty prompt, under this repo's .devloops and under defaults only", async () => {
    const { loadDevLoopConfig, resolveGateAngles, resolveReviewerRole } = await import("../src/config/config.mjs");

    const withDevloops = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(withDevloops.errors, []);
    const defaultsOnly = await loadDevLoopConfig({ repoRoot: REPO_ROOT, devloopsOverride: { raw: null } });
    assert.deepEqual(defaultsOnly.errors, []);

    for (const { config, label } of [
      { config: withDevloops.config, label: "this repo's .devloops" },
      { config: defaultsOnly.config, label: "defaults only" },
    ]) {
      for (const gate of /** @type {const} */ (["draft", "preApproval"])) {
        const angles = resolveGateAngles(config, gate);
        assert.ok(angles.length > 0, `${label}: ${gate} gate must resolve at least one angle`);
        for (const angle of angles) {
          const role = resolveReviewerRole(config, angle);
          assert.ok(
            typeof role.prompt === "string" && role.prompt.trim().length > 0,
            `${label}: ${gate} gate angle "${angle}" must resolve a non-empty prompt`,
          );
        }
      }
    }
  });

  // #2374 pre-PR review fix: the draft-gate and preApproval contradiction-lens
  // entries must carry the exact same prompt — one shared lens definition,
  // not two copies that can silently drift apart.
  test("draft and preApproval contradiction-lens entries carry an identical, non-empty prompt", async () => {
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT, devloopsOverride: { raw: null } });
    assert.deepEqual(errors, []);
    const draftEntry = config.gates.draft.angles.find((a) => a.name === "contradiction-lens");
    const preApprovalEntry = config.gates.preApproval.angles.find((a) => a.name === "contradiction-lens");
    assert.ok(draftEntry?.prompt, "draft contradiction-lens entry must have a non-empty prompt");
    assert.ok(preApprovalEntry?.prompt, "preApproval contradiction-lens entry must have a non-empty prompt");
    assert.equal(draftEntry.prompt, preApprovalEntry.prompt, "draft and preApproval contradiction-lens prompts must be identical");
  });
});

// ============================================================================
// #2307: general-purpose HOLISTIC reviewer angle — independent, un-briefed,
// spec-driven, fresh-context. Distinct from the developer-briefed Pre-PR
// reviewer (#2305). Added to the DEFAULT gate fan-out angle set for BOTH
// draft_gate and pre_approval_gate, dispatched as its own dedicated fan-out
// unit (never co-batched with a narrow-lens angle).
// ============================================================================

describe("holistic reviewer angle (#2307)", () => {
  const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

  // AC1: the default set includes holistic in BOTH gates, and it dispatches
  // as its own independent fan-out unit in both gates.
  for (const gate of /** @type {const} */ (["draft", "preApproval"])) {
    test(`AC1 — ${gate}: resolveGateAngleContract includes "holistic" in both angles and mandatoryAngles`, async () => {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
      assert.deepEqual(errors, []);
      const { mandatoryAngles, pool } = resolveGateAngleContract(config, gate);
      assert.ok(pool.includes("holistic"), `${gate}: "holistic" must be in the resolved angle pool`);
      assert.ok(mandatoryAngles.includes("holistic"), `${gate}: "holistic" must be mandatory`);
    });

    test(`${gate}: resolveFanoutGroups places holistic in a leftover auto-chunk unit (no shipped singleton group)`, async () => {
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
      assert.deepEqual(errors, []);
      assert.equal(
        (config.gates.fanout.groups ?? []).some((g) => g.angles.includes("holistic")),
        false,
        "no configured group names holistic",
      );
      const { pool } = resolveGateAngleContract(config, gate);
      const units = resolveFanoutGroups(config, gate, pool);
      const holisticUnits = units.filter((u) => u.angles.includes("holistic"));
      assert.equal(holisticUnits.length, 1, `${gate}: holistic resolves into exactly one unit`);
      const [holisticUnit] = holisticUnits;
      assert.match(holisticUnit.name, /^group:/, `${gate}: holistic joins an auto-chunked leftover unit`);
      assert.ok(holisticUnit.angles.length > 1, `${gate}: holistic shares its unit with other leftover angles`);
      assert.ok(holisticUnit.angles.length <= 5, `${gate}: the shared unit stays within the 5-angle bound`);
    });
  }

  // AC2: fresh-context, spec-driven, NOT developer-briefed. Gate angles are
  // structurally un-briefed — the gate context/dispatch path has no brief
  // field at all; only the Pre-PR path (skills/docs/pre-pr-review-contract.md)
  // carries a developer brief. This test pins the SHIPPED prompt text so a
  // regression that softens the independence wording fails closed.
  test("AC2 — holistic resolves the review persona and a spec-driven, un-briefed, independent prompt", async () => {
    const { loadDevLoopConfig, resolveReviewerRole } = await import("../src/config/config.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, []);
    const role = resolveReviewerRole(config, "holistic");
    assert.equal(role.persona, "review");
    assert.ok(role.prompt, "holistic must resolve a prompt from the shipped config");
    assert.match(role.prompt, /un-briefed/i);
    assert.match(role.prompt, /only the spec/i);
    // No brief-injection placeholder/field (e.g. a "Brief:" label or template
    // slot) — the shipped prompt is a static string with no brief content to
    // interpolate, unlike the Pre-PR reviewer's mandatory REVIEW BRIEF field
    // (skills/docs/pre-pr-review-contract.md). Gate angles are structurally
    // un-briefed: the gate context/dispatch path (write-gate-context.mjs) has
    // no brief field at all; only the separate Pre-PR path carries one.
    assert.doesNotMatch(role.prompt, /\bbrief:/i);
  });

  // AC2: the holistic prompt is duplicated verbatim in gates.draft.angles and
  // gates.preApproval.angles. resolveReviewerRole only ever returns the FIRST
  // gate match (draft), so the preApproval copy's independence wording is
  // otherwise unguarded — a softened/dropped preApproval copy would never
  // fail the test above. Pin byte-identity between both copies directly.
  test("AC2 — draft and preApproval holistic prompts are byte-identical (both gates' independence wording is drift-guarded)", async () => {
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, []);
    const draftHolistic = config.gates.draft.angles.find((a) => a.name === "holistic");
    const preApprovalHolistic = config.gates.preApproval.angles.find((a) => a.name === "holistic");
    assert.ok(draftHolistic?.prompt, "draft gate must have a holistic angle with a prompt");
    assert.ok(preApprovalHolistic?.prompt, "preApproval gate must have a holistic angle with a prompt");
    assert.equal(draftHolistic.prompt, preApprovalHolistic.prompt);
    assert.match(preApprovalHolistic.prompt, /un-briefed/i);
    assert.match(preApprovalHolistic.prompt, /only the spec/i);
    assert.doesNotMatch(preApprovalHolistic.prompt, /\bbrief:/i);
  });
});

describe("shipped defaults docs and deep angle wiring", () => {

  test("D2: shipped defaults wire contract-surface by default and expose cluster-derived opt-in prompts", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-D2-cluster-prompts-"));
    try {
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const sourceDefaults = await readFile(path.join(repoRoot, "packages", "core", "src", "config", "extension-defaults.yaml"), "utf8");
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), sourceDefaults);

      const { loadDevLoopConfig, resolveReviewerRole } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      const draftAngles = resolveGateAngles(result.config, "draft");
      const requiredAngles = [
        "contract-surface",
        "input-validation",
        "packaging-runtime",
        "state-concurrency",
        "renderer-security",
        "determinism",
      ];

      assert.deepEqual(result.errors, []);
      assert.ok(draftAngles.includes("contract-surface"), "contract-surface should run in draft gate by default");

      const roles = {};
      for (const angle of requiredAngles) {
        const role = resolveReviewerRole(result.config, angle);
        roles[angle] = role;
        assert.equal(role.persona, "review", `${angle} should use review persona`);
        assert.equal(role.fallback, false, `${angle} should resolve from persona registry`);
        assert.doesNotMatch(role.prompt, /mfittko\/dev-loops|issue #?\d+|tmp\/investigation|uncategorized-clusters/i, `${angle} prompt should stay repo-agnostic`);
      }

      assert.match(roles["contract-surface"].prompt, /schema fields, state\/sentinel names, runtime values, tests, and CLI output agree/i);
      assert.match(roles["input-validation"].prompt, /repo slug, issue number, host, SHA, whitespace, and sentinel normalization/i);
      assert.match(roles["packaging-runtime"].prompt, /installed packages, extensions, or runtime bundles/i);
      assert.match(roles["state-concurrency"].prompt, /state-file read\/modify\/write paths/i);
      assert.match(roles["state-concurrency"].prompt, /destructive write[^.]*precondition a concurrent change could have invalidated/i);
      assert.match(roles["state-concurrency"].prompt, /bound to the owning repo, PR or execution/i);
      assert.match(roles["state-concurrency"].prompt, /Flag code that treats elapsed time as proof that a process stopped/i);
      assert.match(roles["renderer-security"].prompt, /HTML text escaping, URL encoding, attribute encoding/i);
      assert.match(roles.determinism.prompt, /ordering, tie-breakers, localeCompare use/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
  test("D1: shipped defaults keep docs opt-in, deep enabled by default, and resolve packaged persona prompts", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-D1-"));
    try {
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const sourceDefaults = await readFile(path.join(repoRoot, "packages", "core", "src", "config", "extension-defaults.yaml"), "utf8");
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), sourceDefaults);

      const { loadDevLoopConfig, resolveReviewerRole } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });
      const preApprovalAngles = resolveGateAngles(result.config, "preApproval");
      const docsRole = resolveReviewerRole(result.config, "docs");
      const deepRole = resolveReviewerRole(result.config, "deep");

      assert.deepEqual(result.errors, []);
      assert.equal(docsRole.persona, "docs");
      assert.match(docsRole.prompt, /Review documentation correctness/i);
      assert.equal(deepRole.persona, "review");
      assert.match(deepRole.prompt, /Perform a structural code quality audit of this PR/i);
      assert.match(deepRole.prompt, /deslop audit/i);
      assert.ok(preApprovalAngles.includes("docs"), "docs must be enabled by default for pre-approval");
      assert.ok(preApprovalAngles.includes("deep"), "deep must run by default for pre-approval");
      assert.equal(docsRole.fallback, false);
      assert.equal(deepRole.fallback, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("D3: pr-description persona resolves and appears in draft gate angles after settings opt-in", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-D3-"));
    try {
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const sourceDefaults = await readFile(path.join(repoRoot, "packages", "core", "src", "config", "extension-defaults.yaml"), "utf8");
      const sourceSettings = await readFile(path.join(repoRoot, ".devloops"), "utf8");
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), sourceDefaults);
      await writeFile(path.join(tmpDir, ".devloops"), sourceSettings);

      const { loadDevLoopConfig, resolveReviewerRole, resolveGateAngles } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });

      const prDescRole = resolveReviewerRole(result.config, "pr-description");
      const draftAngles = resolveGateAngles(result.config, "draft");

      assert.deepEqual(result.errors, []);
      assert.equal(prDescRole.persona, "review");
      assert.match(prDescRole.prompt, /Objective section/i);
      assert.match(prDescRole.prompt, /Validation command section/i);
      assert.match(prDescRole.prompt, /Do not block on formatting/i);
      assert.match(prDescRole.prompt, /linked issue acceptance criteria/i);
      assert.match(prDescRole.prompt, /single sentence/i);
      assert.match(prDescRole.prompt, /Closes #N/i);
      assert.match(prDescRole.prompt, /operator-intended close target/i);
      assert.match(prDescRole.prompt, /In scope section/i);
      // The File-by-file requirement was removed: GitHub's Files-changed tab already
      // lists touched files, and mandating the section churned gate findings every fix
      // round. The angle must neither require it nor be worded to flag its absence.
      assert.doesNotMatch(prDescRole.prompt, /File-by-file/i);
      assert.match(prDescRole.prompt, /Definition of done section/i);
      assert.match(prDescRole.prompt, /Non-goals section/i);
      assert.ok(draftAngles.includes("pr-description"), "pr-description must be in draft gate angles after settings opt-in");
      assert.equal(prDescRole.fallback, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("D4: pr-checklist persona resolves and appears in pre-approval gate angles after settings opt-in", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-D4-"));
    try {
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const sourceDefaults = await readFile(path.join(repoRoot, "packages", "core", "src", "config", "extension-defaults.yaml"), "utf8");
      const sourceSettings = await readFile(path.join(repoRoot, ".devloops"), "utf8");
      const piDir = path.join(tmpDir, ".pi", "dev-loop");
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, "defaults.yaml"), sourceDefaults);
      await writeFile(path.join(tmpDir, ".devloops"), sourceSettings);

      const { loadDevLoopConfig, resolveReviewerRole, resolveGateAngles } = await import("../src/config/config.mjs");
      const result = await loadDevLoopConfig({ repoRoot: tmpDir });

      const checklistRole = resolveReviewerRole(result.config, "pr-checklist");
      const preApprovalAngles = resolveGateAngles(result.config, "preApproval");

      assert.deepEqual(result.errors, []);
      assert.equal(checklistRole.persona, "review");
      // #1877/#1951: the angle is the truthfulness + derivation-fidelity
      // backstop behind the deterministic completeness block — it must name the
      // issue matrix, the derived PR checklists, checked boxes, the
      // unchecked-box block, and the completeness-not-truthfulness boundary.
      assert.match(checklistRole.prompt, /checked/i);
      assert.match(checklistRole.prompt, /mapping matrix/i);
      assert.match(checklistRole.prompt, /derived/i);
      assert.match(checklistRole.prompt, /unchecked/i);
      assert.match(checklistRole.prompt, /completeness/i);
      assert.match(checklistRole.prompt, /TRUTHFULNESS/i);
      assert.ok(preApprovalAngles.includes("pr-checklist"), "pr-checklist must be in pre-approval gate angles after settings opt-in");
      assert.equal(checklistRole.fallback, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
// ── Integration: config wiring into actual consumers ──────────────────────

test("print-gates uses resolveGateAngles (not raw gateConfig.angles)", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../../../scripts/loop/print-gates.mjs", import.meta.url),
    "utf8"
  );
  // Must import resolveGateAngles
  assert.match(source, /resolveGateAngles/);
  // Must use resolveGateAngles to get angles, not gateConfig.angles directly
  assert.match(source, /resolveGateAngles\(config,\s*gate\)/);
  // Negative: gateConfig.angles must not be used directly
  assert.ok(!/gateConfig\.angles/.test(source), "print-gates.mjs should not use gateConfig.angles directly");
});

test("existing wired scripts: outer-loop uses resolveAutonomyStopAt", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../../../scripts/loop/outer-loop.mjs", import.meta.url),
    "utf8"
  );
  assert.match(source, /resolveAutonomyStopAt/);
  assert.match(source, /resolveAutonomyStopAt\(devLoopConfig\)/);
});

test("resolveGateAngles filters excluded angles (unit integration)", async () => {
  // Unit-level integration: resolveGateAngles with excludeAngles
  const config = {
    version: 1,
    gates: {
      preApproval: {
        description: "pre-approval gate",
        angles: ["deep", { name: "dry", enabled: false }, "scope"],
      },
    },
  };
  const angles = resolveGateAngles(config, "preApproval");
  assert.deepStrictEqual(angles, ["deep", "scope"]);
  // "dry" should be excluded
  assert.ok(!angles.includes("dry"));
});
// ── LocalImplementation light mode ────────────────────────────────────────

test("resolveLightMode returns null when config has no localImplementation", () => {
  const result = resolveLightMode({ version: 1 });
  assert.equal(result, null);
});

test("resolveLightMode returns null when lightMode.enabled is false", () => {
  const result = resolveLightMode({
    version: 1,
    localImplementation: { lightMode: { enabled: false, maxFiles: 5, maxLines: 100 } },
  });
  assert.equal(result, null);
});

test("resolveLightMode returns null when lightMode is absent", () => {
  const result = resolveLightMode({
    version: 1,
    localImplementation: {},
  });
  assert.equal(result, null);
});

test("resolveLightMode returns threshold when enabled", () => {
  const result = resolveLightMode({
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 5, maxLines: 100 } },
  });
  assert.deepStrictEqual(result, { maxFiles: 5, maxLines: 100, riskPaths: [] });
});

test("resolveLightMode uses built-in defaults when enabled with no overrides", () => {
  const result = resolveLightMode({
    version: 1,
    localImplementation: { lightMode: { enabled: true } },
  });
  assert.deepStrictEqual(result, { maxFiles: 3, maxLines: 200, riskPaths: [] });
});

// ── LocalImplementation issue-less PR-first opt-in (#1349) ────────────────

test("resolveIssuelessEnabled is false when issueless is absent", () => {
  assert.equal(resolveIssuelessEnabled({ version: 1 }), false);
  assert.equal(resolveIssuelessEnabled({ version: 1, localImplementation: {} }), false);
});

test("resolveIssuelessEnabled is false when enabled=false or malformed", () => {
  assert.equal(resolveIssuelessEnabled({ version: 1, localImplementation: { issueless: false } }), false);
  assert.equal(resolveIssuelessEnabled({ version: 1, localImplementation: { issueless: "yes" } }), false);
});

test("resolveIssuelessEnabled is true when enabled", () => {
  assert.equal(resolveIssuelessEnabled({ version: 1, localImplementation: { issueless: true } }), true);
});

test("schema accepts localImplementation.issueless as a bare boolean (flattened, #1404)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-issueless-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  issueless: true\n",
      "utf8",
    );
    const { loadDevLoopConfig: load } = await import("../src/config/config.mjs");
    const result = await load({ repoRoot: tmpDir });
    assert.deepStrictEqual(result.errors, []);
    assert.equal(result.config.localImplementation.issueless, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("schema rejects a non-boolean issueless value at config load", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-issueless-type-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  issueless: \"yes\"\n",
      "utf8",
    );
    const { loadDevLoopConfig: load } = await import("../src/config/config.mjs");
    const result = await load({ repoRoot: tmpDir });
    assert.ok(result.errors.length > 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("schema rejects an object under localImplementation.issueless (flattened to a bare boolean)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-issueless-bad-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  issueless:\n    enabled: true\n",
      "utf8",
    );
    const { loadDevLoopConfig: load } = await import("../src/config/config.mjs");
    const result = await load({ repoRoot: tmpDir });
    assert.ok(result.errors.length > 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveGateDispatchMode: over-threshold stays full_fanout regardless of issueless.enabled (#1349 no-conflation)", () => {
  const config = {
    version: 1,
    localImplementation: {
      lightMode: { enabled: true, maxFiles: 3, maxLines: 200 },
      issueless: { enabled: true },
    },
  };
  const result = resolveGateDispatchMode(config, "draft", { sizeOutcome: { wholeLogicLoc: 999 } });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "over_threshold");
});

// ── Effective Copilot round cap composition (#1210) ───────────────────────

test("resolveEffectiveCopilotRoundCap: full PR (lightweight=false) uses maxCopilotRounds unchanged", () => {
  const config = { version: 1, refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 5 } };
  assert.equal(resolveEffectiveCopilotRoundCap(config), 5);
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: false }), 5);
});

test("resolveEffectiveCopilotRoundCap: lightweight with no lightMode.maxCopilotRounds override defaults to 1", () => {
  const config = { version: 1, refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 5 } };
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: true }), 1);
});

test("resolveEffectiveCopilotRoundCap: lightweight respects an explicit lightMode.maxCopilotRounds override", () => {
  const config = {
    version: 1,
    refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 5 },
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20, maxCopilotRounds: 3 } },
  };
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: true }), 3);
});

test("resolveEffectiveCopilotRoundCap: maxCopilotRounds=0 disables Copilot rounds everywhere, including lightweight", () => {
  const config = {
    version: 1,
    refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 0 },
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20, maxCopilotRounds: 3 } },
  };
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: true }), 0);
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: false }), 0);
});

test("resolveEffectiveCopilotRoundCap: lightweight cap composes as min(lightCap, maxCopilotRounds), not lightCap alone", () => {
  const config = {
    version: 1,
    refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: 2 },
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20, maxCopilotRounds: 10 } },
  };
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: true }), 2);
});

test("resolveEffectiveCopilotRoundCap: negative caps from programmatically-built configs clamp to 0", () => {
  const config = {
    version: 1,
    refinement: { fanOut: 3, mode: "parallel", maxCopilotRounds: -3 },
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20, maxCopilotRounds: -1 } },
  };
  assert.equal(resolveEffectiveCopilotRoundCap(config), 0);
  assert.equal(resolveEffectiveCopilotRoundCap(config, { lightweight: true }), 0);
});

test("resolveEffectiveCopilotRoundCap: schema default supplies lightMode.maxCopilotRounds=1 when parsed", () => {
  const parsed = DevLoopConfigSchema.parse({
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
  });
  assert.equal(parsed.localImplementation.lightMode.maxCopilotRounds, 1);
});

// ── Gate dispatch mode ───────────────────────────────────────────────────

const lightConfig = (over = {}) => ({
  version: 1,
  localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20, ...over } },
  gates: {
    preApproval: { blockCleanOnFindingSeverities: ["high", "medium"] },
  },
});

// Non-risk, size-budget-passing facts for tests that exercise dispatch logic
// BELOW the new proportionality floors (over_threshold/escalated) — these must
// stay reachable, so every such test feeds facts that clear both new floors.
const TRIVIAL_FACTS = { changedFiles: ["README.md"], sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } } };

test("resolveGateDispatchMode: gate:full label forces full fan-out even when tiny", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    hasFullLabel: true,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "gate_full_label");
});

test("resolveGateDispatchMode: light mode disabled → full fan-out", () => {
  const result = resolveGateDispatchMode(lightConfig({ enabled: false }), "preApproval", {});
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "light_mode_disabled");
});

const PASS_OUTCOME = { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } };

test("resolveGateDispatchMode: over threshold on non-doc files → full fan-out", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    changedFiles: ["a.mjs", "b.mjs", "c.mjs"],
    sizeOutcome: PASS_OUTCOME,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "over_threshold");
});

test("resolveGateDispatchMode: over threshold on weighted lines → full fan-out", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    changedFiles: ["a.mjs"],
    sizeOutcome: { ...PASS_OUTCOME, wholeLogicLoc: 21 },
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "over_threshold");
});

test("resolveGateDispatchMode: weighted LOC under the cap → inline (AC1)", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    changedFiles: ["a.mjs"],
    sizeOutcome: { ...PASS_OUTCOME, wholeLogicLoc: 13 },
  });
  assert.equal(result.mode, "inline");
});

test("resolveGateDispatchMode: missing/invalid wholeLogicLoc fails closed (AC1)", () => {
  for (const wholeLogicLoc of [undefined, NaN, -1, "5"]) {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["a.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_unavailable");
  }
});

test("resolveGateDispatchMode: 1 code + 1 test + 1 doc file under maxFiles 2 → inline (AC2)", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    changedFiles: ["src/a.mjs", "test/a.test.mjs", "docs/note.md", "changes/x.md"],
    sizeOutcome: PASS_OUTCOME,
  });
  assert.equal(result.mode, "inline");
  assert.equal(countLightModeFiles(lightConfig(), ["src/a.mjs", "test/a.test.mjs", "docs/note.md", "changes/x.md"]), 2);
  assert.equal(countLightModeFiles(lightConfig(), ["src/a.mjs", "package.json", ".github/workflows/ci.yml", "docs/note.md"]), 3);
});

test("resolveGateDispatchMode: contract doc with a tiny code diff → risk_path_touch (AC3)", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    changedFiles: ["src/a.mjs", "skills/docs/gate-review-sub-loop-contract.md"],
    sizeOutcome: PASS_OUTCOME,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "risk_path_touch");
});

test("every light-mode caller feeds the same inputs (AC5)", async () => {
  const { readFile } = await import("node:fs/promises");
  const root = new URL("../../../", import.meta.url);
  const dispatch = await readFile(new URL("scripts/loop/resolve-gate-dispatch.mjs", root), "utf8");
  const context = await readFile(new URL("scripts/github/write-gate-context.mjs", root), "utf8");
  const merge = await readFile(new URL("scripts/github/detect-checkpoint-evidence.mjs", root), "utf8");
  // resolve-gate-dispatch and write-gate-context: resolveReviewProportionality with changedFiles + sizeOutcome.
  assert.match(dispatch, /const facts = \{[^}]*changedFiles,\s*sizeOutcome[\s\S]*resolveReviewProportionality\(config, opts\.gate, facts\)/);
  // write-gate-context: the CLI call site passes diff, checkFloors and sizeOutcome to resolveGateAnglesDynamic.
  assert.match(context, /await resolveHeadAngles\(config, options\.gate, \{\s*diff,[^}]*sizeOutcome,\s*checkFloors: Boolean\(options\.base\)/s);
  // merge gate: the same resolver with merge-base changedFiles + sizeOutcome.
  assert.match(merge, /const dispatchFacts = \{[^}]*changedFiles:[^}]*sizeOutcome[\s\S]*resolveGateDispatchMode\(config, dispatchGate, dispatchFacts\)/);
});

test("resolveGateDispatchMode: under threshold, no findings → inline", () => {
  const config = lightConfig();
  const result = resolveGateDispatchMode(config, "preApproval", {
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "inline");
  assert.equal(result.reason, "under_threshold");
  assert.deepStrictEqual(result.threshold, resolveLightMode(config));
});

test("resolveGateDispatchMode: under threshold + blocking inline finding → escalated", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    inlineFindingSeverities: ["medium"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "escalated");
});

test("resolveGateDispatchMode: under threshold + only non-blocking finding → inline", () => {
  const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
    inlineFindingSeverities: ["defer"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "inline");
  assert.equal(result.reason, "under_threshold");
});

test("resolveGateDispatchMode: draft gate under threshold + medium-only inline finding → stays inline (high-only blocking set)", () => {
  const config = {
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
    gates: { draft: { blockCleanOnFindingSeverities: ["high"] } },
  };
  const result = resolveGateDispatchMode(config, "draft", {
    inlineFindingSeverities: ["medium"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "inline");
  assert.equal(result.reason, "under_threshold");
});

test("resolveGateDispatchMode: draft gate under threshold + high inline finding → escalated", () => {
  const config = {
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
    gates: { draft: { blockCleanOnFindingSeverities: ["high"] } },
  };
  const result = resolveGateDispatchMode(config, "draft", {
    inlineFindingSeverities: ["high"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "escalated");
});

test("resolveGateDispatchMode: legacy-spelled config blocking list still escalates against a legacy-spelled inline finding (backward compat)", () => {
  const config = {
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
    gates: { draft: { blockCleanOnFindingSeverities: ["must-fix", "worth-fixing-now"] } },
  };
  const result = resolveGateDispatchMode(config, "draft", {
    inlineFindingSeverities: ["worth-fixing-now"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "escalated");
});

test("GATE_FULL_LABEL is gate:full", () => {
  assert.equal(GATE_FULL_LABEL, "gate:full");
});

// ── Review-proportionality floors (#1984 — GATE-EXEC-PROPORTIONALITY) ─────

describe("touchesRiskPath (risk-path denylist floor)", () => {
  test("is pure: identical inputs always yield the identical result", () => {
    const files = ["scripts/loop/pre-pr-ready-gate.mjs", "README.md"];
    const first = touchesRiskPath(files);
    const second = touchesRiskPath([...files]);
    assert.equal(first, true);
    assert.equal(second, true);
  });

  test("a trivial docs/test diff does not touch the denylist", () => {
    assert.equal(touchesRiskPath(["README.md", "test/loop/foo.test.mjs"]), false);
  });

  test("a gate-tree path trips the floor", () => {
    assert.equal(touchesRiskPath(["scripts/loop/check-size-budget.mjs"]), true);
  });

  test("a review-tree path trips the floor", () => {
    assert.equal(touchesRiskPath(["scripts/github/ready-for-review.mjs"]), true);
  });

  test("a security/auth-named path trips the floor", () => {
    assert.equal(touchesRiskPath(["packages/core/src/loop/auth-helpers.mjs"]), true);
    assert.equal(touchesRiskPath(["scripts/security/scan-staged-diff.mjs"]), true);
  });

  test("a contract doc trips the floor", () => {
    assert.equal(touchesRiskPath(["skills/docs/gate-review-sub-loop-contract.md"]), true);
  });

  test("the whole contract-test tree trips the floor (deliberately over-inclusive, ADR 0071)", () => {
    assert.equal(touchesRiskPath(["test/contracts/gate-fanout-dispatch-key-contract.test.mjs"]), true);
    assert.equal(touchesRiskPath(["test/contracts/pre-pr-review-contract.test.mjs"]), true);
  });

  test("a release/publish path trips the floor", () => {
    assert.equal(touchesRiskPath(["scripts/release/verify-release-approval.mjs"]), true);
    assert.equal(touchesRiskPath([".github/workflows/release.yml"]), true);
    assert.equal(touchesRiskPath(["package.json"]), true);
  });

  test("a hook path trips the floor", () => {
    assert.equal(touchesRiskPath([".claude/hooks/pre-tool-use-write-guard.mjs"]), true);
  });

  test("mixed-risk diff (one risk-path file among many trivial ones) still trips the floor", () => {
    const files = ["README.md", "docs/foo.md", "scripts/loop/check-adr-tripwire.mjs", "test/foo.test.mjs"];
    assert.equal(touchesRiskPath(files), true);
  });

  test("non-array changedFiles fails CLOSED (ambiguous, not trivial)", () => {
    assert.equal(touchesRiskPath(undefined), true);
    assert.equal(touchesRiskPath(null), true);
    assert.equal(touchesRiskPath("not-an-array"), true);
  });

  test("an empty changedFiles array (a genuinely empty diff) does not trip the floor", () => {
    assert.equal(touchesRiskPath([]), false);
  });

  test("extraDenylist from config is additive, never replaces the shipped floor", () => {
    // A repo-supplied extra list containing none of the shipped patterns still
    // catches a shipped-floor path...
    assert.equal(touchesRiskPath(["scripts/loop/check-size-budget.mjs"], ["**/*totally-unrelated*"]), true);
    // ...and ALSO catches its own extra pattern, on top of (not instead of) the floor.
    assert.equal(touchesRiskPath(["my-app/billing/invoice.mjs"], ["my-app/billing/**"]), true);
    assert.equal(touchesRiskPath(["my-app/billing/invoice.mjs"]), false);
  });

  test("the shipped denylist is frozen (cannot be mutated at the call site)", () => {
    assert.ok(Object.isFrozen(RISK_PATH_DENYLIST_DEFAULT));
  });

  test("the central dispatch/fan-in emit + consolidate scripts trip the floor (neither matches scripts/**/*gate*|*review*)", () => {
    assert.equal(touchesRiskPath(["scripts/github/emit-fanout-dispatch.mjs"]), true);
    assert.equal(touchesRiskPath(["scripts/loop/consolidate-fanin.mjs"]), true);
  });

  test("the shipped gate-angle-definitions source (extension-defaults.yaml) trips the floor", () => {
    assert.equal(touchesRiskPath(["packages/core/src/config/extension-defaults.yaml"]), true);
  });
});

describe("resolveGateDispatchMode: risk-path and size-outcome floors (#1984)", () => {
  test("risk-path touch forces full_fanout even under the size cap", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["scripts/loop/check-size-budget.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "risk_path_touch");
  });

  test("a config-source touch fails closed even when classify rules turn code into docs", () => {
    const config = lightConfig();
    config.classify = { paths: [{ pattern: "src/**", kind: "docs" }] };
    const facts = { sizeOutcome: { outcome: "pass", wholeLogicLoc: 0, tierLogicLoc: { t1: 0 } } };
    const hit = resolveGateDispatchMode(config, "preApproval", { ...facts, changedFiles: [".devloops", "src/a.mjs", "src/b.mjs", "src/c.mjs"] });
    assert.equal(hit.mode, "full_fanout");
    assert.equal(hit.reason, "config_source_touch");
    const miss = resolveGateDispatchMode(config, "preApproval", { ...facts, changedFiles: ["src/a.mjs"] });
    assert.equal(miss.mode, "inline");
  });

  test("missing changedFiles fails CLOSED to full_fanout (ambiguous, not trivial)", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "changed_files_unavailable");
  });

  test("missing sizeOutcome fails CLOSED to full_fanout (ambiguous, not trivial)", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_unavailable");
  });

  test("size-outcome escalate forces full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "escalate", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_escalate");
  });

  test("size-outcome block forces full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "block", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_block");
  });

  test("a nonzero T1-tier slice forces full_fanout even on an otherwise-passing outcome", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 5 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_t1");
  });

  test("malformed T1 evidence (missing tierLogicLoc) fails CLOSED to full_fanout instead of silently reading as T1-clean", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass" },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_unavailable");
  });

  test("malformed T1 evidence (non-numeric t1) fails CLOSED to full_fanout instead of silently reading as T1-clean", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: NaN } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "size_outcome_unavailable");
  });

  test("a passing, non-T1, non-risk-path diff under the size cap stays inline", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "inline");
    assert.equal(result.reason, "under_threshold");
  });

  test("no supplied waiver/flag can lower the risk-path floor — hasFullLabel:false + trivial size + risk path still forces full_fanout", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["scripts/github/detect-checkpoint-evidence.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
      hasFullLabel: false,
      inlineFindingSeverities: [],
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "risk_path_touch");
  });

  test("over-cap short-circuits before the new floors are even consulted (no I/O needed on a definitely-full-fanout diff)", () => {
    const result = resolveGateDispatchMode(lightConfig(), "preApproval", {
      sizeOutcome: { wholeLogicLoc: 999 },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "over_threshold");
  });

  test("repo config additive riskPaths cannot be used to WEAKEN the floor (only ever adds, never removes shipped globs)", () => {
    const config = lightConfig({ riskPaths: [] });
    const result = resolveGateDispatchMode(config, "preApproval", {
      changedFiles: ["scripts/loop/check-adr-tripwire.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.mode, "full_fanout");
    assert.equal(result.reason, "risk_path_touch");
  });
});

describe("isSizeOutcomeT1Clean (GATE-EXEC-PROPORTIONALITY): the ONE shared size-outcome T1-clean predicate", () => {
  test("pass + finite/non-negative/numeric T1 === 0 is clean", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } }), true);
  });

  test("missing sizeOutcome fails CLOSED (not clean)", () => {
    assert.equal(isSizeOutcomeT1Clean(null), false);
    assert.equal(isSizeOutcomeT1Clean(undefined), false);
  });

  test("non-pass outcome fails CLOSED (not clean)", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "escalate", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } }), false);
  });

  test("missing/partial tierLogicLoc fails CLOSED (not clean), never silently reads as T1-clean", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass" }), false);
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: {} }), false);
  });

  test("non-finite (NaN) T1 fails CLOSED (not clean)", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: NaN } }), false);
  });

  test("non-numeric T1 fails CLOSED (not clean) — no truthiness coercion", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: "0" } }), false);
  });

  test("negative T1 fails CLOSED (not clean)", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: -1 } }), false);
  });

  test("positive T1 is not clean (nonzero T1-tier slice)", () => {
    assert.equal(isSizeOutcomeT1Clean({ outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 5 } }), false);
  });

  test("resolveGateDispatchMode delegates to this same predicate: a clean T1 stays inline, a dirty one full-fans-out", () => {
    const cleanResult = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(cleanResult.mode, "inline");
    const dirtyResult = resolveGateDispatchMode(lightConfig(), "preApproval", {
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 5 } },
    });
    assert.equal(dirtyResult.mode, "full_fanout");
    assert.equal(dirtyResult.reason, "size_outcome_t1");
  });
});

describe("resolveReviewProportionality (#1984 — gate-coordinator-owned deterministic plan)", () => {
  const preApprovalTierConfig = () => ({
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
    gates: {
      preApproval: {
        angles: [
          { name: "yagni", mandatory: true },
          { name: "contradiction-lens", mandatory: true },
          "correctness",
          "renderer-security",
          "link-check",
        ],
        tiers: [{ name: "docs", match: { kinds: ["docs"], maxLines: 300 }, angles: ["link-check"] }],
      },
    },
  });

  test("is pure: identical (diff-class, size, touched paths) facts always yield an identical plan", () => {
    const config = preApprovalTierConfig();
    const facts = {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    };
    const first = resolveReviewProportionality(config, "preApproval", facts);
    const second = resolveReviewProportionality(config, "preApproval", { ...facts, changedFiles: [...facts.changedFiles] });
    assert.deepStrictEqual(first, second);
  });

  test("config_source_touch pins the plan floor and refuses a lowered judge track", () => {
    const config = preApprovalTierConfig();
    config.classify = { paths: [{ pattern: "src/**", kind: "docs" }] };
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 4, linesChanged: 900 },
      changedFiles: [".devloops", "src/a.mjs", "src/b.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 0, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "config_source_touch");
    assert.equal(plan.floors.riskPath, true);
  });

  test("trivial micro-diff → inline, single combined reviewer covering mandatory angles", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "inline");
    assert.ok(plan.angles.includes("yagni"));
    assert.ok(plan.angles.includes("contradiction-lens"));
  });

  test("small non-risky diff outside the inline cap but matching a tier → full_fanout with a REDUCED angle set (still mandatory-complete)", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 5, linesChanged: 50 },
      changedFiles: ["docs/a.md", "docs/b.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 50, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "over_threshold");
    assert.deepStrictEqual(new Set(plan.angles), new Set(["link-check", "yagni", "contradiction-lens"]));
  });

  test("large/risky diff → full_fanout with a mandatory-complete best-effort subset", () => {
    const config = preApprovalTierConfig();
    const staticPool = resolveGateAngles(config, "preApproval");
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 20, linesChanged: 2000 },
      changedFiles: ["packages/core/src/loop/gate-fanin.mjs"],
      sizeOutcome: { outcome: "block", wholeLogicLoc: 1, tierLogicLoc: { t1: 50 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.deepStrictEqual(new Set(plan.angles), new Set(["yagni", "contradiction-lens", "renderer-security"]));
    assert.ok(plan.angles.length < staticPool.length);
  });

  test("floors report which one fired, for auditability", () => {
    const config = preApprovalTierConfig();
    const riskPlan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["scripts/loop/check-size-budget.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(riskPlan.floors.riskPath, true);
    assert.equal(riskPlan.floors.sizeCap, false);
    assert.equal(riskPlan.floors.ambiguity, false);

    const ambiguousPlan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
    });
    assert.equal(ambiguousPlan.floors.ambiguity, true);

    const sizeOutcomePlan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "escalate", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(sizeOutcomePlan.floors.sizeOutcome, true);
  });

  test("no flag/waiver can force inline over a fired floor — the composer has no such input", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["scripts/loop/check-size-budget.mjs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
      hasFullLabel: false,
    });
    assert.equal(plan.mode, "full_fanout");
  });

  test("a risk-path floor keeps full_fanout while preserving a matched tier's set", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      // Trivially small AND classifies as "docs" (matches the docs tier), but
      // also touches the risk-path denylist. The floor changes dispatch only.
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["docs/decisions/0001-example.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "risk_path_touch");
    assert.deepStrictEqual(new Set(plan.angles), new Set(["yagni", "contradiction-lens", "link-check"]));
  });

  test("a size-outcome floor keeps full_fanout while preserving a matched tier's set", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["docs/guide.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 5 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "size_outcome_t1");
    assert.deepStrictEqual(new Set(plan.angles), new Set(["yagni", "contradiction-lens", "link-check"]));
  });

  test("over-cap alone (no other risk signal) still honors a matched tier's REDUCED set — pre-existing diff-class-tier behavior is unaffected", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 5, linesChanged: 50 },
      changedFiles: ["docs/a.md", "docs/b.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 50, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "over_threshold");
    assert.deepStrictEqual(new Set(plan.angles), new Set(["link-check", "yagni", "contradiction-lens"]));
  });

  test("an unclassifiable diff forces full_fanout with a mandatory-complete best-effort subset", () => {
    const config = preApprovalTierConfig();
    const staticPool = resolveGateAngles(config, "preApproval");
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      // An unrecognized binary/asset extension → classifyFile reports "unknown"
      // → resolveGateTier returns unclassifiable_file — resolveGateDispatchMode
      // alone has no classification awareness and would otherwise stay inline.
      changedFiles: ["assets/logo.bin"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(plan.mode, "full_fanout");
    assert.equal(plan.reason, "unclassifiable_diff");
    assert.equal(plan.floors.unclassifiable, true);
    assert.deepStrictEqual(new Set(plan.angles), new Set(["yagni", "contradiction-lens", "renderer-security"]));
    assert.ok(plan.angles.length < staticPool.length);
  });

  test("a no-tier-match config-source delta resolves to a mandatory-complete strict subset", () => {
    const config = preApprovalTierConfig();
    const staticPool = resolveGateAngles(config, "preApproval");
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 2 },
      changedFiles: [".devloops"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.deepStrictEqual(new Set(plan.angles), new Set(["yagni", "contradiction-lens", "renderer-security"]));
    assert.ok(plan.angles.length < staticPool.length);
  });

  test("no-tier best-effort selection honors a consumer angle's declared file kind", () => {
    const config = preApprovalTierConfig();
    config.gates.preApproval.angles.push({ name: "config-consumer", kinds: ["config"] });
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 2 },
      changedFiles: [".devloops"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.ok(plan.angles.includes("config-consumer"));
  });

  test("an empty best-effort selection falls back to the static pool", () => {
    const config = {
      version: 1,
      gates: { preApproval: { angles: ["kiss"] } },
    };
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["assets/blob.bin"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.deepEqual(plan.angles, ["kiss"]);
  });

  test("an empty dynamic selection for a degenerate pool falls back to the pool (resolver agrees with the composer)", async () => {
    // Degenerate but LEGAL pool: no mandatory angle and no always-include
    // angle, so a dynamic pass over an unclassifiable diff can prune every
    // candidate. The resolver must never resolve zero angles — it falls back to
    // the static pool, exactly like the composer above (and like the pre-#2361
    // behaviour), so the two callers agree for the identical input instead of
    // one returning [] (which makes write-gate-context.mjs refuse to write the
    // bundle for a gate whose angle set genuinely IS configured).
    const config = { version: 1, gates: { draft: { angles: ["kiss"] } } };
    const diff = { nameStatusOutput: "M\tassets/blob.bin" };
    const result = await resolveGateAnglesDynamic(config, "draft", { diff });
    assert.notDeepEqual(result.recommendedAngles, [], "must not resolve zero angles");
    assert.deepEqual(result.recommendedAngles, ["kiss"]);
    // Whole pool selected → nothing is skipped and no skip reason is invented.
    assert.deepEqual(result.skippedAngles, []);
    assert.deepEqual(result.reasons, {});

    const plan = resolveReviewProportionality(config, "draft", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["assets/blob.bin"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.deepEqual(plan.angles, ["kiss"]);
    assert.deepEqual(result.recommendedAngles, plan.angles, "resolver and composer must agree");
  });

  test("dynamic.subtractive:false restores the full static pool for a no-tier diff (composer agrees with the resolver)", () => {
    // The documented opt-out (config.mjs schema describe: "set false to restore
    // the full static angle pool") must hold for the composer too, not just
    // resolveGateAnglesDynamic — both callers share one selection contract.
    const config = {
      version: 1,
      gates: {
        preApproval: {
          dynamic: { subtractive: false },
          angles: [
            { name: "yagni", mandatory: true },
            "correctness", "renderer-security", "link-check", "docs",
          ],
        },
      },
    };
    const staticPool = resolveGateAngles(config, "preApproval");
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 2 },
      changedFiles: [".devloops"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.ok(staticPool.length > 1, "precondition: pool has optional angles to drop");
    assert.deepStrictEqual(new Set(plan.angles), new Set(staticPool));
  });

  test("a gate with no configured angles preserves the null skill-default sentinel", () => {
    const plan = resolveReviewProportionality({ version: 1 }, "preApproval", {});
    assert.equal(plan.angles, null);
    assert.deepEqual(plan.groups, []);
  });

  test("malformed changedFiles entries do not throw from best-effort classification", () => {
    const config = preApprovalTierConfig();
    assert.doesNotThrow(() => resolveReviewProportionality(config, "preApproval", {
      changedFiles: [null, 42, {}, ""],
    }));
  });

  test("a gate:full label still forces the full configured pool (ADR 0048 escape hatch, unchanged)", () => {
    const config = preApprovalTierConfig();
    const staticPool = resolveGateAngles(config, "preApproval");
    // The same trivially small docs diff that matches the docs tier above, and
    // even a risky one: gate:full must not be narrowed by best-effort selection.
    for (const changedFiles of [["docs/guide.md"], ["docs/decisions/0001-example.md"], ["packages/core/src/loop/gate-fanin.mjs"]]) {
      const plan = resolveReviewProportionality(config, "preApproval", {
        scope: { filesChanged: 1, linesChanged: 1 },
        changedFiles,
        sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
        hasFullLabel: true,
      });
      assert.deepStrictEqual(new Set(plan.angles), new Set(staticPool), JSON.stringify(changedFiles));
    }
  });

  test("the plan carries grouping (angle set + execution mode + grouping, per GATE-EXEC-PROPORTIONALITY)", () => {
    const config = preApprovalTierConfig();
    const plan = resolveReviewProportionality(config, "preApproval", {
      scope: { filesChanged: 1, linesChanged: 1 },
      changedFiles: ["README.md"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.ok(Array.isArray(plan.groups));
    const grouped = new Set(plan.groups.flatMap((g) => g.angles));
    assert.deepStrictEqual(grouped, new Set(plan.angles));
  });
});

// ── Grouped fan-out dispatch (AC6) ────────────────────────────────────────

function fanoutConfig(groups) {
  return { version: 1, gates: { fanout: { mode: "grouped", groups } } };
}

test("resolveFanoutGroups: grouped default batches resolved angles onto their configured group", () => {
  const config = fanoutConfig([
    { name: "docs-surface", angles: ["docs", "link-check"] },
  ]);
  const result = resolveFanoutGroups(config, "draft", ["docs", "link-check", "correctness"]);
  assert.deepEqual(result, [
    { name: "docs-surface", angles: ["docs", "link-check"] },
    { name: "correctness", angles: ["correctness"] },
  ]);
});

test("resolveFanoutGroups: an ungrouped angle colliding with an emitted group name gets a disambiguated unit name", () => {
  const config = fanoutConfig([{ name: "docs", angles: ["link-check"] }]);
  const result = resolveFanoutGroups(config, "draft", ["link-check", "docs"]);
  assert.deepEqual(result, [
    { name: "docs", angles: ["link-check"] },
    { name: "angle:docs", angles: ["docs"] },
  ]);
  assert.equal(new Set(result.map((g) => g.name)).size, result.length);
});

test("resolveFanoutGroups: an angle not covered by any group forms an implicit singleton group", () => {
  const config = fanoutConfig([{ name: "docs-surface", angles: ["docs"] }]);
  const result = resolveFanoutGroups(config, "draft", ["scope"]);
  assert.deepEqual(result, [{ name: "scope", angles: ["scope"] }]);
});

test("resolveFanoutGroups: a configured group with none of its angles resolved is dropped", () => {
  const config = fanoutConfig([
    { name: "docs-surface", angles: ["docs", "link-check"] },
    { name: "process", angles: ["scope", "pr-description"] },
  ]);
  const result = resolveFanoutGroups(config, "draft", ["scope"]);
  assert.deepEqual(result, [{ name: "process", angles: ["scope"] }]);
});

test("resolveFanoutGroups: mode per-angle opts into one group per angle regardless of the grouping table", () => {
  const config = {
    version: 1,
    gates: { fanout: { mode: "per-angle", groups: [{ name: "docs-surface", angles: ["docs", "link-check"] }] } },
  };
  const result = resolveFanoutGroups(config, "draft", ["docs", "link-check"]);
  assert.deepEqual(result, [
    { name: "docs", angles: ["docs"] },
    { name: "link-check", angles: ["link-check"] },
  ]);
});

test("resolveFanoutGroups: gate:full no longer restores per-angle — dispatches grouped (ADR 0047 superseded by 0048, #1601)", () => {
  const config = fanoutConfig([{ name: "docs-surface", angles: ["docs", "link-check"] }]);
  const result = resolveFanoutGroups(config, "draft", ["docs", "link-check"], { fullLabel: true });
  // gate:full forces the full angle set UPSTREAM (resolveGateTier); dispatch
  // shape is GROUPED here — the configured group wins, no per-angle restoration.
  assert.deepEqual(result, [
    { name: "docs-surface", angles: ["docs", "link-check"] },
  ]);
});

test("resolveFanoutGroups: gate:full dispatches grouped with auto-chunked leftovers (#1601)", () => {
  // gate:full + no configured groups: the full angle set is auto-chunked into
  // units of ≤ maxAnglesPerGroup (default 5) — NOT per-angle singletons.
  const result = resolveFanoutGroups({ version: 1 }, "draft", ["a", "b", "c", "d", "e", "f"], { fullLabel: true });
  assert.deepEqual(result, [
    { name: "group:a+b+c+d+e", angles: ["a", "b", "c", "d", "e"] },
    { name: "f", angles: ["f"] },
  ]);
});

test("resolveFanoutGroups: absent gates.fanout config auto-chunks ungrouped angles into ≤maxAnglesPerGroup units (default 5, #1601)", () => {
  const result = resolveFanoutGroups({ version: 1 }, "draft", ["scope", "docs"]);
  // No configured groups → both angles are leftovers, chunked into one unit of 2 (≤5).
  assert.deepEqual(result, [
    { name: "group:scope+docs", angles: ["scope", "docs"] },
  ]);
});

test("resolveFanoutGroups: duplicate resolvedAngles entries dedupe before auto-chunking (#1601)", () => {
  const result = resolveFanoutGroups({ version: 1 }, "draft", ["docs", "docs", "scope"]);
  // dedupe → ["docs", "scope"], then auto-chunked into one unit (≤5).
  assert.deepEqual(result, [
    { name: "group:docs+scope", angles: ["docs", "scope"] },
  ]);
});

test("resolveFanoutGroups: maxAnglesPerGroup chunks leftovers into units of ≤N (#1601 determinism)", () => {
  const config = { version: 1, gates: { fanout: { maxAnglesPerGroup: 2 } } };
  // 5 leftover angles, N=2 → 3 units [a,b],[c,d],[e]. Deterministic order, stable names.
  assert.deepEqual(resolveFanoutGroups(config, "draft", ["a", "b", "c", "d", "e"]), [
    { name: "group:a+b", angles: ["a", "b"] },
    { name: "group:c+d", angles: ["c", "d"] },
    { name: "e", angles: ["e"] },
  ]);
});

test("resolveFanoutGroups: maxAnglesPerGroup: 1 and mode: per-angle both yield singletons with NO configured groups (#1601)", () => {
  // With no configured groups, both produce one singleton unit per angle.
  const n1 = resolveFanoutGroups({ version: 1, gates: { fanout: { maxAnglesPerGroup: 1 } } }, "draft", ["scope", "docs"]);
  const pa = resolveFanoutGroups({ version: 1, gates: { fanout: { mode: "per-angle" } } }, "draft", ["scope", "docs"]);
  assert.deepEqual(n1, [
    { name: "scope", angles: ["scope"] },
    { name: "docs", angles: ["docs"] },
  ]);
  assert.deepEqual(pa, [
    { name: "scope", angles: ["scope"] },
    { name: "docs", angles: ["docs"] },
  ]);
});

test("resolveFanoutGroups: per-angle and maxAnglesPerGroup: 1 DIVERGE when a configured multi-angle group matches (#1601 — not exact equivalents)", () => {
  // per-angle bypasses configured groups (pure singletons); N=1 honors configured
  // groups (matched first, never split) then singletons the leftovers. They are
  // NOT equivalent when a configured multi-angle group matches a resolved angle.
  const groups = [{ name: "docs-surface", angles: ["docs", "link-check"] }];
  const pa = resolveFanoutGroups({ version: 1, gates: { fanout: { mode: "per-angle", groups } } }, "draft", ["docs", "link-check", "scope"]);
  const n1 = resolveFanoutGroups({ version: 1, gates: { fanout: { maxAnglesPerGroup: 1, groups } } }, "draft", ["docs", "link-check", "scope"]);
  // per-angle: 3 singletons (configured group bypassed).
  assert.deepEqual(pa.map((g) => g.angles.length), [1, 1, 1]);
  // N=1: configured group intact (2 angles, 1 unit) + leftover singleton.
  assert.deepEqual(n1, [
    { name: "docs-surface", angles: ["docs", "link-check"] },
    { name: "scope", angles: ["scope"] },
  ]);
});

test("resolveFanoutGroups: configured groups matched first, never split by maxAnglesPerGroup (#1601)", () => {
  // A configured group of 4 angles stays ONE unit even when N=2 (the knob only
  // chunks the leftover ungrouped pool).
  const config = { version: 1, gates: { fanout: { maxAnglesPerGroup: 2, groups: [{ name: "big", angles: ["a", "b", "c", "d"] }] } } };
  const result = resolveFanoutGroups(config, "draft", ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(result, [
    { name: "big", angles: ["a", "b", "c", "d"] },
    { name: "group:e+f", angles: ["e", "f"] },
  ]);
});

test("resolveFanoutGroups: an angle named in two configured groups is claimed by the first (first-group-wins dedup)", () => {
  const config = fanoutConfig([
    { name: "g1", angles: ["docs", "a"] },
    { name: "g2", angles: ["docs", "b"] },
  ]);
  const result = resolveFanoutGroups(config, "draft", ["docs", "a", "b"]);
  assert.deepEqual(result, [
    { name: "g1", angles: ["docs", "a"] },
    { name: "g2", angles: ["b"] },
  ]);
});

test("resolveFanoutGroups: non-array/undefined resolvedAngles resolves to []", () => {
  assert.deepEqual(resolveFanoutGroups({ version: 1 }, "draft", undefined), []);
  assert.deepEqual(resolveFanoutGroups({ version: 1 }, "draft", "not-an-array"), []);
  assert.deepEqual(resolveFanoutGroups({ version: 1 }, "draft", null), []);
});

test("resolveFanoutGroups: empty resolvedAngles resolves to []", () => {
  const config = fanoutConfig([{ name: "docs-surface", angles: ["docs"] }]);
  assert.deepEqual(resolveFanoutGroups(config, "draft", []), []);
});

test("resolveFanoutGroups is defensive against a malformed gates.fanout.groups entry (never zod-validated — a hand-built config, or the raw merged object loadDevLoopConfig returns on ANY validation failure)", () => {
  const angles = ["docs", "scope"];
  // A null entry (e.g. an empty YAML list item) is skipped; "scope" is the sole leftover → singleton.
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: [{ name: "g", angles: ["docs"] }, null] } } }, "draft", angles),
    [{ name: "g", angles: ["docs"] }, { name: "scope", angles: ["scope"] }],
  );
  // A scalar `angles` (YAML string instead of a list) is treated as empty, dropping the group;
  // both angles fall through to the leftover auto-chunk pool (≤5 → one unit).
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: [{ name: "g", angles: "docs" }] } } }, "draft", angles),
    [{ name: "group:docs+scope", angles: ["docs", "scope"] }],
  );
  // A missing/blank `name` drops the group; its angles fall through to the auto-chunk pool.
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: [{ angles: ["docs"] }] } } }, "draft", angles),
    [{ name: "group:docs+scope", angles: ["docs", "scope"] }],
  );
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: [{ name: "  ", angles: ["docs"] }] } } }, "draft", angles),
    [{ name: "group:docs+scope", angles: ["docs", "scope"] }],
  );
  // A non-array `groups` resolves as if no groups were configured.
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: "not-an-array" } } }, "draft", angles),
    [{ name: "group:docs+scope", angles: ["docs", "scope"] }],
  );
  // Two groups sharing a name: the second is dropped, "scope" is the sole leftover → singleton.
  assert.deepEqual(
    resolveFanoutGroups({ gates: { fanout: { groups: [{ name: "g", angles: ["docs"] }, { name: "g", angles: ["scope"] }] } } }, "draft", angles),
    [{ name: "g", angles: ["docs"] }, { name: "scope", angles: ["scope"] }],
  );
});

test("resolveFanoutGroups: the shipped default groups the preApproval design-quality + finalization angles so a grouped round yields fewer dispatch units than angles", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-preapproval-groups-"));
  try {
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { config } = await loadDevLoopConfig({ repoRoot: tmpDir });
    // Validate under the SHIPPED default (mode: grouped, maxAnglesPerGroup: 5), not a hand-built config.
    assert.equal(config.gates.fanout.mode, "grouped");
    assert.equal(config.gates.fanout.maxAnglesPerGroup, 5);

    const preApprovalAngles = config.gates.preApproval.angles.map((a) => (typeof a === "string" ? a : a.name));
    const units = resolveFanoutGroups(config, "preApproval", preApprovalAngles);

    // The design-quality set collapses to configured reviewer-identity groups
    // instead of scattering across arbitrary auto-chunked leftover units.
    const designSet = ["dry", "kiss", "yagni", "srp", "soc", "deep", "ocp", "lsp", "isp", "dip"];
    const designUnits = units.filter((u) => u.angles.some((a) => designSet.includes(a)));
    const designAngleCount = designSet.filter((a) => preApprovalAngles.includes(a)).length;
    assert.ok(
      designUnits.length < designAngleCount,
      `expected fewer dispatch units (${designUnits.length}) than design angles (${designAngleCount})`,
    );
    // Every design angle is claimed by a named configured group, none left to auto-chunk.
    assert.ok(designUnits.every((u) => u.name === "design-simplicity" || u.name === "design-solid"));
    assert.deepEqual(
      units.find((u) => u.name === "design-simplicity")?.angles,
      ["kiss", "deep"],
    );
    assert.deepEqual(
      units.find((u) => u.name === "design-solid")?.angles,
      ["srp", "soc", "ocp", "lsp", "isp", "dip"],
    );
    assert.deepEqual(
      units.find((u) => u.name === "finalization")?.angles,
      ["correctness-final", "ui-validation"],
    );
    // contradiction-lens is intentionally NOT in a configured group (it is also
    // a draft-gate angle, so grouping it globally would leak into the draft
    // gate); it resolves into an auto-chunked leftover unit here, which it may
    // share with holistic and other leftover angles.
    const contradictionUnit = units.find((u) => u.angles.includes("contradiction-lens"));
    assert.match(contradictionUnit?.name ?? "", /^group:/);
    assert.ok(contradictionUnit.angles.length <= 5);
    // Whole round: fewer dispatch units than resolved angles.
    assert.ok(units.length < preApprovalAngles.length);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

describe("shipped gates.fanout.sizeTiers default and consumer overrides (issue 3784)", () => {
  const loadWith = async (devloops) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-size-tiers-"));
    try {
      if (devloops !== null) await writeFile(path.join(tmpDir, ".devloops"), devloops);
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      return await loadDevLoopConfig({ repoRoot: tmpDir });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  };

  test("a consumer with no gates.fanout keys inherits the one shipped tier", async () => {
    const { config, errors } = await loadWith(null);
    assert.deepEqual(errors, []);
    assert.deepEqual(config.gates.fanout.sizeTiers, [{ maxWholeLogicLoc: 2000, maxAnglesPerUnit: 10 }]);
  });

  test("mode: per-angle loads under the shipped tier and resolves per_angle_mode", async () => {
    const { config, errors } = await loadWith("version: 1\ngates:\n  fanout:\n    mode: per-angle\n");
    assert.deepEqual(errors, []);
    assert.equal(config.gates.fanout.mode, "per-angle");
    assert.equal(config.gates.fanout.sizeTiers.length, 1);
    const { resolveFanoutSizeTier } = await import("../src/config/config.mjs");
    assert.equal(resolveFanoutSizeTier(config, "draft", { sizeOutcome: { outcome: "pass", wholeLogicLoc: 10 }, changedFiles: ["docs/a.md"] }).reason, "per_angle_mode");
  });

  test("sizeTiers: [] loads, replaces the shipped tier and resolves size_tiers_unconfigured", async () => {
    const { config, errors } = await loadWith("version: 1\ngates:\n  fanout:\n    sizeTiers: []\n");
    assert.deepEqual(errors, []);
    assert.deepEqual(config.gates.fanout.sizeTiers, []);
    const { resolveFanoutSizeTier } = await import("../src/config/config.mjs");
    assert.equal(resolveFanoutSizeTier(config, "draft", { sizeOutcome: { outcome: "pass", wholeLogicLoc: 10 }, changedFiles: ["docs/a.md"] }).reason, "size_tiers_unconfigured");
  });

  test("a consumer preApproval entry that names dry or yagni keeps the angle", async () => {
    const { config, errors } = await loadWith("version: 1\ngates:\n  preApproval:\n    angles:\n      - name: yagni\n        persona: review\n        prompt: keep yagni\n      - name: dry\n        persona: review\n        prompt: keep dry\n");
    assert.deepEqual(errors, []);
    const { resolveGateAngles } = await import("../src/config/config.mjs");
    const angles = resolveGateAngles(config, "preApproval");
    assert.ok(angles.includes("yagni") && angles.includes("dry"));
  });
});

test("resolveMaxAnglesPerGroup / resolveFanoutMaxConcurrent: defaults + config override + defensive fallback (#1601)", () => {
  assert.equal(resolveMaxAnglesPerGroup({ version: 1 }), 5);
  assert.equal(DEFAULT_MAX_ANGLES_PER_GROUP, 5);
  assert.equal(resolveFanoutMaxConcurrent({ version: 1 }), 5);
  assert.equal(DEFAULT_FANOUT_MAX_CONCURRENT, 5);
  assert.equal(resolveMaxAnglesPerGroup({ gates: { fanout: { maxAnglesPerGroup: 3 } } }), 3);
  assert.equal(resolveFanoutMaxConcurrent({ gates: { fanout: { maxConcurrent: 2 } } }), 2);
  // Defensive: non-integer / sub-1 fall back to defaults.
  assert.equal(resolveMaxAnglesPerGroup({ gates: { fanout: { maxAnglesPerGroup: 0 } } }), 5);
  assert.equal(resolveMaxAnglesPerGroup({ gates: { fanout: { maxAnglesPerGroup: -2 } } }), 5);
  assert.equal(resolveMaxAnglesPerGroup({ gates: { fanout: { maxAnglesPerGroup: 1.5 } } }), 5);
  assert.equal(resolveMaxAnglesPerGroup({ gates: { fanout: { maxAnglesPerGroup: "5" } } }), 5);
  assert.equal(resolveFanoutMaxConcurrent({ gates: { fanout: { maxConcurrent: 0 } } }), 5);
  assert.equal(resolveFanoutMaxConcurrent({ gates: { fanout: { maxConcurrent: "4" } } }), 5);
});

test("resolveFanoutSequential / resolveFanoutEffectiveConcurrency: serial bound (#1726) with a cross-harness-safe default", () => {
  // Shipped default is false → other harnesses/repos keep maxConcurrent behavior (no regression).
  assert.equal(resolveFanoutSequential({ version: 1 }), false);
  // Pin env to {} so these assertions stay deterministic regardless of the ambient harness
  // (resolveFanoutEffectiveConcurrency defaults env to process.env; the Claude-harness clamp is
  // exercised explicitly, with { CLAUDECODE: "1" }, in the #1971 block below).
  assert.equal(resolveFanoutEffectiveConcurrency({ version: 1 }, {}), 5);
  // Effective concurrency follows maxConcurrent when not sequential.
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 2 } } }, {}), 2);
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { sequential: false, maxConcurrent: 3 } } }, {}), 3);
  // sequential forces one unit per wave regardless of maxConcurrent.
  assert.equal(resolveFanoutSequential({ gates: { fanout: { sequential: true } } }), true);
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { sequential: true } } }, {}), 1);
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { sequential: true, maxConcurrent: 8 } } }, {}), 1);
  // A non-boolean truthy value is NOT honored (strict === true).
  assert.equal(resolveFanoutSequential({ gates: { fanout: { sequential: "yes" } } }), false);
});

test("resolveFanoutEffectiveConcurrency: Claude-harness-scoped concurrency clamp (#1971, raised to 4 by #2366, to 5 by #2414)", () => {
  assert.equal(CLAUDE_MAX_EFFECTIVE_CONCURRENT, 5);
  // The Pi-runtime-injected run-id alias (no CLAUDECODE): the one RUN_ID_MARKERS entry that
  // is not the neutral var. Selected by name, not index, and built from RUN_ID_MARKERS (not a
  // literal token here) so this file stays outside the harness-adapter allowlist
  // (test/contracts/cli-harness-agnostic.test.mjs).
  const piMarker = RUN_ID_MARKERS.find((m) => m !== NEUTRAL_RUN_ID_VAR);
  assert.ok(piMarker);
  const piEnv = { [piMarker]: "pi-run-1" };
  // 1. Claude harness, default config → clamped to 5 (== the shipped default; min(5, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ version: 1 }, { CLAUDECODE: "1" }), 5);
  // 2. Claude harness, this repo's .devloops maxConcurrent: 5 → stays 5 (min(5, 5)); the clamp is a no-op.
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 5 } } }, { CLAUDECODE: "1" }), 5);
  // 2b. Claude harness, maxConcurrent: 3 → stays 3 (min(3, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 3 } } }, { CLAUDECODE: "1" }), 3);
  // 3. Claude harness, maxConcurrent: 1 → stays 1 (min(1, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 1 } } }, { CLAUDECODE: "1" }), 1);
  // 4. Claude harness, maxConcurrent: 2 → stays 2 (min(2, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 2 } } }, { CLAUDECODE: "1" }), 2);
  // 5. Claude harness, maxConcurrent: 8 → clamped to 5 (min(8, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 8 } } }, { CLAUDECODE: "1" }), 5);
  // 5b. Sweep the clamp boundary: configured value resolves unchanged under the Pi env and
  // under {}, and to Math.min(m, 5) under Claude — for m at, below, and above the cap.
  for (const m of [2, 3, 4, 5, 8]) {
    const config = { gates: { fanout: { maxConcurrent: m } } };
    assert.equal(resolveFanoutEffectiveConcurrency(config, piEnv), m);
    assert.equal(resolveFanoutEffectiveConcurrency(config, {}), m);
    assert.equal(resolveFanoutEffectiveConcurrency(config, { CLAUDECODE: "1" }), Math.min(m, 5));
  }
  // 5c. maxConcurrent: 0 (the resolver's defensive fallback to the shipped default 5) still
  // resolves to 5 under Claude (min(5, 5)).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 0 } } }, { CLAUDECODE: "1" }), 5);
  // 6. Claude harness, sequential: true → stays 1 (sequential already forces one unit per wave).
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { sequential: true } } }, { CLAUDECODE: "1" }), 1);
  // 7. Pi harness → returns the configured value unchanged.
  assert.equal(resolveFanoutEffectiveConcurrency({ version: 1 }, piEnv), 5);
  assert.equal(
    resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 8 } } }, piEnv),
    8,
  );
  // 8. Unknown/no-marker env → returns the configured value unchanged (cross-harness non-regression).
  assert.equal(resolveFanoutEffectiveConcurrency({ version: 1 }, {}), 5);
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 3 } } }, { CLAUDECODE: "0" }), 3);
  assert.equal(resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 8 } } }, {}), 8);
  // 9. No env passed on a non-Claude process → unchanged base value.
  const originalClaudecode = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
  try {
    assert.equal(resolveFanoutEffectiveConcurrency({ version: 1 }), 5);
  } finally {
    if (originalClaudecode === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = originalClaudecode;
  }
});

test("backoffMaxConcurrent: halves the Claude-clamped concurrency of 5 to 2 (#2366, #2414)", () => {
  const effective = resolveFanoutEffectiveConcurrency({ gates: { fanout: { maxConcurrent: 8 } } }, { CLAUDECODE: "1" });
  assert.equal(effective, 5);
  assert.equal(backoffMaxConcurrent(effective), 2);
});

test("gates.fanout.groups schema validation: duplicate group names are rejected", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-fanout-dup-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  fanout:",
        "    groups:",
        "      - name: dup",
        "        angles: [a]",
        "      - name: dup",
        "        angles: [b]",
        "",
      ].join("\n"),
    );
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.ok(errors.length > 0);
    assert.match(errors.map((e) => e.message).join("\n"), /duplicate gates\.fanout\.groups name/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Copilot review (PR #2450): `isPackedUnitName` infers a synthetic packed bin
// from the name shape alone, so a configured group named in that reserved
// namespace would silently get packed-bin scope semantics and could collide
// with a generated packed identity. Config validation reserves the namespace.
test("gates.fanout.groups schema validation: a name in the reserved packed-bin namespace is rejected", async () => {
  const packedName = `packed:sha256:${"0123456789abcdef".repeat(4)}`;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-fanout-packed-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  fanout:",
        "    groups:",
        `      - name: ${JSON.stringify(packedName)}`,
        "        angles: [holistic]",
        "",
      ].join("\n"),
    );
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.ok(errors.length > 0);
    assert.match(
      errors.map((e) => e.message).join("\n"),
      /reserved packed-bin namespace packed:sha256:<64 lowercase hex>/,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("gates.fanout.groups schema validation: an ordinary group name still parses", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-fanout-ok-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  fanout:",
        "    groups:",
        "      - name: docs-surface",
        "        angles: [holistic]",
        "",
      ].join("\n"),
    );
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const { config, errors } = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.equal(config.gates.fanout.groups[0].name, "docs-surface");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AC3 (#1572) — per-angle scoped briefings: gates.<gate>.angles[].scope +
// resolveGateAngleScope
// ============================================================================

test("GateAngleEntry schema accepts a valid scope value on an angle entry", () => {
  const result = DevLoopConfigSchema.safeParse({
    version: 1,
    gates: { draft: { angles: [{ name: "docs", scope: "docs-only" }] } },
  });
  assert.equal(result.success, true);
});

test("GateAngleEntry schema rejects an unknown scope value", () => {
  const result = DevLoopConfigSchema.safeParse({
    version: 1,
    gates: { draft: { angles: [{ name: "docs", scope: "everything" }] } },
  });
  assert.equal(result.success, false);
});

test("resolveGateAngleScope: a configured angle scope resolves verbatim", () => {
  const config = { gates: { draft: { angles: [{ name: "link-check", scope: "docs-only" }] } } };
  assert.equal(resolveGateAngleScope(config, "draft", "link-check"), "docs-only");
});

test("resolveGateAngleScope: an angle with no scope field defaults to full", () => {
  const config = { gates: { draft: { angles: [{ name: "scope" }] } } };
  assert.equal(resolveGateAngleScope(config, "draft", "scope"), "full");
});

test("resolveGateAngleScope: an angle absent from the gate's configured angles fails open to full", () => {
  const config = { gates: { draft: { angles: [{ name: "docs", scope: "docs-only" }] } } };
  assert.equal(resolveGateAngleScope(config, "draft", "unconfigured-angle"), "full");
});

test("resolveGateAngleScope: an unknown/malformed scope value is dropped at normalization and fails open to full (hand-built, never-zod-validated config)", () => {
  const config = { gates: { draft: { angles: [{ name: "docs", scope: "everything" }] } } };
  assert.equal(resolveGateAngleScope(config, "draft", "docs"), "full");
});

test("resolveGateAngleScope: a disabled entry's scope is never returned (mirrors findAngleEntry's enabled:false exclusion)", () => {
  const config = { gates: { draft: { angles: [{ name: "docs", scope: "docs-only", enabled: false }] } } };
  assert.equal(resolveGateAngleScope(config, "draft", "docs"), "full");
});

test("resolveGateAngleScope: scope is looked up on the NAMED gate only, unlike findAngleEntry's cross-gate search", () => {
  const config = {
    gates: {
      draft: { angles: [{ name: "docs" }] },
      preApproval: { angles: [{ name: "docs", scope: "docs-only" }] },
    },
  };
  assert.equal(resolveGateAngleScope(config, "draft", "docs"), "full");
  assert.equal(resolveGateAngleScope(config, "preApproval", "docs"), "docs-only");
});

// ── Light mode eligibility ───────────────────────────────────────────────

test("detectChangeScope eligible: 2 files, 50 lines ≤ 3/200", async () => {
  const { isEligibleForLightMode } = await import(
    "../../../scripts/loop/detect-change-scope.mjs"
  );
  assert.equal(
    isEligibleForLightMode(
      { filesChanged: 2, linesChanged: 50 },
      { maxFiles: 3, maxLines: 200 }
    ),
    true
  );
});

test("detectChangeScope not eligible: 4 files, 50 lines (files > 3)", async () => {
  const { isEligibleForLightMode } = await import(
    "../../../scripts/loop/detect-change-scope.mjs"
  );
  assert.equal(
    isEligibleForLightMode(
      { filesChanged: 4, linesChanged: 50 },
      { maxFiles: 3, maxLines: 200 }
    ),
    false
  );
});

test("detectChangeScope not eligible: 2 files, 250 lines (lines > 200)", async () => {
  const { isEligibleForLightMode } = await import(
    "../../../scripts/loop/detect-change-scope.mjs"
  );
  assert.equal(
    isEligibleForLightMode(
      { filesChanged: 2, linesChanged: 250 },
      { maxFiles: 3, maxLines: 200 }
    ),
    false
  );
});

test("detectChangeScope eligible at boundary: exactly 3 files, 200 lines", async () => {
  const { isEligibleForLightMode } = await import(
    "../../../scripts/loop/detect-change-scope.mjs"
  );
  assert.equal(
    isEligibleForLightMode(
      { filesChanged: 3, linesChanged: 200 },
      { maxFiles: 3, maxLines: 200 }
    ),
    true
  );
});

test("detectChangeScope eligible with custom threshold: 5 files ≤ 5/300", async () => {
  const { isEligibleForLightMode } = await import(
    "../../../scripts/loop/detect-change-scope.mjs"
  );
  assert.equal(
    isEligibleForLightMode(
      { filesChanged: 5, linesChanged: 250 },
      { maxFiles: 5, maxLines: 300 }
    ),
    true
  );
});

// ── parseGitNumstat / SCOPE_COUNT_EXCLUDE_GLOBS ──────────────────────────

test("SCOPE_COUNT_EXCLUDE_GLOBS lists exactly the fragment and mirror globs and is frozen", () => {
  assert.deepEqual([...SCOPE_COUNT_EXCLUDE_GLOBS], ["changes/*.md", ".claude/skills/**", ".claude/agents/**", ".claude/commands/**"]);
  assert.equal(Object.isFrozen(SCOPE_COUNT_EXCLUDE_GLOBS), true);
  assert.equal(isScopeCountExcluded("changes\\2527-x.md"), false);
  assert.equal(isScopeCountExcluded(".claude\\skills\\x.mjs"), false);
  assert.equal(isScopeCountExcluded("changes/sub/x.md"), false);
});

test("GENERATED_MIRROR_GLOBS lists the three generated mirror trees and is frozen", () => {
  assert.deepEqual([...GENERATED_MIRROR_GLOBS], [".claude/skills/**", ".claude/agents/**", ".claude/commands/**"]);
  assert.equal(Object.isFrozen(GENERATED_MIRROR_GLOBS), true);
});

describe("gates.reviewDiff.excludeGlobs", () => {
  async function loadWith(gates) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-review-diff-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), JSON.stringify({ version: 1, gates }));
      return await loadDevLoopConfig({ repoRoot: tmpDir });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  test("a valid array of globs loads", async () => {
    const result = await loadWith({ reviewDiff: { excludeGlobs: [".claude/skills/**", "vendor/**"] } });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.config.gates.reviewDiff.excludeGlobs, [".claude/skills/**", "vendor/**"]);
  });

  test("a non-array value yields a validation error", async () => {
    const result = await loadWith({ reviewDiff: { excludeGlobs: ".claude/skills/**" } });
    assert.ok(result.errors.length > 0, "non-array excludeGlobs should error");
  });

  test("an empty-string entry yields a validation error", async () => {
    const result = await loadWith({ reviewDiff: { excludeGlobs: ["  "] } });
    assert.ok(result.errors.length > 0, "empty-string entry should error");
  });
});

describe("gates.contextExpansion", () => {
  async function loadWith(gates) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-context-expansion-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), JSON.stringify({ version: 1, gates }));
      return await loadDevLoopConfig({ repoRoot: tmpDir });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }

  test("ships maxFiles 6 and maxBytes 98304 by default", async () => {
    const result = await loadWith({});
    assert.deepEqual(result.errors, []);
    assert.equal(result.config.gates.contextExpansion.maxFiles, 6);
    assert.equal(result.config.gates.contextExpansion.maxBytes, 98304);
  });

  test("a repo overrides the caps", async () => {
    const result = await loadWith({ contextExpansion: { maxFiles: 2, maxBytes: 4096 } });
    assert.deepEqual(result.errors, []);
    assert.equal(result.config.gates.contextExpansion.maxFiles, 2);
    assert.equal(result.config.gates.contextExpansion.maxBytes, 4096);
  });

  test("a negative or non-integer cap yields a validation error", async () => {
    assert.ok((await loadWith({ contextExpansion: { maxFiles: -1 } })).errors.length > 0);
    assert.ok((await loadWith({ contextExpansion: { maxBytes: 1.5 } })).errors.length > 0);
  });
});

test("parseGitNumstat skips excluded paths, counts binaries as 0 lines, and fails closed on renames", async () => {
  const { parseGitNumstat } = await import("../../../scripts/loop/detect-change-scope.mjs");
  assert.deepEqual(parseGitNumstat(""), { filesChanged: 0, linesChanged: 0, rawFilesChanged: 0, rawLinesChanged: 0 });
  const out = [
    "3\t1\tsrc/a.mjs", "5\t0\tchanges/1-x.md", "-\t-\timg.png", "2\t0\t.claude/skills/s/SKILL.md",
    "4\t0\t", "src/b.mjs", "changes/2-y.md", // counted: old path not excluded
    "7\t0\t", "changes/3-z.md", "changes/4-z.md", // skipped: both excluded
  ].join("\0") + "\0";
  assert.deepEqual(parseGitNumstat(out), { filesChanged: 3, linesChanged: 8, rawFilesChanged: 6, rawLinesChanged: 22 });
});

// ============================================================================
// resolveGateAnglesDynamic tests
// ============================================================================

describe("resolveGateAnglesDynamic: SECURITY_SENSITIVE_SEAM threat-model override", () => {
  const config = {
    version: 1,
    gates: {
      draft: { angles: ["scope", "correctness", { name: "threat-model", enabled: false }, { name: "yagni", enabled: false }] },
    },
  };
  const seamDiff = {
    nameStatusOutput: "M\tscripts/x.mjs",
    diffOutput: "diff --git a/scripts/x.mjs b/scripts/x.mjs\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1 +1,2 @@\n a\n+spawn(cmd);\n",
  };
  const plainDiff = {
    nameStatusOutput: "M\tscripts/x.mjs",
    diffOutput: "diff --git a/scripts/x.mjs b/scripts/x.mjs\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1 +1,2 @@\n a\n+const b = 1;\n",
  };

  test("a seam diff keeps threat-model despite enabled:false and records an added entry", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: seamDiff });
    assert.ok(result.recommendedAngles.includes("threat-model"));
    assert.deepEqual(result.addedAngles, ["threat-model"]);
    assert.equal(result.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
    assert.ok(resolveGateAngleContract(config, "draft").pool.includes("threat-model"));
    const { rationaleFromResolver } = await import("../../../scripts/github/write-gate-context.mjs");
    assert.deepEqual(
      rationaleFromResolver(result).rationale.find((r) => r.angle === "threat-model"),
      { angle: "threat-model", action: "added", reason: "SECURITY_SENSITIVE_SEAM" },
    );
  });

  test("the static path (dynamic subtractive off) keeps threat-model on a seam diff", async () => {
    const staticConfig = { ...config, gates: { draft: { ...config.gates.draft, dynamic: { subtractive: false } } } };
    const result = await resolveGateAnglesDynamic(staticConfig, "draft", { diff: seamDiff });
    assert.ok(result.recommendedAngles.includes("threat-model"));
    assert.deepEqual(result.addedAngles, ["threat-model"]);
    const { rationaleFromResolver } = await import("../../../scripts/github/write-gate-context.mjs");
    assert.deepEqual(
      rationaleFromResolver(result).rationale.find((r) => r.angle === "threat-model"),
      { angle: "threat-model", action: "added", reason: "SECURITY_SENSITIVE_SEAM" },
    );
    const plain = await resolveGateAnglesDynamic(staticConfig, "draft", { diff: plainDiff });
    assert.ok(!plain.recommendedAngles.includes("threat-model"));
  });

  test("a code-kind tier match still runs threat-model on a seam diff", async () => {
    const tierConfig = {
      ...config,
      gates: { draft: { ...config.gates.draft, tiers: [{ name: "small-code", match: { kinds: ["code"], maxLines: 50 }, angles: ["correctness"] }] } },
    };
    const result = await resolveGateAnglesDynamic(tierConfig, "draft", { diff: seamDiff });
    assert.ok(result.recommendedAngles.includes("correctness"));
    assert.ok(result.recommendedAngles.includes("threat-model"));
    assert.deepEqual(result.addedAngles, ["threat-model"]);
    assert.equal(result.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
    const plain = await resolveGateAnglesDynamic(tierConfig, "draft", { diff: plainDiff });
    assert.ok(!plain.recommendedAngles.includes("threat-model"));
  });

  test("a degenerate pool on a seam diff resolves to the static pool plus threat-model, never threat-model alone", async () => {
    const degenerate = { version: 1, gates: { draft: { angles: ["kiss", { name: "threat-model", enabled: false }] } } };
    const result = await resolveGateAnglesDynamic(degenerate, "draft", { diff: seamDiff });
    assert.ok(result.recommendedAngles.includes("kiss"));
    assert.ok(result.recommendedAngles.includes("threat-model"));
  });

  test("preApproval without seamFirstRound does not add threat-model on a seam diff", async () => {
    const pre = { version: 1, gates: { preApproval: { angles: ["scope", { name: "threat-model", enabled: false }] } } };
    const result = await resolveGateAnglesDynamic(pre, "preApproval", { diff: seamDiff });
    assert.ok(!result.recommendedAngles.includes("threat-model"));
  });

  test("preApproval with no draft round at the head adds threat-model on a seam diff; after a draft round it does not", async () => {
    const pre = { version: 1, gates: { preApproval: { angles: ["scope", { name: "threat-model", enabled: false }] } } };
    const noDraft = await resolveGateAnglesDynamic(pre, "preApproval", { diff: seamDiff, seamFirstRound: true });
    assert.ok(noDraft.recommendedAngles.includes("threat-model"));
    assert.equal(noDraft.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
    const afterDraft = await resolveGateAnglesDynamic(pre, "preApproval", { diff: seamDiff, seamFirstRound: false });
    assert.ok(!afterDraft.recommendedAngles.includes("threat-model"));
  });

  test("with no draft round at the head the preApproval override fires on a pool that does not list threat-model", async () => {
    const pre = (angles) => ({ version: 1, gates: { preApproval: { angles } } });
    const disabled = pre(["scope", { name: "threat-model", enabled: false }]);
    const fired = await resolveGateAnglesDynamic(disabled, "preApproval", { diff: seamDiff, seamFirstRound: true });
    assert.ok(fired.recommendedAngles.includes("threat-model"));
    assert.ok(resolveGateAngleContract(disabled, "preApproval").pool.includes("threat-model"));
    // Shipped-style pool [scope]: threat-model is added as an added angle and is in the contract pool.
    const absent = pre(["scope"]);
    const added = await resolveGateAnglesDynamic(absent, "preApproval", { diff: seamDiff, seamFirstRound: true });
    assert.ok(added.recommendedAngles.includes("threat-model"));
    assert.deepEqual(added.addedAngles, ["threat-model"]);
    assert.equal(added.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
    assert.ok(resolveGateAngleContract(absent, "preApproval").pool.includes("threat-model"));
    const plain = await resolveGateAnglesDynamic(absent, "preApproval", { diff: plainDiff, seamFirstRound: true });
    assert.ok(!plain.recommendedAngles.includes("threat-model"));
  });

  test("resolveReviewerRole finds a seam-added angle's prompt: enabled entry wins, a disabled-only entry is the fallback, no entry stays null", () => {
    const withPrompt = (extra) => ({ name: "threat-model", persona: "review", prompt: "Check trust boundaries.", ...extra });
    const disabledOnly = { version: 1, gates: { draft: { angles: ["scope", withPrompt({ enabled: false })] } } };
    assert.equal(resolveReviewerRole(disabledOnly, "threat-model").prompt, "Check trust boundaries.");
    const enabledElsewhere = {
      version: 1,
      gates: {
        draft: { angles: [{ name: "threat-model", enabled: false }] },
        preApproval: { angles: [{ name: "threat-model", persona: "review", prompt: "Enabled prompt." }] },
      },
    };
    assert.equal(resolveReviewerRole(enabledElsewhere, "threat-model").prompt, "Enabled prompt.");
    const none = { version: 1, gates: { draft: { angles: ["scope"] } } };
    assert.equal(resolveReviewerRole(none, "threat-model").prompt, null);
  });

  test("a tier listing threat-model still falls back on a gate that does not configure it", () => {
    const cfg = {
      version: 1,
      gates: { preApproval: { angles: ["scope"], tiers: [{ name: "small-code", match: { kinds: ["code"], maxLines: 50 }, angles: ["threat-model"] }] } },
    };
    const tier = resolveGateTier(cfg, "preApproval", { changedFiles: ["scripts/x.mjs"], filesChanged: 1, linesChanged: 2 });
    assert.equal(tier.reason, "angle_outside_pool");
  });

  test("the spike gate gets no seam widening", () => {
    const cfg = { version: 1, gates: { spike: { angles: ["scope"] } } };
    assert.ok(!resolveGateAngleContract(cfg, "spike").pool.includes("threat-model"));
  });

  test("a seam diff outside the first gate round keeps the config drop", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: seamDiff, seamFirstRound: false });
    assert.ok(!result.recommendedAngles.includes("threat-model"));
  });

  test("an explicit angle set on a seam diff gets threat-model as an added angle", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: seamDiff, explicitAngles: ["scope"] });
    assert.deepEqual(result.recommendedAngles, ["scope", "threat-model"]);
    assert.deepEqual(result.addedAngles, ["threat-model"]);
    assert.equal(result.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
    assert.equal(result.reasons.yagni, "config_disabled");
    const plain = await resolveGateAnglesDynamic(config, "draft", { diff: plainDiff, explicitAngles: ["scope"] });
    assert.deepEqual(plain.recommendedAngles, ["scope"]);
    assert.equal(plain.reasons["threat-model"], "config_disabled");
  });

  test("an explicit empty angle set on a seam diff stays empty", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: seamDiff, explicitAngles: [] });
    assert.deepEqual(result.recommendedAngles, []);
    assert.deepEqual(result.addedAngles, []);
  });

  test("an enabled threat-model on a seam diff appears once and is not relabeled as added", async () => {
    const enabled = { version: 1, gates: { draft: { angles: ["scope", "correctness", "threat-model"] } } };
    const result = await resolveGateAnglesDynamic(enabled, "draft", { diff: seamDiff });
    assert.equal(result.recommendedAngles.filter((a) => a === "threat-model").length, 1);
    assert.equal(result.addedReasons["threat-model"], undefined);
  });

  test("a tier listing a config-disabled threat-model falls back on a non-seam diff", async () => {
    const tierConfig = {
      ...config,
      gates: { draft: { ...config.gates.draft, tiers: [{ name: "small-code", match: { kinds: ["code"], maxLines: 50 }, angles: ["correctness", "threat-model"] }] } },
    };
    const plain = await resolveGateAnglesDynamic(tierConfig, "draft", { diff: plainDiff });
    assert.ok(!plain.recommendedAngles.includes("threat-model"));
    const seam = await resolveGateAnglesDynamic(tierConfig, "draft", { diff: seamDiff });
    assert.equal(seam.addedReasons["threat-model"], "SECURITY_SENSITIVE_SEAM");
  });

  test("a diff without the seam keeps the config drop", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: plainDiff });
    assert.ok(!result.recommendedAngles.includes("threat-model"));
  });

  test("every config-disabled angle absent from the resolved set has a dropped reason", async () => {
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: plainDiff });
    for (const angle of ["threat-model", "yagni"]) {
      assert.ok(result.skippedAngles.includes(angle), `${angle} must be dropped`);
      assert.equal(result.reasons[angle], "config_disabled");
    }
  });
});

describe("resolveGateAnglesDynamic", () => {
  test("returns full angle list when dynamicAngles is false", async () => {
    const config = {
      version: 1,
      gates: {
        draft: { angles: ["scope", "coverage", "docs"], dynamicAngles: false },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft");
    assert.deepEqual(result.recommendedAngles, ["scope", "coverage", "docs"]);
    assert.deepEqual(result.skippedAngles, []);
    assert.equal(result.dynamicAnglesActive, false);
  });

  test("returns null recommendedAngles when no angles configured", async () => {
    const result = await resolveGateAnglesDynamic({ version: 1 }, "draft");
    assert.equal(result.recommendedAngles, null);
    assert.equal(result.dynamicAnglesActive, false);
  });

  test("returns full angle list when diff is not provided (dynamicAngles true)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: { angles: ["scope", "coverage"], dynamicAngles: true },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft");
    assert.deepEqual(result.recommendedAngles, ["scope", "coverage"]);
    assert.equal(result.dynamicAnglesActive, false); // no diff → not active
  });

  test("activates dynamic resolution when diff provided and dynamicAngles true", async () => {
    const config = {
      version: 1,
      gates: {
        draft: { angles: ["scope", "coverage", "docs", "deep", "kiss"], dynamic: { subtractive: true } },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    // allDocs → DOCS_ONLY → relevant angles include docs, link-check, contract-surface, dry
    assert.ok(result.recommendedAngles.length > 0);
    assert.ok(result.recommendedAngles.length < 5); // narrowed from 5
  });

  test("respects a disabled angle during dynamic resolution", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "docs", { name: "kiss", enabled: false }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(!result.recommendedAngles.includes("kiss"));
    assert.equal(result.reasons.kiss, "config_disabled"); // excluded before dynamic resolution, recorded as dropped
  });

  test("returns reasons for skipped angles", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", "docs", "deep", "kiss", "dry", "srp", "soc"],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(Object.keys(result.reasons).length > 0);
    for (const angle of result.skippedAngles) {
      assert.ok(result.reasons[angle], `reason missing for ${angle}`);
    }
  });

  test("includes mandatoryAngles always regardless of diff analysis", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: [
            "scope",
            "coverage",
            { name: "pr-description", mandatory: true },
            { name: "correctness", mandatory: true },
            { name: "gate-evidence", mandatory: true },
          ],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    // mandatoryAngles always included
    assert.ok(result.recommendedAngles.includes("pr-description"));
    assert.ok(result.recommendedAngles.includes("correctness"));
    assert.ok(result.recommendedAngles.includes("gate-evidence"));
    // mandatoryAngles never appear in skipped
    assert.ok(!result.skippedAngles.includes("pr-description"));
    assert.ok(!result.skippedAngles.includes("correctness"));
    assert.ok(!result.skippedAngles.includes("gate-evidence"));
  });

  test("mandatoryAngles also included in non-dynamic fallback", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", { name: "pr-description", mandatory: true }],
          dynamic: { subtractive: true },
        },
      },
    };
    // no diff → dynamicAnglesActive is false, but mandatoryAngles still in result via resolveGateAngles
    const result = await resolveGateAnglesDynamic(config, "draft");
    assert.equal(result.dynamicAnglesActive, false);
    assert.deepEqual(result.recommendedAngles, ["pr-description", "scope"]);
  });

  test("a plain (non-mandatory) angle appended to angles is present when dynamicAngles is off", async () => {
    // Pre-D3 this required a separate extraAngles list (#1392); D3's
    // merge-by-name lets a config layer add a plain angle to `angles`
    // directly, so a bare additional entry now covers the same case.
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "custom-lens"],
          dynamic: { subtractive: false },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft");
    assert.equal(result.dynamicAnglesActive, false);
    assert.deepEqual(result.recommendedAngles, ["scope", "custom-lens"]);
  });

  test("a plain (non-mandatory) angle is prunable when dynamicAngles is on — matches other configured angles", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "docs", "custom-lens"],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    // custom-lens is a candidate (like configured angles), not a mandatory
    // floor: an unrecognized custom angle is pruned by the docs-only diff,
    // same as "scope" is. `docs` stays selected, so the set is non-empty and
    // the degenerate-pool fallback does not mask the pruning.
    assert.ok(result.recommendedAngles.includes("docs"));
    assert.ok(result.skippedAngles.includes("custom-lens"));
    assert.ok(!result.recommendedAngles.includes("custom-lens"));
  });

  test("backward compat: no mandatoryAngles = all angles are candidates", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", "docs"],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
      },
    });
    assert.equal(result.dynamicAnglesActive, true);
    // No mandatoryAngles config, all angles are candidates for filtering
    // docs change -> docs angle should be recommended
    assert.ok(result.recommendedAngles.includes("docs"));
    // Every configured angle is a candidate: none is dropped from both lists.
    assert.deepEqual([...result.recommendedAngles, ...result.skippedAngles].sort(), ["coverage", "docs", "scope"]);
    // A docs-only diff prunes the non-docs candidates.
    assert.ok(result.skippedAngles.includes("scope"));
  });

  test("deduplicates mandatoryAngles and candidate pool recommendations", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", { name: "pr-description", mandatory: true }, { name: "correctness", mandatory: true }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tsrc/main.mjs",
      },
    });
    // pr-description is in both mandatory and candidate pool — no duplicate
    const occurrences = result.recommendedAngles.filter(a => a === "pr-description").length;
    assert.equal(occurrences, 1);
    assert.ok(result.recommendedAngles.includes("pr-description"));
  });
  test("excluded mandatoryAngles are NOT reintroduced in dynamic path", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: [
            "scope",
            { name: "pr-description", mandatory: true },
            { name: "correctness", mandatory: true, enabled: false },
          ],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: "M\tsrc/main.mjs",
      },
    });
    assert.ok(!result.recommendedAngles.includes("correctness"));
    assert.ok(result.recommendedAngles.includes("pr-description"));
  });

  // --------------------------------------------------------------------
  // Additive angle selection (#1048) — off by default
  // --------------------------------------------------------------------

  test("additiveAngles: false (default) is a byte-identical no-op vs. today's subtractive-only path", async () => {
    const baseGates = {
      draft: {
        angles: ["scope", "coverage", "docs"],
        dynamic: { subtractive: true },
      },
    };
    const diff = { diff: { nameStatusOutput: "A\t.github/workflows/ci.yml" } };

    const withoutAdditive = await resolveGateAnglesDynamic({ version: 1, gates: baseGates }, "draft", diff);
    const withAdditiveUnset = await resolveGateAnglesDynamic(
      { version: 1, gates: { draft: { ...baseGates.draft, dynamic: { subtractive: true, additive: false } } } },
      "draft",
      diff,
    );
    assert.deepEqual(withAdditiveUnset.recommendedAngles, withoutAdditive.recommendedAngles);
    assert.deepEqual(withoutAdditive.addedAngles, []);
    assert.deepEqual(withoutAdditive.addedReasons, {});
    // recommendedAngles stays a subset of mandatoryAngles ∪ configured angles
    const allowed = new Set(["scope", "coverage", "docs"]);
    for (const a of withoutAdditive.recommendedAngles) {
      assert.ok(allowed.has(a), `${a} should be a subset of configured angles when additive is off`);
    }
  });

  test("additiveAngles: true adds a catalog angle recommended by change category but not in the configured pool", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", "docs"], // ci-guard deliberately omitted
          dynamic: { subtractive: true, additive: true },
        },
        anglePool: ["scope", "coverage", "docs", "ci-guard", "config-drift"],
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "A\t.github/workflows/ci.yml" },
    });
    assert.ok(result.addedAngles.includes("ci-guard"));
    assert.ok(result.recommendedAngles.includes("ci-guard"));
    assert.ok(!config.gates.draft.angles.includes("ci-guard")); // sanity: not in original pool
    assert.equal(result.addedReasons["ci-guard"], "Added: triggered by change category CI_ONLY");
  });

  test("additiveAngles: true, but excludeAngles ceiling still wins over addition", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          // A phantom disabled entry (not otherwise configured) still acts as
          // a hard exclusion ceiling for additive selection.
          angles: ["scope", "coverage", "docs", { name: "ci-guard", enabled: false }],
          dynamic: { subtractive: true, additive: true },
        },
        anglePool: ["scope", "coverage", "docs", "ci-guard", "config-drift"],
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "A\t.github/workflows/ci.yml" },
    });
    assert.ok(!result.addedAngles.includes("ci-guard"));
    assert.ok(!result.recommendedAngles.includes("ci-guard"));
  });

  test("additiveAngles: true still keeps mandatoryAngles floor intact", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: [
            "scope",
            "coverage",
            { name: "pr-description", mandatory: true },
            { name: "correctness", mandatory: true },
            { name: "gate-evidence", mandatory: true },
          ],
          dynamic: { subtractive: true, additive: true },
        },
        anglePool: ["scope", "coverage", "ci-guard"],
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "A\t.github/workflows/ci.yml" },
    });
    assert.ok(result.recommendedAngles.includes("pr-description"));
    assert.ok(result.recommendedAngles.includes("correctness"));
    assert.ok(result.recommendedAngles.includes("gate-evidence"));
  });

  test("additiveAngles: true excludes a mandatory angle from addedAngles/addedReasons even when it also appears in anglePool", async () => {
    // Regression (#1136 gate-review): renderer-security is both mandatory AND
    // in the always-include catalog set, so the additive resolver would
    // otherwise recommend it as "added" — corrupting the audit rationale for
    // an angle that actually runs unconditionally as the mandatory floor.
    const config = {
      version: 1,
      gates: {
        anglePool: ["scope", "correctness", "contract-surface", "docs", "renderer-security"],
        preApproval: {
          angles: ["scope", { name: "renderer-security", mandatory: true }],
          dynamic: { subtractive: true, additive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "preApproval", {
      diff: { nameStatusOutput: "M\tsrc/main.mjs" },
    });
    assert.ok(result.recommendedAngles.includes("renderer-security")); // mandatory floor still works
    assert.ok(!result.addedAngles.includes("renderer-security")); // not misattributed as "added"
    assert.equal(result.addedReasons["renderer-security"], undefined); // no fabricated rationale
  });

  test("additiveAngles: true with no gates.anglePool falls back to the built-in persona registry catalog", async () => {
    // contract-surface is a LOGIC_CHANGE core-subset angle AND a built-in persona
    // (see BUILTIN_PERSONAS), so it's a valid fallback-catalog addition target.
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage"], // contract-surface omitted; no explicit anglePool
          dynamic: { subtractive: true, additive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tsrc/main.mjs" },
    });
    assert.ok(result.addedAngles.includes("contract-surface"));
    assert.ok(result.recommendedAngles.includes("contract-surface"));
  });

  test("resolveAnglePool: with no explicit gates.anglePool, includes angles configured on gates.draft that are absent from BUILTIN_PERSONAS", () => {
    // ci-guard has no entry in BUILTIN_PERSONAS (it resolves via the
    // default-reviewer persona fallback at dispatch time), but it is a real,
    // configured angle in this repo's own extension-defaults.yaml draft gate —
    // the fallback catalog must include it, not just the persona registry.
    const config = { version: 1, gates: { draft: { angles: ["scope", "ci-guard"] } } };
    assert.ok(resolveAnglePool(config).includes("ci-guard"));
  });

  test("resolveAnglePool: with no explicit gates.anglePool, still includes BUILTIN_PERSONAS-only angles not configured on any gate", () => {
    // renderer-security is in BUILTIN_PERSONAS but not referenced by any gate
    // in this config — the persona-registry half of the union must still hold.
    const config = { version: 1, gates: { draft: { angles: ["scope"] } } };
    assert.ok(resolveAnglePool(config).includes("renderer-security"));
  });

  test("resolveAnglePool: explicit gates.anglePool override is unaffected by the broadened fallback", () => {
    const config = {
      version: 1,
      gates: {
        anglePool: [" scope ", "coverage", "scope"],
        draft: { angles: ["ci-guard"] },
      },
    };
    // Deduped/trimmed explicit list only — no ci-guard leaking in from draft.angles.
    assert.deepEqual(resolveAnglePool(config), ["scope", "coverage"]);
  });

  test("additiveAngles: true with no gates.anglePool can additively select an angle configured elsewhere in this config's gates but absent from BUILTIN_PERSONAS", async () => {
    // ci-guard is a real draft-gate angle in this repo's extension-defaults.yaml
    // but has no BUILTIN_PERSONAS entry, so the old BUILTIN_PERSONAS-only
    // fallback could never additively select it. Here the gate under test
    // (draft) has a hypothetical narrower angle list that omits ci-guard, but
    // ci-guard is configured on another gate (preApproval) in the same config —
    // the broadened fallback catalog unions across all of this config's own
    // gates, so it should still be additively reachable for draft.
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", "docs"], // ci-guard deliberately omitted here
          dynamic: { subtractive: true, additive: true },
        },
        preApproval: { angles: ["ci-guard", "link-check"] },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "A\t.github/workflows/ci.yml" },
    });
    assert.ok(result.addedAngles.includes("ci-guard"));
    assert.ok(result.recommendedAngles.includes("ci-guard"));
  });

  test("resolveGateConfig: additiveAngles defaults to false when unset (this repo's own gates are unaffected)", () => {
    const config = { version: 1, gates: { draft: { angles: ["scope"], dynamic: { subtractive: true } } } };
    assert.equal(resolveGateConfig(config, "draft").additiveAngles, false);
  });

  // ── Diff-class angle tiers (issue #1550): resolveGateTier consult at the top
  // of resolveGateAnglesDynamic ──────────────────────────────────────────────

  // Docs-only diff fixture: two markdown files, one changed line each (2 added
  // + 2 deleted = 4 lines total via analyzeT1's real hunk-level count — NOT
  // the fake-zero lineStats analyzeDiff's inferred-category path reports for
  // an unambiguous diff).
  const docsOnlyDiff = {
    nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md",
    diffOutput: [
      "diff --git a/docs/guide.md b/docs/guide.md",
      "@@ -1,1 +1,1 @@",
      "-old guide line",
      "+new guide line",
      "diff --git a/README.md b/README.md",
      "@@ -1,1 +1,1 @@",
      "-old readme line",
      "+new readme line",
    ].join("\n"),
  };

  function draftConfigWithTiers(tiers) {
    return {
      version: 1,
      gates: {
        draft: {
          angles: ["docs", "link-check", "correctness", { name: "pr-description", mandatory: true }],
          // Pin dynamic OFF so these tier-isolation tests are unaffected by the
          // #1579 default flip (they assert static-pool behavior, not dynamic).
          dynamic: { subtractive: false },
          ...(tiers ? { tiers } : {}),
        },
      },
    };
  }

  test("tiers: a docs-only diff matching a configured tier returns the tier's angle set with a tier:<name> rationale", async () => {
    const config = draftConfigWithTiers([
      { name: "docs-only", match: { kinds: ["docs"], maxLines: 300 }, angles: ["docs", "link-check"] },
    ]);
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: docsOnlyDiff });
    assert.equal(result.dynamicAnglesActive, true);
    assert.deepEqual(result.recommendedAngles, ["pr-description", "docs", "link-check"]);
    assert.deepEqual(result.skippedAngles, ["correctness"]);
    assert.deepEqual(result.reasons, { correctness: "tier:docs-only" });
    assert.deepEqual(result.addedAngles, []);
    assert.deepEqual(result.addedReasons, {});
  });

  test("tiers: the same diff WITHOUT a configured tier resolves byte-identically to today's static-angle behavior (regression)", async () => {
    const config = draftConfigWithTiers(null);
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: docsOnlyDiff });
    assert.deepEqual(result, {
      recommendedAngles: ["pr-description", "docs", "link-check", "correctness"],
      skippedAngles: [],
      reasons: {},
      dynamicAnglesActive: false,
      addedAngles: [],
      addedReasons: {},
    });
  });

  test("tiers: hasFullLabel true skips tier resolution even when a tier would otherwise match", async () => {
    const config = draftConfigWithTiers([
      { name: "docs-only", match: { kinds: ["docs"], maxLines: 300 }, angles: ["docs", "link-check"] },
    ]);
    const result = await resolveGateAnglesDynamic(config, "draft", { diff: docsOnlyDiff, hasFullLabel: true });
    assert.equal(result.dynamicAnglesActive, false);
    assert.deepEqual(result.recommendedAngles, ["pr-description", "docs", "link-check", "correctness"]);
  });


  // ── #1579: grouped dynamic angles are the default ──────────────────────────

  test("#1579 dynamic subtractive is ON by default (no dynamic key) — a diff narrows the pool", async () => {
    const config = {
      version: 1,
      gates: { draft: { angles: ["scope", "coverage", "docs", "deep", "kiss"] } },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.includes("docs"), "docs lens kept for a docs-only diff");
    assert.ok(result.recommendedAngles.length < 5, "pool narrowed from the full 5");
    assert.ok(result.skippedAngles.includes("coverage"), "non-docs angle pruned by default");
  });

  test("#1579 mandatory angle survives dynamic pruning under the default config (no dynamic key)", async () => {
    // coverage is NOT recommended for a docs-only diff, so the classifier
    // WOULD prune it — mandatory:true must keep it on the always-run floor.
    const config = {
      version: 1,
      gates: {
        draft: { angles: ["docs", { name: "coverage", mandatory: true }, "kiss"] },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.includes("coverage"), "mandatory angle survives pruning");
    assert.ok(!result.skippedAngles.includes("coverage"), "mandatory angle never skipped");
    // kiss is non-mandatory and not docs-relevant → pruned (proves the floor
    // is selective, not a blanket keep-all).
    assert.ok(result.skippedAngles.includes("kiss"));
  });

  test("#1579 opt-out: dynamic.subtractive:false restores the full static pool even with a diff", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", "docs", "deep", "kiss"],
          dynamic: { subtractive: false },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
    });
    assert.equal(result.dynamicAnglesActive, false);
    assert.deepEqual(result.recommendedAngles, ["scope", "coverage", "docs", "deep", "kiss"]);
    assert.deepEqual(result.skippedAngles, []);
  });

  test("#1579 default config + no diff falls back to the full static pool (graceful degradation)", async () => {
    // No explicit dynamic key (default ON), but no diff available — the
    // resolver must not prune and must return the full configured pool.
    const config = {
      version: 1,
      gates: { draft: { angles: ["scope", "coverage", "docs", "deep", "kiss"] } },
    };
    const result = await resolveGateAnglesDynamic(config, "draft");
    assert.equal(result.dynamicAnglesActive, false);
    assert.deepEqual(result.recommendedAngles, ["scope", "coverage", "docs", "deep", "kiss"]);
    assert.deepEqual(result.skippedAngles, []);
  });

  test("#1579 gate:full label alone does NOT restore the full pool (only per-angle dispatch of the pruned set)", async () => {
    // gate:full bypasses TIER resolution but NOT dynamic pruning: under the
    // default subtractive:true + a diff, hasFullLabel still yields a pruned set
    // (dispatched per-angle via resolveFanoutGroups), not the full static pool.
    const config = {
      version: 1,
      gates: { draft: { angles: ["scope", "coverage", "docs", "deep", "kiss"] } },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
      hasFullLabel: true,
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.includes("docs"), "docs lens kept for a docs-only diff");
    assert.ok(result.recommendedAngles.length < 5, "pool still pruned — gate:full does not restore the full pool");
    assert.ok(result.skippedAngles.length > 0, "non-docs angles still pruned under gate:full");
  });

  test("#1579 default config + ambiguous diff → best-effort strict subset", async () => {
    const config = {
      version: 1,
      gates: { draft: { angles: ["scope", "coverage", "docs", "deep", "kiss"] } },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tsrc/foo.mjs\nM\tdocs/specs/bar.md" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.length < 5);
    assert.ok(result.skippedAngles.length > 0);
    for (const angle of result.skippedAngles) assert.ok(result.reasons[angle]);
  });

  // ── checkFloors (GATE-EXEC-PROPORTIONALITY wiring): resolveGateAnglesDynamic
  // opts into the SAME composer resolve-gate-dispatch.mjs uses, over the SAME
  // diff-derived facts, so write-gate-context.mjs's angle resolution can never
  // independently drift onto a tier-reduced set for a floored diff. ─────────

  function tieredRiskyConfig() {
    return {
      version: 1,
      localImplementation: { lightMode: { enabled: true, maxFiles: 5, maxLines: 100 } },
      gates: {
        draft: {
          angles: ["docs", "link-check", "correctness", { name: "pr-description", mandatory: true }],
          tiers: [{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }],
        },
      },
    };
  }

  // A one-line change to a DOCS-classified, RISK-PATH-matched file
  // (docs/decisions/** is a shipped risk-path floor entry), small enough to
  // stay well under the light-mode cap — linesChanged must be a genuine small
  // finite number (not the Infinity a missing diffOutput would produce) so
  // over_threshold never masks the specific floor each test means to exercise.
  const oneLineDiffOutput = (path) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
  const riskyDocPath = "docs/decisions/0001-example.md";
  const nonRiskyDocPath = "docs/guide.md";

  test("checkFloors omitted (default): a risky diff that matches a tier STILL gets the tier's reduced set (today's behavior, unaffected)", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `M\t${riskyDocPath}`, diffOutput: oneLineDiffOutput(riskyDocPath) },
    });
    assert.deepEqual(new Set(result.recommendedAngles), new Set(["pr-description", "docs"]));
  });

  test("checkFloors:true — a risk-path floor keeps a matching tier's angle set", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `M\t${riskyDocPath}`, diffOutput: oneLineDiffOutput(riskyDocPath) },
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.deepEqual(new Set(result.recommendedAngles), new Set(["pr-description", "docs"]));
  });

  test("checkFloors:true — a non-risky, tier-matching diff still gets the tier's reduced set (floor did not fire)", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.deepEqual(new Set(result.recommendedAngles), new Set(["pr-description", "docs"]));
  });

  test("checkFloors:true — a rename out of a risk path fires the riskPath floor via the source endpoint (AC5)", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `R100\t${riskyDocPath}\t${nonRiskyDocPath}`, diffOutput: "" },
      checkFloors: true,
      explicitAngles: ["docs"],
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.notDeepEqual(result.recommendedAngles, ["docs"]);
  });

  test("checkFloors:true — a malformed sizeOutcome keeps the matching tier's angle set", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
      checkFloors: true,
      sizeOutcome: null,
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.deepEqual(new Set(result.recommendedAngles), new Set(["pr-description", "docs"]));
  });

  test("checkFloors:true + explicitAngles — every fired floor term refuses the override", async () => {
    const config = tieredRiskyConfig();
    // AC3's second half — a fired floor never widens the angle set to the full
    // untiered pool. Pin it as a STRICT subset of the static pool for every
    // floored term: asserting only `notDeepEqual(recommendedAngles, ["docs"])`
    // would still pass for a regression that returned the whole static pool.
    const staticPool = resolveGateAngles(config, "draft");
    const scenarios = [
      {
        name: "riskPath",
        floor: "riskPath",
        options: {
          diff: { nameStatusOutput: `M\t${riskyDocPath}`, diffOutput: oneLineDiffOutput(riskyDocPath) },
          sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
        },
      },
      {
        name: "sizeOutcome",
        floor: "sizeOutcome",
        options: {
          diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
          sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 5 } },
        },
      },
      {
        name: "ambiguity",
        floor: "ambiguity",
        options: {
          diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
          sizeOutcome: null,
        },
      },
      {
        name: "unclassifiable",
        floor: "unclassifiable",
        options: {
          diff: { nameStatusOutput: "M\tassets/blob.bin", diffOutput: oneLineDiffOutput("assets/blob.bin") },
          sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
        },
      },
    ];
    for (const scenario of scenarios) {
      const diff = scenario.options.diff;
      const changedFiles = diff ? diff.nameStatusOutput.trim().split("\n").map((line) => line.split("\t").at(-1)) : undefined;
      const plan = resolveReviewProportionality(config, "draft", {
        scope: diff ? { filesChanged: changedFiles.length, linesChanged: diff.diffOutput ? 2 : undefined } : undefined,
        changedFiles,
        sizeOutcome: scenario.options.sizeOutcome,
      });
      assert.equal(plan.floors[scenario.floor], true, scenario.name);

      const result = await resolveGateAnglesDynamic(config, "draft", {
        ...scenario.options,
        checkFloors: true,
        explicitAngles: ["docs"],
      });
      assert.equal(result.dynamicAnglesActive, true, scenario.name);
      assert.ok(result.recommendedAngles.includes("pr-description"), `${scenario.name}: mandatory floor missing`);
      assert.notDeepEqual(result.recommendedAngles, ["docs"], `${scenario.name}: explicit override was not refused`);
      assert.ok(
        result.recommendedAngles.length < staticPool.length,
        `${scenario.name}: a fired floor must not return the full untiered pool`,
      );
    }
  });

  test("checkFloors:true + explicitAngles — no floor fired keeps the explicit override verbatim", async () => {
    const config = tieredRiskyConfig();
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
      explicitAngles: ["docs"],
    });
    assert.deepEqual(result.recommendedAngles, ["docs"]);
  });

  test("a config-source plus gate-contract diff under the cap resolves a mandatory-complete strict subset", async () => {
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const { config } = await loadDevLoopConfig({ repoRoot });
    const staticPool = resolveGateAngles(config, "draft");
    const { mandatoryAngles } = resolveGateAngleContract(config, "draft");
    const changedFiles = [".devloops", "test/contracts/devloops-tier-config.test.mjs"];
    const diffOutput = changedFiles.map((file) => [
      `diff --git a/${file} b/${file}`,
      `--- a/${file}`,
      `+++ b/${file}`,
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n")).join("\n");
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: {
        nameStatusOutput: changedFiles.map((file) => `M\t${file}`).join("\n"),
        diffOutput,
      },
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.length < staticPool.length);
    for (const angle of mandatoryAngles) assert.ok(result.recommendedAngles.includes(angle));
  });

  test("checkFloors:true with NO diff resolves the mandatory floor plus justified lenses, not the static pool", async () => {
    const config = tieredRiskyConfig();
    const staticPool = resolveGateAngles(config, "draft");
    const result = await resolveGateAnglesDynamic(config, "draft", {
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.ok(result.recommendedAngles.length < staticPool.length);
    assert.ok(result.recommendedAngles.includes("pr-description"));
    assert.equal(result.dynamicAnglesActive, true);
    for (const angle of result.skippedAngles) assert.ok(result.reasons[angle]);
  });

  test("checkFloors:true with NO diff keeps the static pool when dynamic resolution is disabled", async () => {
    const config = tieredRiskyConfig();
    config.gates.draft.dynamic = { subtractive: false };
    const staticPool = resolveGateAngles(config, "draft");
    const result = await resolveGateAnglesDynamic(config, "draft", {
      checkFloors: true,
      sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
    });
    assert.deepEqual(result.recommendedAngles, staticPool);
    assert.deepEqual(result.skippedAngles, []);
    assert.equal(result.dynamicAnglesActive, false);
  });

  test("checkFloors omitted with NO diff keeps the static pool unchanged (documented degraded path)", async () => {
    const config = tieredRiskyConfig();
    const staticPool = resolveGateAngles(config, "draft");
    const result = await resolveGateAnglesDynamic(config, "draft", {});
    assert.deepEqual(result.recommendedAngles, staticPool);
    assert.deepEqual(result.skippedAngles, []);
    assert.equal(result.dynamicAnglesActive, false);
  });

  test("the mandatory floor survives every uncertain dynamic-selection path", async () => {
    const config = {
      version: 1,
      localImplementation: { lightMode: { enabled: true, maxFiles: 5, maxLines: 100 } },
      gates: {
        draft: {
          angles: [
            { name: "pr-description", mandatory: true },
            { name: "holistic", mandatory: true },
            "scope", "coverage", "docs", "gate-evidence", "config-drift", "kiss",
          ],
        },
      },
    };
    const staticPool = resolveGateAngles(config, "draft");
    const cases = [
      {
        // Genuinely ambiguous: mixed file kinds (code + unknown asset) AND a
        // category-less full-diff capture (context-only hunk → no added/deleted
        // lines → no change category). The precondition assertion below pins
        // that this case cannot silently degrade into a classified one again.
        name: "ambiguous",
        expectAmbiguous: true,
        options: {
          diff: {
            nameStatusOutput: "M\tsrc/foo.mjs\nM\tassets/logo.png",
            diffOutput: "@@ -1,1 +1,1 @@\n unchanged context line\n",
          },
        },
      },
      {
        name: "empty categories / unclassifiable",
        options: { diff: { nameStatusOutput: "M\tassets/blob.bin" } },
      },
      {
        name: "risk-path floor",
        options: {
          diff: { nameStatusOutput: `M\t${riskyDocPath}`, diffOutput: oneLineDiffOutput(riskyDocPath) },
          checkFloors: true,
          sizeOutcome: { outcome: "pass", wholeLogicLoc: 1, tierLogicLoc: { t1: 0 } },
        },
      },
      {
        name: "size-outcome floor",
        options: {
          diff: { nameStatusOutput: `M\t${nonRiskyDocPath}`, diffOutput: oneLineDiffOutput(nonRiskyDocPath) },
          checkFloors: true,
          sizeOutcome: null,
        },
      },
    ];
    for (const scenario of cases) {
      if (scenario.expectAmbiguous) {
        assert.equal(
          analyzeDiff({
            nameStatusOutput: scenario.options.diff.nameStatusOutput,
            diffOutput: scenario.options.diff.diffOutput,
          }).ambiguous,
          true,
          `${scenario.name}: precondition — fixture must be genuinely ambiguous`,
        );
      }
      const result = await resolveGateAnglesDynamic(config, "draft", scenario.options);
      assert.equal(result.dynamicAnglesActive, true, scenario.name);
      assert.ok(result.recommendedAngles.length < staticPool.length, scenario.name);
      for (const angle of ["pr-description", "holistic"]) {
        assert.ok(result.recommendedAngles.includes(angle), `${scenario.name}: missing ${angle}`);
      }
    }
  });

  // #1938 Gap 2: a consumer angle absent from CATEGORY_ANGLE_MAP can bind to
  // change categories / file kinds and be recommended by diff, no `mandatory`.
  test("consumer angle bound by category is recommended on a matching code diff (#1938 Gap 2)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", { name: "blast-radius", categories: ["LOGIC_CHANGE"] }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tsrc/main.mjs" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.includes("blast-radius"));
    assert.ok(!result.skippedAngles.includes("blast-radius"));
  });

  test("consumer angle bound by category is skipped on a non-matching diff (#1938 Gap 2)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "docs", { name: "blast-radius", categories: ["LOGIC_CHANGE"] }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.skippedAngles.includes("blast-radius"));
    assert.ok(!result.recommendedAngles.includes("blast-radius"));
  });

  test("consumer angle bound by file kind is recommended when that kind is present (#1938 Gap 2)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", { name: "i18n-sync", kinds: ["config"] }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tconfig/locales/de.yml" },
    });
    assert.equal(result.dynamicAnglesActive, true);
    assert.ok(result.recommendedAngles.includes("i18n-sync"));
  });

  test("consumer angle with a category binding is still forced when also mandatory (#1938 Gap 2)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "docs", { name: "blast-radius", mandatory: true, categories: ["SECURITY_SENSITIVE_SEAM"] }],
          dynamic: { subtractive: true },
        },
      },
    };
    // Docs-only diff does not match SECURITY_SENSITIVE_SEAM, but mandatory forces it.
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/guide.md\nM\tREADME.md" },
    });
    assert.ok(result.recommendedAngles.includes("blast-radius"));
    assert.ok(!result.skippedAngles.includes("blast-radius"));
  });

  test("consumer angle with a non-matching binding is skipped under uncertainty (#1938 Gap 2)", async () => {
    const config = {
      version: 1,
      gates: {
        draft: {
          angles: ["scope", "coverage", { name: "blast-radius", categories: ["SECURITY_SENSITIVE_SEAM"] }],
          dynamic: { subtractive: true },
        },
      },
    };
    const result = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tsrc/main.mjs\nM\tconfig/app.yml" },
    });
    assert.ok(!result.recommendedAngles.includes("blast-radius"));
    assert.ok(result.skippedAngles.includes("blast-radius"));
  });
});
describe("resolveGateTier (issue #1550 — diff-class angle tiers)", () => {
  function draftConfigWithTiers(tiers) {
    return {
      version: 1,
      gates: {
        draft: {
          angles: ["docs", "link-check", "correctness", "gate-evidence", { name: "pr-description", mandatory: true }],
          tiers,
        },
      },
    };
  }

  test("gate:full label bypasses tier resolution → gate_full_label", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", {
      changedFiles: ["docs/guide.md"],
      filesChanged: 1,
      linesChanged: 10,
      hasFullLabel: true,
    });
    assert.deepEqual(result, { tier: null, angles: null, reason: "gate_full_label" });
  });

  test("no tiers configured → no_tiers_configured", () => {
    const config = { version: 1, gates: { draft: { angles: ["docs"] } } };
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/guide.md"], filesChanged: 1, linesChanged: 5 });
    assert.deepEqual(result, { tier: null, angles: null, reason: "no_tiers_configured" });
  });

  test("an explicitly-empty tiers array also resolves to no_tiers_configured", () => {
    const config = draftConfigWithTiers([]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/guide.md"], filesChanged: 1, linesChanged: 5 });
    assert.equal(result.reason, "no_tiers_configured");
  });

  test("scope_unavailable: changedFiles omitted", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { filesChanged: 1, linesChanged: 5 });
    assert.equal(result.reason, "scope_unavailable");
  });

  test("scope_unavailable: changedFiles is an empty array", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: [], filesChanged: 0, linesChanged: 0 });
    assert.equal(result.reason, "scope_unavailable");
  });

  test("scope_unavailable: changedFiles is not an array", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: "docs/guide.md", filesChanged: 1, linesChanged: 5 });
    assert.equal(result.reason, "scope_unavailable");
  });

  test("scope_unavailable: filesChanged is non-finite", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/guide.md"], filesChanged: Infinity, linesChanged: 5 });
    assert.equal(result.reason, "scope_unavailable");
  });

  test("scope_unavailable: linesChanged is non-finite", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/guide.md"], filesChanged: 1, linesChanged: NaN });
    assert.equal(result.reason, "scope_unavailable");
  });

  test("config_source_delta: a changed .devloops path fails closed even when a tier would otherwise match", () => {
    const config = draftConfigWithTiers([{ name: "small", match: { kinds: ["docs", "config"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: [".devloops"], filesChanged: 1, linesChanged: 5 });
    assert.equal(result.reason, "config_source_delta");
  });

  test("config_source_delta: the shipped defaults file (the layer that ships the angle pool) fails closed too", () => {
    const config = draftConfigWithTiers([{ name: "small", match: { kinds: ["docs", "config"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", {
      changedFiles: ["packages/core/src/config/extension-defaults.yaml"],
      filesChanged: 1,
      linesChanged: 5,
    });
    assert.equal(result.reason, "config_source_delta");
  });

  describe("match.paths (path tier)", () => {
    const pathTier = [{ name: "standin", match: { paths: ["src/standin/**"] }, angles: ["docs"] }];
    const resolve = (config, changedFiles) => resolveGateTier(config, "draft", { changedFiles, filesChanged: changedFiles.length, linesChanged: 5 });

    test("matches only when every changed file is inside the globs", () => {
      const config = draftConfigWithTiers(pathTier);
      const inside = resolve(config, ["src/standin/a.mjs", "src/standin/ui/b.mjs"]);
      assert.equal(inside.tier, "standin");
      assert.equal(inside.reason, "tier_match");
      assert.equal(resolve(config, ["src/standin/a.mjs", "src/core/b.mjs"]).reason, "no_tier_match");
    });

    test("misses when the diff touches a default risk path", () => {
      assert.equal(resolve(draftConfigWithTiers(pathTier), ["src/standin/auth.mjs"]).reason, "no_tier_match");
    });

    test("misses when the diff touches a localImplementation.lightMode.riskPaths glob, even with light mode disabled", () => {
      const config = {
        ...draftConfigWithTiers([{ name: "standin", match: { paths: ["src/standin/**"] }, angles: ["docs"] }]),
        localImplementation: { lightMode: { enabled: false, riskPaths: ["src/standin/db/**"] } },
      };
      assert.equal(resolve(config, ["src/standin/db/migrate.mjs"]).reason, "no_tier_match");
      assert.equal(resolve(config, ["src/standin/ui.mjs"]).reason, "tier_match");
    });

    test("a backslash, a leading slash or a dot segment is never inside a path glob", () => {
      const config = draftConfigWithTiers([{ name: "standin", match: { paths: ["**"] }, angles: ["docs"] }]);
      for (const file of ["src\\standin\\a.mjs", "/src/standin/a.mjs", "src/./standin/a.mjs", "src/../standin/a.mjs"]) {
        assert.equal(resolve(config, [file]).reason, "no_tier_match", file);
      }
      assert.equal(resolve(config, ["src/standin/a.mjs"]).reason, "tier_match");
    });

    test("a .devloops edit misses every path tier", () => {
      const config = draftConfigWithTiers([{ name: "standin", match: { paths: ["**"] }, angles: ["docs"] }]);
      assert.equal(resolve(config, [".devloops"]).reason, "config_source_delta");
    });

    test("schema: match.paths loads, an empty list is rejected, and a tier without it is unchanged", () => {
      const parse = (match) => DevLoopConfigSchema.safeParse(draftConfigWithTiers([{ name: "t", match, angles: ["docs"] }])).success;
      assert.equal(parse({ paths: ["src/**"] }), true);
      assert.equal(parse({ paths: [] }), false);
      assert.equal(parse({ kinds: ["docs"] }), true);
    });

    test("schema: gates.size.tiers.t3 accepts softLoc and waiverLoc", () => {
      const parse = (t3) => DevLoopConfigSchema.safeParse({ version: 1, gates: { size: { tiers: { t3 } } } }).success;
      assert.equal(parse({ patterns: ["src/**"], softLoc: 1000, waiverLoc: 1800 }), true);
      assert.equal(parse({ softLoc: 0 }), false);
    });
  });

  test("unclassifiable_file: an unknown-kind changed file fails closed", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["vendor/blob.bin"], filesChanged: 1, linesChanged: 5 });
    assert.equal(result.reason, "unclassifiable_file");
  });

  test("kinds-only match: every changed file's classifyFile kind must be in the tier's kinds set", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs", "link-check"] }]);
    const matched = resolveGateTier(config, "draft", {
      changedFiles: ["docs/guide.md", "README.md"],
      filesChanged: 2,
      linesChanged: 5000,
    });
    assert.equal(matched.tier, "docs-only");
    assert.equal(matched.reason, "tier_match");
    assert.deepEqual(matched.angles, ["pr-description", "docs", "link-check"]);

    const mixed = resolveGateTier(config, "draft", {
      changedFiles: ["docs/guide.md", "src/main.mjs"],
      filesChanged: 2,
      linesChanged: 5,
    });
    assert.equal(mixed.reason, "no_tier_match");
  });

  test("maxLines-only match: line-count bound applies regardless of kind or file count", () => {
    const config = draftConfigWithTiers([{ name: "small", match: { maxLines: 50 }, angles: ["correctness"] }]);
    const atBound = resolveGateTier(config, "draft", { changedFiles: ["src/a.mjs"], filesChanged: 1, linesChanged: 50 });
    assert.equal(atBound.reason, "tier_match");
    const overBound = resolveGateTier(config, "draft", { changedFiles: ["src/a.mjs"], filesChanged: 1, linesChanged: 51 });
    assert.equal(overBound.reason, "no_tier_match");
  });

  test("combined kinds + maxFiles + maxLines match requires every configured condition", () => {
    const config = draftConfigWithTiers([
      { name: "small-non-code", match: { kinds: ["docs", "test"], maxFiles: 3, maxLines: 50 }, angles: ["correctness"] },
    ]);
    const underBound = resolveGateTier(config, "draft", {
      changedFiles: ["docs/a.md", "test/b.test.mjs"],
      filesChanged: 2,
      linesChanged: 40,
    });
    assert.equal(underBound.reason, "tier_match");
    const overLines = resolveGateTier(config, "draft", {
      changedFiles: ["docs/a.md", "test/b.test.mjs"],
      filesChanged: 2,
      linesChanged: 60,
    });
    assert.equal(overLines.reason, "no_tier_match");
  });

  test("first-match-wins: an earlier tier shadows a later one that would also match", () => {
    const config = draftConfigWithTiers([
      { name: "broad", match: { kinds: ["docs"] }, angles: ["docs"] },
      { name: "narrow", match: { kinds: ["docs"], maxLines: 10 }, angles: ["link-check"] },
    ]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/a.md"], filesChanged: 1, linesChanged: 5 });
    assert.equal(result.tier, "broad");
  });

  test("mandatory angles are always unioned into the matched tier's angle set", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["gate-evidence"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/a.md"], filesChanged: 1, linesChanged: 5 });
    assert.ok(result.angles.includes("pr-description"));
    assert.ok(result.angles.includes("gate-evidence"));
  });

  test("angle_outside_pool: a tier angle absent from the gate's angle pool voids the whole match (no partial intersection)", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs", "typo-angle"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["docs/a.md"], filesChanged: 1, linesChanged: 5 });
    assert.deepEqual(result, { tier: null, angles: null, reason: "angle_outside_pool" });
  });

  test("no_tier_match: no configured tier's conditions hold for this diff", () => {
    const config = draftConfigWithTiers([{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }]);
    const result = resolveGateTier(config, "draft", { changedFiles: ["src/a.mjs"], filesChanged: 1, linesChanged: 5 });
    assert.deepEqual(result, { tier: null, angles: null, reason: "no_tier_match" });
  });

  test("spike gate: a tier configured on gates.spike is accepted", () => {
    const config = {
      version: 1,
      gates: {
        spike: { angles: ["docs"], tiers: [{ name: "docs-only", match: { kinds: ["docs"] }, angles: ["docs"] }] },
      },
    };
    const result = resolveGateTier(config, "spike", { changedFiles: ["docs/a.md"], filesChanged: 1, linesChanged: 5 });
    assert.equal(result.tier, "docs-only");
    assert.equal(result.reason, "tier_match");
  });

  test("zod: an empty match ({}) is rejected at config-parse time", () => {
    const result = DevLoopConfigSchema.safeParse({
      version: 1,
      gates: { draft: { tiers: [{ name: "docs-only", match: {}, angles: ["docs"] }] } },
    });
    assert.equal(result.success, false);
  });

  test("zod: FileConfigSchema also rejects an empty match", () => {
    const result = FileConfigSchema.safeParse({
      version: 1,
      gates: { draft: { tiers: [{ name: "docs-only", match: {}, angles: ["docs"] }] } },
    });
    assert.equal(result.success, false);
  });

  // #1442: the prose-only deslop angle is gated on the prose surface even when
  // a docs-kind tier names it — a prose docs diff keeps it, an exempt
  // skills/docs contract diff drops it.
  test("tier with deslop: prose diff keeps deslop, skills/docs contract drops it", async () => {
    const { resolveGateAnglesDynamic } = await import("../src/config/config.mjs");
    const config = {
      version: 1,
      gates: {
        draft: {
          dynamicAngles: true,
          angles: ["link-check", "contract-surface", "gate-evidence", "deslop"],
          tiers: [{ name: "docs-only", match: { kinds: ["docs"], maxLines: 300 }, angles: ["link-check", "contract-surface", "gate-evidence", "deslop"] }],
        },
      },
    };
    // Prose docs-only diff (< 300 lines) matches the docs-only tier and keeps deslop.
    const prose = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tdocs/articles/foo.md", diffOutput: "@@ -1,1 +1,1 @@\n+not X. Y." },
    });
    assert.ok(prose.recommendedAngles.includes("deslop"), "prose diff must keep deslop through the docs tier");
    // Exempt normative contract (skills/docs) matches the same docs tier but is
    // NOT prose → deslop is stripped.
    const contract = await resolveGateAnglesDynamic(config, "draft", {
      diff: { nameStatusOutput: "M\tskills/docs/worktree-guidance.md", diffOutput: "@@ -1,1 +1,1 @@\n+M" },
    });
    assert.ok(!contract.recommendedAngles.includes("deslop"), "skills/docs contract diff must drop deslop");
  });
});

describe("gates.requireFanoutEvidence", () => {
  test("defaults to true (opt-out) and resolveRequireFanoutEvidence reflects it", () => {
    // Default-on: enforcement is ON unless explicitly disabled. The `!== false`
    // resolver semantics keep opt-out robust for programmatically-built config.
    assert.equal(resolveRequireFanoutEvidence({}), true);
    assert.equal(resolveRequireFanoutEvidence({ gates: {} }), true);
    assert.equal(resolveRequireFanoutEvidence({ gates: { requireFanoutEvidence: true } }), true);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { draft: {} } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.requireFanoutEvidence, true);
    assert.equal(resolveRequireFanoutEvidence(parsed.data), true);
  });

  test("opt-out: explicit requireFanoutEvidence: false disables enforcement", () => {
    assert.equal(resolveRequireFanoutEvidence({ gates: { requireFanoutEvidence: false } }), false);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { requireFanoutEvidence: false } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.requireFanoutEvidence, false);
    assert.equal(resolveRequireFanoutEvidence(parsed.data), false);
  });

  test("accepts requireFanoutEvidence: true in full and file schemas", () => {
    const full = DevLoopConfigSchema.safeParse({ version: 1, gates: { requireFanoutEvidence: true } });
    assert.equal(full.success, true);
    assert.equal(full.data.gates.requireFanoutEvidence, true);
    assert.equal(resolveRequireFanoutEvidence(full.data), true);

    const file = FileConfigSchema.safeParse({ version: 1, gates: { requireFanoutEvidence: true } });
    assert.equal(file.success, true);
    assert.equal(file.data.gates.requireFanoutEvidence, true);
  });

  test("rejects non-boolean requireFanoutEvidence", () => {
    const bad = DevLoopConfigSchema.safeParse({ version: 1, gates: { requireFanoutEvidence: "yes" } });
    assert.equal(bad.success, false);
  });
});

describe("gates.requireFanoutProvenance", () => {
  test("defaults to false (opt-in) and resolveRequireFanoutProvenance reflects it", () => {
    // Default-OFF: strict === true resolver, so absent/undefined config is false.
    assert.equal(resolveRequireFanoutProvenance({}), false);
    assert.equal(resolveRequireFanoutProvenance({ gates: {} }), false);
    assert.equal(resolveRequireFanoutProvenance({ gates: { requireFanoutProvenance: false } }), false);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { draft: {} } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.requireFanoutProvenance, false);
    assert.equal(resolveRequireFanoutProvenance(parsed.data), false);
  });

  test("opt-in: explicit requireFanoutProvenance: true enables enforcement", () => {
    assert.equal(resolveRequireFanoutProvenance({ gates: { requireFanoutProvenance: true } }), true);
    const full = DevLoopConfigSchema.safeParse({ version: 1, gates: { requireFanoutProvenance: true } });
    assert.equal(full.success, true);
    assert.equal(full.data.gates.requireFanoutProvenance, true);
    assert.equal(resolveRequireFanoutProvenance(full.data), true);
    const file = FileConfigSchema.safeParse({ version: 1, gates: { requireFanoutProvenance: true } });
    assert.equal(file.success, true);
    assert.equal(file.data.gates.requireFanoutProvenance, true);
  });

  test("rejects non-boolean requireFanoutProvenance", () => {
    const bad = DevLoopConfigSchema.safeParse({ version: 1, gates: { requireFanoutProvenance: "yes" } });
    assert.equal(bad.success, false);
  });

  test("floor constant is 2 (smallest count that is not a single agent)", () => {
    assert.equal(FANOUT_PROVENANCE_MIN_REVIEWERS, 2);
  });
});

describe("gates.rejectForeignAngles (#1196)", () => {
  test("defaults to true (fail-closed) when absent", () => {
    assert.equal(resolveRejectForeignAngles({}), true);
    assert.equal(resolveRejectForeignAngles({ gates: {} }), true);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { draft: {} } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.rejectForeignAngles, true);
    assert.equal(resolveRejectForeignAngles(parsed.data), true);
  });

  test("opt-out: explicit rejectForeignAngles: false switches to warn-only", () => {
    assert.equal(resolveRejectForeignAngles({ gates: { rejectForeignAngles: false } }), false);
    const full = DevLoopConfigSchema.safeParse({ version: 1, gates: { rejectForeignAngles: false } });
    assert.equal(full.success, true);
    assert.equal(resolveRejectForeignAngles(full.data), false);
  });

  test("rejects non-boolean rejectForeignAngles", () => {
    const bad = DevLoopConfigSchema.safeParse({ version: 1, gates: { rejectForeignAngles: "yes" } });
    assert.equal(bad.success, false);
  });
});

describe("resolveGateAngleContract (#1196 — shared angle enforcement contract)", () => {
  test("returns exclude-filtered mandatory angles + the resolveGateAngles pool by default", () => {
    const config = {
      gates: { preApproval: { angles: ["dry", "kiss", { name: "pr-checklist", mandatory: true }] } },
    };
    const { mandatoryAngles, pool } = resolveGateAngleContract(config, "preApproval");
    assert.deepEqual(mandatoryAngles, ["pr-checklist"]);
    assert.deepEqual(pool, ["pr-checklist", "dry", "kiss", "threat-model"]);
  });

  test("an excluded mandatory angle is dropped from BOTH sides (no missing-mandatory/foreign deadlock)", () => {
    const config = {
      gates: {
        preApproval: {
          angles: [
            "dry",
            "kiss",
            { name: "pr-checklist", mandatory: true },
            { name: "yagni", mandatory: true, enabled: false },
          ],
        },
      },
    };
    const { mandatoryAngles, pool } = resolveGateAngleContract(config, "preApproval");
    // yagni is neither required (missing-mandatory) nor allowed (foreign):
    // it simply leaves the contract, so a fanout write omitting it passes.
    assert.deepEqual(mandatoryAngles, ["pr-checklist"]);
    assert.ok(!pool.includes("yagni"));
  });

  test("additiveAngles widens the pool to the global lens catalog, excludeAngles still a hard ceiling", () => {
    const config = {
      gates: {
        anglePool: ["dry", "kiss", "catalog-extra", "catalog-blocked"],
        preApproval: {
          angles: ["dry", { name: "catalog-blocked", enabled: false }],
          dynamic: { additive: true },
        },
      },
    };
    const { pool } = resolveGateAngleContract(config, "preApproval");
    assert.ok(pool.includes("catalog-extra"), "additively-selectable catalog angle must be in the enforcement pool");
    assert.ok(!pool.includes("catalog-blocked"), "excludeAngles caps additive widening");
    // Without additiveAngles the catalog angle stays foreign.
    const strict = resolveGateAngleContract({
      gates: { anglePool: ["dry", "catalog-extra"], preApproval: { angles: ["dry"] } },
    }, "preApproval");
    assert.ok(!strict.pool.includes("catalog-extra"));
  });

  test("null pool passes through when the gate configures no angles at all", () => {
    const { mandatoryAngles, pool } = resolveGateAngleContract({ version: 1 }, "draft");
    assert.deepEqual(mandatoryAngles, []);
    assert.equal(pool, null);
  });
});

describe("gates.maxFanoutReviewers", () => {
  test("defaults to 8 when absent (parsed schema)", () => {
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { draft: {} } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.maxFanoutReviewers, 8);
  });

  test("honors a configured override in full and file schemas", () => {
    const full = DevLoopConfigSchema.safeParse({ version: 1, gates: { maxFanoutReviewers: 4 } });
    assert.equal(full.success, true);
    assert.equal(full.data.gates.maxFanoutReviewers, 4);

    const file = FileConfigSchema.safeParse({ version: 1, gates: { maxFanoutReviewers: 12 } });
    assert.equal(file.success, true);
    assert.equal(file.data.gates.maxFanoutReviewers, 12);
  });

  test("rejects non-positive / non-integer / out-of-range maxFanoutReviewers", () => {
    assert.equal(DevLoopConfigSchema.safeParse({ version: 1, gates: { maxFanoutReviewers: 0 } }).success, false);
    assert.equal(DevLoopConfigSchema.safeParse({ version: 1, gates: { maxFanoutReviewers: 2.5 } }).success, false);
    assert.equal(DevLoopConfigSchema.safeParse({ version: 1, gates: { maxFanoutReviewers: 65 } }).success, false);
  });
});

describe("removed localPlanning key (#1404 — 1.0 hard break)", () => {
  test("a config carrying a localPlanning block is now rejected as an unknown key", () => {
    const input = { version: 1, localPlanning: { plansDir: "docs/phases/" } };
    assert.equal(DevLoopConfigSchema.safeParse(input).success, false);
    assert.equal(FileConfigSchema.safeParse(input).success, false);
  });
});

describe("gates.postFindingsComments", () => {
  test("defaults to false (opt-in) and resolveGatePostFindingsComments reflects it", () => {
    // Default-off: the comment renders findings the round's verdict review
    // already carries. The `=== true` resolver semantics keep the opt-in robust
    // for programmatically-built config that bypasses schema defaulting.
    assert.equal(resolveGatePostFindingsComments({}), false);
    assert.equal(resolveGatePostFindingsComments({ gates: {} }), false);
    assert.equal(resolveGatePostFindingsComments({ gates: { postFindingsComments: false } }), false);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { draft: {} } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.postFindingsComments, false);
    assert.equal(resolveGatePostFindingsComments(parsed.data), false);
  });

  test("opt-in: explicit postFindingsComments: true posts the second surface", () => {
    assert.equal(resolveGatePostFindingsComments({ gates: { postFindingsComments: true } }), true);
    const parsed = DevLoopConfigSchema.safeParse({ version: 1, gates: { postFindingsComments: true } });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.gates.postFindingsComments, true);
    assert.equal(resolveGatePostFindingsComments(parsed.data), true);
  });

  test("accepts postFindingsComments in full and file schemas", () => {
    const full = DevLoopConfigSchema.safeParse({ version: 1, gates: { postFindingsComments: true } });
    assert.equal(full.success, true);
    assert.equal(full.data.gates.postFindingsComments, true);

    const file = FileConfigSchema.safeParse({ version: 1, gates: { postFindingsComments: false } });
    assert.equal(file.success, true);
    assert.equal(file.data.gates.postFindingsComments, false);
  });

  test("rejects non-boolean postFindingsComments", () => {
    const bad = DevLoopConfigSchema.safeParse({ version: 1, gates: { postFindingsComments: "yes" } });
    assert.equal(bad.success, false);
  });
});

// ============================================================================
// Model-tier resolution — resolveRoleModel (both harnesses)
// ============================================================================

describe("resolveRoleModel — built-in policy, both harnesses", () => {
  // Zero-config resolution table: 7 roles + a critical angle, on claude and pi.
  const cases = [
    // [role, claude, pi]
    ["developer", "opus", null],
    ["docs", "opus", null],
    ["fixer", "opus", null],
    ["quality", "opus", null],
    ["refiner", "opus", null],
    ["review", "opus", null],
    // Pre-PR reviewer (issue #2305): built-in high tier, so opus/null with zero
    // config; operators opt into a concrete per-harness model in .devloops.
    ["pre-push-reviewer", "opus", null],
    ["dev-loop", null, null], // inherit
    ["gate-coordinator", null, null], // inherit
    // A critical gate angle resolves high via its `review` persona.
    ["correctness", "opus", null],
    ["renderer-security", "opus", null],
  ];
  for (const [role, claude, pi] of cases) {
    test(`${role}: claude=${claude} pi=${pi} (zero config)`, () => {
      assert.equal(resolveRoleModel({}, { role, harness: "claude" }), claude);
      assert.equal(resolveRoleModel({}, { role, harness: "pi" }), pi);
    });
  }

  test("zero-config on Pi is a genuine no-op for every role", () => {
    for (const [role] of cases) {
      assert.equal(resolveRoleModel({}, { role, harness: "pi" }), null, `${role} must be null on pi`);
    }
  });

  test("Codex inherits even when Pi and Claude review models are configured", () => {
    const config = { models: { tiers: { high: { claude: "opus", pi: "pi-review" } } } };
    assert.equal(resolveRoleModel(config, { role: "correctness", harness: "claude", kind: "angle" }), "opus");
    assert.equal(resolveRoleModel(config, { role: "correctness", harness: "pi", kind: "angle" }), "pi-review");
    assert.equal(resolveRoleModel(config, { role: "correctness", harness: "codex", kind: "angle" }), null);
  });

  test("a Claude angle falls back to the repo review override before the built-in tier", () => {
    const angle = (models, harness = "claude", name = "correctness") => resolveRoleModel({ models }, { role: name, harness, kind: "angle" });
    assert.equal(angle({ roleTiers: { review: "low" }, tiers: { low: { claude: "sonnet" } } }), "sonnet");
    assert.equal(angle({ roles: { review: "haiku" } }), "haiku");
    assert.equal(angle({ roles: { review: "haiku" } }, "pi"), null);
    assert.equal(angle({}, "pi"), null);
  });

  test("a gate-scoped angle lookup prefers its own gate's entry over an earlier gate", () => {
    const config = { models: { tiers: { low: { claude: "sonnet" }, high: { claude: "opus" } } }, gates: { draft: { angles: [{ name: "correctness", tier: "low" }] }, preApproval: { angles: [{ name: "correctness", tier: "high" }] } } };
    const model = (gate) => resolveRoleModel(config, { role: "correctness", harness: "claude", kind: "angle", gate });
    assert.equal(model(undefined), "sonnet");
    assert.equal(model("draft"), "sonnet");
    assert.equal(model("preApproval"), "opus");
  });

  test("a gate-scoped angle lookup on Pi prefers its own gate's entry", () => {
    const config = { gates: { draft: { angles: [{ name: "correctness", model: "gpt-5" }] }, preApproval: { angles: [{ name: "correctness" }] } } };
    const model = (gate) => resolveRoleModel(config, { role: "correctness", harness: "pi", kind: "angle", gate });
    assert.equal(model("draft"), "gpt-5");
    assert.notEqual(model("preApproval"), "gpt-5");
  });

  test("a Claude angle tier beats models.roles.review, a concrete angle model applies on Pi only, and Codex stays null", () => {
    const withAngle = (entry, models = {}) => ({ models: { tiers: { low: { claude: "sonnet", pi: "pi-low" } }, ...models }, gates: { draft: { angles: [{ name: "correctness", ...entry }] } } });
    const angle = (config, harness) => resolveRoleModel(config, { role: "correctness", harness, kind: "angle" });
    assert.equal(angle(withAngle({ tier: "low" }, { roles: { review: "haiku" } }), "claude"), "sonnet");
    const concrete = withAngle({ model: "gpt-5" }, { roles: { review: "haiku" } });
    assert.equal(angle(concrete, "pi"), "gpt-5");
    assert.equal(angle(concrete, "claude"), "haiku", "Claude ignores the harness-specific concrete model and falls back to the review override");
    assert.equal(angle(withAngle({ model: "gpt-5" }), "claude"), "opus");
    assert.equal(angle(withAngle({ tier: "low", model: "gpt-5" }), "claude"), "sonnet");
    assert.equal(angle(withAngle({ tier: "low", model: "gpt-5" }), "codex"), null);
    assert.equal(angle({ models: { roles: { correctness: "gpt-5" }, roleTiers: { correctness: "low" } } }, "claude"), "opus", "models.roles[angle] is never read for a gate angle");
  });

  test("a consumer low tier of sonnet reaches every low-tier role, dev-loop and gate-coordinator, and leaves review roles high", () => {
    const config = {
      models: {
        tiers: { low: { claude: "sonnet" } },
        roleTiers: { "dev-loop": "low", "gate-coordinator": "low" },
      },
    };
    for (const role of ["developer", "fixer", "docs", "quality", "dev-loop", "gate-coordinator"]) {
      assert.equal(resolveRoleModel(config, { role, harness: "claude" }), "sonnet", role);
      assert.equal(resolveRoleModel(config, { role, harness: "pi" }), null, `${role} on pi is unchanged`);
    }
    for (const role of ["review", "refiner", "pre-push-reviewer"]) {
      assert.equal(resolveRoleModel(config, { role, harness: "claude" }), "opus", role);
    }
    assert.equal(resolveRoleModel(config, { role: "correctness", harness: "claude", kind: "angle" }), "opus");
  });

  test("the retired pre-PR-reviewer role has no built-in tier (resolves like an unknown role)", () => {
    for (const harness of ["claude", "pi"]) {
      assert.equal(
        resolveRoleModel({}, { role: "pre-PR-reviewer", harness }),
        resolveRoleModel({}, { role: "no-such-role", harness }),
        `pre-PR-reviewer on ${harness}`,
      );
    }
  });

  test("null/unknown harness and empty role resolve null (fail closed)", () => {
    assert.equal(resolveRoleModel({}, { role: "developer", harness: "openai" }), null);
    assert.equal(resolveRoleModel({}, { role: "developer" }), null);
    assert.equal(resolveRoleModel({}, { role: "", harness: "claude" }), null);
    assert.equal(resolveRoleModel({}), null);
  });

  test("models.roles concrete override beats the tier on both harnesses", () => {
    const config = { models: { roles: { developer: "gpt-5" } } };
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "claude" }), "gpt-5");
    // Precedence holds on Pi even though the built-in Pi tier is null.
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "pi" }), "gpt-5");
  });

  test("models.roleTiers override retargets a role's tier", () => {
    // Built-in low and high both map to opus on Claude; a distinct low id makes
    // the retarget observable.
    const config = { models: { tiers: { low: { claude: "sonnet" } }, roleTiers: { developer: "high", review: "low" } } };
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "claude" }), "opus");
    assert.equal(resolveRoleModel(config, { role: "review", harness: "claude" }), "sonnet");
  });

  test("explicit roleTiers can downgrade a critical angle (no silent downgrade otherwise)", () => {
    // Default: correctness stays high.
    assert.equal(resolveRoleModel({}, { role: "correctness", harness: "claude" }), "opus");
    // Explicit opt-in only.
    const config = { models: { tiers: { low: { claude: "sonnet" } }, roleTiers: { correctness: "low" } } };
    assert.equal(resolveRoleModel(config, { role: "correctness", harness: "claude" }), "sonnet");
  });

  test("operator-set Pi tier ids make Pi resolve concretely", () => {
    const config = { models: { tiers: { low: { claude: "sonnet", pi: "haiku" }, high: { claude: "opus", pi: "sonnet" } } } };
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "pi" }), "haiku");
    assert.equal(resolveRoleModel(config, { role: "review", harness: "pi" }), "sonnet");
    // Claude side unchanged.
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "claude" }), "sonnet");
  });

  test("a partial tier override (pi only) preserves the built-in Claude mapping", () => {
    // Setting only the Pi id for a tier must not erase the built-in Claude id
    // for that tier — the two harness keys are deep-merged per alias.
    const config = { models: { tiers: { low: { pi: "somePiId" } } } };
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "pi" }), "somePiId");
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "claude" }), "opus");
  });

  test("pre-push-reviewer role: per-harness opt-in via tiers/roleTiers (issue #2305)", () => {
    // Mirrors this repo's .devloops opt-in: Fable on Claude only, Pi inherits.
    const config = {
      models: {
        tiers: { "pre-pr-strong": { claude: "fable" } },
        roleTiers: { "pre-push-reviewer": "pre-pr-strong" },
      },
    };
    assert.equal(resolveRoleModel(config, { role: "pre-push-reviewer", harness: "claude" }), "fable");
    // Pi has no entry in the tier → null (inherit/default), keeping it harness-agnostic.
    assert.equal(resolveRoleModel(config, { role: "pre-push-reviewer", harness: "pi" }), null);
    // Zero config: built-in high tier is a null no-op on Pi, opus on Claude.
    assert.equal(resolveRoleModel({}, { role: "pre-push-reviewer", harness: "pi" }), null);
    assert.equal(resolveRoleModel({}, { role: "pre-push-reviewer", harness: "claude" }), "opus");
  });

  test("inherit tier resolves null on both harnesses", () => {
    const config = { models: { roleTiers: { developer: "inherit" } } };
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "claude" }), null);
    assert.equal(resolveRoleModel(config, { role: "developer", harness: "pi" }), null);
  });
});

// ============================================================================
// This repo's .devloops — docs/quality keep the built-in role policy
// ============================================================================

describe("this repo's .devloops — docs and quality keep the built-in role policy", () => {
  // Read THIS repo's real .devloops, not a synthetic fixture. The per-role
  // model mapping itself is pinned in test/contracts/devloops-tier-config.test.mjs.
  const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

  test("docs and quality keep their builtin resolution (not re-tiered in .devloops)", async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: REPO_ROOT });
    assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

    // Expected resolution: the built-in role policy mapped through THIS repo's
    // own tier mappings. Comparing against zero-config would instead false-fail
    // on a documented repo-level retune of the shared `low` tier, even though
    // neither role was re-tiered.
    const builtinRolePolicyWithRepoTiers = { models: { tiers: config.models.tiers } };
    for (const role of ["docs", "quality"]) {
      assert.equal(config.models.roleTiers?.[role], undefined, `.devloops must not re-tier ${role}`);
      assert.equal(config.models.roles?.[role], undefined, `.devloops must not pin a concrete ${role} model`);
      for (const harness of ["claude", "pi"]) {
        assert.equal(
          resolveRoleModel(config, { role, harness }),
          resolveRoleModel(builtinRolePolicyWithRepoTiers, { role, harness }),
          `${role} must keep its built-in tier resolution on ${harness}`,
        );
      }
    }
  });
});

describe("resolveRoleModel — angle vs role disambiguation (kind)", () => {
  // The `docs` name is BOTH a registered gate angle (persona `docs`) and a
  // routine role (→ low). Without a discriminator the angle silently inherited
  // the `docs` writer role's low tier; kind:"angle" forces review quality.
  for (const harness of ["claude", "pi"]) {
    test(`docs ANGLE resolves via the review tier (high), not the docs role — ${harness}`, () => {
      // Built-in low and high are both opus on Claude; a distinct low id makes
      // the provenance observable. Pi: null high-tier no-op, still distinct in
      // provenance from the docs role which is also null on Pi.
      const config = { models: { tiers: { low: { claude: "sonnet" } } } };
      const angle = resolveRoleModel(config, { role: "docs", harness, kind: "angle" });
      const reviewTier = resolveRoleModel(config, { role: "review", harness });
      const docsRole = resolveRoleModel(config, { role: "docs", harness });
      assert.equal(angle, reviewTier, "docs angle must match the review (high) tier");
      if (harness === "claude") assert.notEqual(angle, docsRole);
    });

    test(`docs ROLE still resolves low (unchanged) — ${harness}`, () => {
      assert.equal(
        resolveRoleModel({}, { role: "docs", harness }),
        harness === "claude" ? "opus" : null,
      );
    });

    test(`correctness stays high whether dispatched as angle or auto — ${harness}`, () => {
      const expected = harness === "claude" ? "opus" : null;
      assert.equal(resolveRoleModel({}, { role: "correctness", harness, kind: "angle" }), expected);
      assert.equal(resolveRoleModel({}, { role: "correctness", harness }), expected);
    });

    test(`developer ROLE stays low — ${harness}`, () => {
      assert.equal(
        resolveRoleModel({}, { role: "developer", harness }),
        harness === "claude" ? "opus" : null,
      );
    });
  }

  test("a models.tiers.low.claude override moves every routine role back to sonnet on Claude", () => {
    // ADR 0091: built-in low is opus on Claude; one line restores sonnet.
    const config = { models: { tiers: { low: { claude: "sonnet" } } } };
    for (const role of ["developer", "docs", "fixer", "quality"]) {
      assert.equal(resolveRoleModel(config, { role, harness: "claude" }), "sonnet", role);
    }
    assert.equal(resolveRoleModel(config, { role: "review", harness: "claude" }), "opus");
  });

  test("on Pi with distinct tier ids, the docs ANGLE takes the high tier and the docs ROLE the low tier", () => {
    // Zero-config maps both low and high to null on Pi, so a regression where
    // the angle wrongly took the docs (low) tier would still pass (null===null).
    // Distinct non-null Pi ids per tier make the provenance observable: the
    // angle MUST resolve high and the role low, or this fails.
    const config = { models: { tiers: { low: { pi: "pi-low-model" }, high: { pi: "pi-high-model" } } } };
    assert.equal(
      resolveRoleModel(config, { role: "docs", harness: "pi", kind: "angle" }),
      "pi-high-model",
      "docs angle must resolve via the review (high) tier on Pi",
    );
    assert.equal(
      resolveRoleModel(config, { role: "docs", harness: "pi", kind: "role" }),
      "pi-low-model",
      "docs role must stay on the low tier on Pi",
    );
  });

  test("explicit per-angle `tier` entry beats the review-tier default", () => {
    // `low` is DISTINCT from the angle-path fallback (review → high → opus), so
    // this fails if the entry.tier override is ignored. Angle-level tier
    // overrides now live on the gate's own angle entry (D4), not the removed
    // angle-keyed models.roleTiers map.
    const config = {
      models: { tiers: { low: { claude: "sonnet" } } },
      gates: { draft: { angles: [{ name: "docs", tier: "low" }] } },
    };
    assert.equal(resolveRoleModel(config, { role: "docs", harness: "claude", kind: "angle" }), "sonnet");
    // The role path is unaffected — models.roleTiers (role-keyed) still governs it,
    // and docs already resolves low there by default.
    assert.equal(resolveRoleModel(config, { role: "docs", harness: "claude", kind: "role" }), "sonnet");
  });
});

describe("models.tiers / models.roleTiers schema validation", () => {
  test("accepts tiers + roleTiers alongside roles + conductor", () => {
    const ok = DevLoopConfigSchema.safeParse({
      version: 1,
      models: {
        conductor: "gpt-5",
        roles: { security: "gpt-5" },
        tiers: { low: { claude: "sonnet", pi: null }, high: { claude: "opus", pi: "sonnet" } },
        roleTiers: { developer: "low", review: "high", "dev-loop": "inherit" },
      },
    });
    assert.equal(ok.success, true, ok.success ? "" : JSON.stringify(ok.error?.issues));
  });

  test("rejects an unknown tier alias referenced by roleTiers", () => {
    const bad = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { roleTiers: { developer: "mid" } },
    });
    assert.equal(bad.success, false);
    assert.match(bad.error.issues.map((i) => i.message).join(" "), /unknown model tier alias "mid"/);
  });

  test("rejects the retired pre-PR-reviewer role key with a rename diagnostic", () => {
    for (const models of [{ roleTiers: { "pre-PR-reviewer": "high" } }, { roles: { "pre-PR-reviewer": "opus" } }]) {
      const bad = DevLoopConfigSchema.safeParse({ version: 1, models });
      assert.equal(bad.success, false);
      assert.match(bad.error.issues.map((i) => i.message).join(" "), /renamed to "pre-push-reviewer"/);
    }
  });

  test("accepts a custom tier alias when defined under models.tiers", () => {
    const ok = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { tiers: { mid: { claude: "sonnet" } }, roleTiers: { developer: "mid" } },
    });
    assert.equal(ok.success, true, ok.success ? "" : JSON.stringify(ok.error?.issues));
  });

  test("rejects an unknown harness key inside a tier mapping", () => {
    const bad = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { tiers: { low: { claude: "sonnet", openai: "gpt-5" } } },
    });
    assert.equal(bad.success, false);
  });

  test("FileConfigSchema validates a partial models.tiers/roleTiers block and rejects bad aliases", () => {
    assert.equal(FileConfigSchema.safeParse({ version: 1, models: { roleTiers: { quality: "high" } } }).success, true);
    assert.equal(FileConfigSchema.safeParse({ version: 1, models: { roleTiers: { quality: "bogus" } } }).success, false);
  });

  test("rejects an empty/all-null tier mapping (silent no-op alias)", () => {
    const empty = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { tiers: { mid: {} } },
    });
    assert.equal(empty.success, false);
    assert.match(empty.error.issues.map((i) => i.message).join(" "), /at least one of claude\/pi/);

    const allNull = DevLoopConfigSchema.safeParse({
      version: 1,
      models: { tiers: { mid: { claude: null, pi: null } } },
    });
    assert.equal(allNull.success, false);
  });

  test("accepts a partial tier mapping with only one harness set", () => {
    assert.equal(
      DevLoopConfigSchema.safeParse({ version: 1, models: { tiers: { mid: { pi: "x" } } } }).success,
      true,
    );
    assert.equal(
      DevLoopConfigSchema.safeParse({ version: 1, models: { tiers: { mid: { claude: "y" } } } }).success,
      true,
    );
  });
});

// ── resolveBaseBranch (#1368) ──────────────────────────────────────────────

/** A real (tiny) git repo with one commit, so origin/HEAD auto-detect works. */
function makeGitRepo({ defaultBranch = "main" } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "base-branch-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", defaultBranch);
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "t");
  writeFileSync(path.join(root, "README"), "x");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  // A self-referential "origin" makes `origin/HEAD` resolvable offline.
  git("remote", "add", "origin", root);
  git("fetch", "-q", "origin");
  git("remote", "set-head", "origin", defaultBranch);
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("resolveBaseBranch (#1368)", () => {
  test("configured workflow.baseBranch wins outright, no git probe needed", () => {
    const config = { version: 1, workflow: { baseBranch: "spike/shakapacker-to-vite" } };
    assert.equal(resolveBaseBranch(config, { cwd: "/nonexistent-path-never-a-repo" }), "spike/shakapacker-to-vite");
  });

  test("trims a configured value with incidental whitespace", () => {
    const config = { version: 1, workflow: { baseBranch: "  develop  " } };
    assert.equal(resolveBaseBranch(config, { cwd: "/nonexistent-path-never-a-repo" }), "develop");
  });

  test("normalizes a configured ref to a bare branch (no origin/origin double-prefix)", () => {
    // A user may put a remote/full ref in config; callers prepend origin/, so it
    // must reduce to a bare name first (origin/main -> main, not origin/origin/main).
    const cwd = "/nonexistent-path-never-a-repo";
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "origin/main" } }, { cwd }), "main");
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "refs/heads/develop" } }, { cwd }), "develop");
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "refs/remotes/origin/release" } }, { cwd }), "release");
    // A branch name that merely contains a slash is left intact.
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "spike/vite" } }, { cwd }), "spike/vite");
  });

  test("a prefix-only configured value (normalizes to empty) is treated as unset, never returns \"\"", () => {
    // "origin/" / "refs/heads/" reduce to "" — must fall through to auto-detect
    // (literal "main" fallback on a non-repo cwd), never yield an empty base.
    const cwd = "/nonexistent-path-never-a-repo";
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "origin/" } }, { cwd }), "main");
    assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "refs/heads/" } }, { cwd }), "main");
  });

  test("unset config auto-detects the repo's real default branch (main)", () => {
    const repo = makeGitRepo({ defaultBranch: "main" });
    try {
      assert.equal(resolveBaseBranch({ version: 1 }, { cwd: repo.root }), "main");
      assert.equal(resolveBaseBranch(undefined, { cwd: repo.root }), "main");
    } finally {
      repo.cleanup();
    }
  });

  test("unset config auto-detects a non-main default branch (master)", () => {
    const repo = makeGitRepo({ defaultBranch: "master" });
    try {
      assert.equal(resolveBaseBranch({ version: 1 }, { cwd: repo.root }), "master");
    } finally {
      repo.cleanup();
    }
  });

  test("malformed/empty configured value is treated as unset (falls back to auto-detect)", () => {
    const repo = makeGitRepo({ defaultBranch: "main" });
    try {
      assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "" } }, { cwd: repo.root }), "main");
      assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: "   " } }, { cwd: repo.root }), "main");
      assert.equal(resolveBaseBranch({ version: 1, workflow: { baseBranch: null } }, { cwd: repo.root }), "main");
    } finally {
      repo.cleanup();
    }
  });

  test("no resolvable repo at cwd falls back to the literal \"main\" (never throws)", () => {
    assert.equal(resolveBaseBranch({ version: 1 }, { cwd: "/nonexistent-path-never-a-repo" }), "main");
  });

  test("single config value derives both the origin/-prefixed worktree form and the bare gh/PR form", () => {
    const config = { version: 1, workflow: { baseBranch: "spike/shakapacker-to-vite" } };
    const bare = resolveBaseBranch(config, { cwd: "/nonexistent-path-never-a-repo" });
    // Worktree creation prepends origin/ (a remote ref); gh/PR base flags pass
    // the bare name straight through — both derive from this one resolved value.
    assert.equal(`origin/${bare}`, "origin/spike/shakapacker-to-vite");
    assert.equal(bare, "spike/shakapacker-to-vite");
  });
});

test("resolveGateDispatchMode: legacy defer input escalates against a nice-to-have blocking entry (cross-spelling)", () => {
  const config = {
    version: 1,
    localImplementation: { lightMode: { enabled: true, maxFiles: 2, maxLines: 20 } },
    gates: { preApproval: { blockCleanOnFindingSeverities: ["must-fix", "nice-to-have"] } },
  };
  const result = resolveGateDispatchMode(config, "preApproval", {
    inlineFindingSeverities: ["defer"],
    ...TRIVIAL_FACTS,
  });
  assert.equal(result.mode, "full_fanout");
  assert.equal(result.reason, "escalated");
});

test("gates.fanout.sequential: a .devloops merging it loads cleanly through the zod schema (#1726)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-fanout-seq-"));
  try {
    await writeFile(
      path.join(tmpDir, ".devloops"),
      [
        "version: 1",
        "gates:",
        "  fanout:",
        "    sequential: true",
        "    maxConcurrent: 8",
        "",
      ].join("\n"),
    );
    const { loadDevLoopConfig } = await import("../src/config/config.mjs");
    const result = await loadDevLoopConfig({ repoRoot: tmpDir });
    assert.equal(result.config.gates.fanout.sequential, true);
    assert.equal(resolveFanoutSequential(result.config), true);
    assert.equal(resolveFanoutEffectiveConcurrency(result.config), 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

describe("resolvePostMergeActions (#1457)", () => {
  test("absent postMerge resolves to an empty array", () => {
    assert.deepEqual(resolvePostMergeActions({ version: 1 }), []);
    assert.deepEqual(resolvePostMergeActions(undefined), []);
  });

  test("resolves a full action verbatim, applying defaults for absent optional timing fields", () => {
    const config = {
      version: 1,
      postMerge: { actions: [{ name: "  sync-checkout  ", run: "  git pull  " }] },
    };
    assert.deepEqual(resolvePostMergeActions(config), [
      {
        name: "sync-checkout",
        run: "git pull",
        onlyIfChanged: null,
        verify: null,
        timeoutMs: 120000,
        verifyTimeoutMs: 60000,
        verifyIntervalMs: 2000,
      },
    ]);
  });

  test("passes through onlyIfChanged, verify, and explicit timeouts unchanged", () => {
    const config = {
      version: 1,
      postMerge: {
        actions: [
          {
            name: "restart-service",
            run: "make restart",
            onlyIfChanged: ["src/", "config/"],
            verify: "curl -sf http://localhost:3000/health",
            timeoutMs: 30000,
            verifyTimeoutMs: 15000,
            verifyIntervalMs: 1000,
          },
        ],
      },
    };
    assert.deepEqual(resolvePostMergeActions(config), [
      {
        name: "restart-service",
        run: "make restart",
        onlyIfChanged: ["src/", "config/"],
        verify: "curl -sf http://localhost:3000/health",
        timeoutMs: 30000,
        verifyTimeoutMs: 15000,
        verifyIntervalMs: 1000,
      },
    ]);
  });

  test("preserves declared order across multiple actions", () => {
    const config = {
      version: 1,
      postMerge: {
        actions: [
          { name: "a", run: "run-a" },
          { name: "b", run: "run-b" },
          { name: "c", run: "run-c" },
        ],
      },
    };
    assert.deepEqual(resolvePostMergeActions(config).map((a) => a.name), ["a", "b", "c"]);
  });

  test("filters out a malformed action (blank name/run) rather than throwing", () => {
    const config = {
      version: 1,
      postMerge: { actions: [{ name: "", run: "git pull" }, { name: "ok", run: "git pull" }] },
    };
    assert.deepEqual(resolvePostMergeActions(config).map((a) => a.name), ["ok"]);
  });
});

// ── Copilot convergence: converged-once only; the strict key was removed ────

test("refinement.requireCopilotConvergenceAtLatestHead is removed: a config that sets it fails validation naming the key", () => {
  const parsed = DevLoopConfigSchema.parse({ version: 1, refinement: { fanOut: 3, mode: "parallel" } });
  assert.equal("requireCopilotConvergenceAtLatestHead" in parsed.refinement, false);
  for (const value of [true, false]) {
    const removed = DevLoopConfigSchema.safeParse({ version: 1, refinement: { fanOut: 3, mode: "parallel", requireCopilotConvergenceAtLatestHead: value } });
    assert.equal(removed.success, false);
    assert.match(removed.error.issues.map((issue) => issue.message).join("\n"), /requireCopilotConvergenceAtLatestHead/);
  }
});

describe("classify config", () => {
  const valid = {
    version: 1,
    classify: {
      extensions: { code: [".vue", ".svelte"], asset: [".avif"] },
      paths: [{ pattern: "site/assets/**", kind: "asset" }],
    },
  };

  test("accepts extensions and paths, and both keys are optional", () => {
    assert.ok(DevLoopConfigSchema.safeParse(valid).success);
    assert.ok(FileConfigSchema.safeParse(valid).success);
    assert.ok(DevLoopConfigSchema.safeParse({ version: 1, classify: {} }).success);
    assert.ok(DevLoopConfigSchema.safeParse({ version: 1, classify: { paths: valid.classify.paths } }).success);
  });

  test("rejects unknown and bogus kinds in extensions and paths", () => {
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { extensions: { unknown: [".x"] } } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { extensions: { bogus: [".x"] } } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { paths: [{ pattern: "a/**", kind: "unknown" }] } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { paths: [{ pattern: "a/**", kind: "bogus" }] } }).success);
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { other: 1 } }).success);
  });

  test("rejects malformed extensions", () => {
    for (const ext of ["svg", ".a.b", ".a/b", ".a\\b", ".", ".vue ", ". vue"]) {
      assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { extensions: { asset: [ext] } } }).success, ext);
    }
  });

  test("rejects path patterns that are not repo-relative", () => {
    for (const pattern of ["./a/**", "/a/**", "a/", " a/**", "a/** ", "a//b", "a/../b", "a/./b", "..", ".\\a", "a\\"]) {
      assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { paths: [{ pattern, kind: "code" }] } }).success, pattern);
    }
  });

  test("accepts repo-relative path patterns", () => {
    for (const pattern of ["**/foo", "site/assets/**", "**", "a/*.png"]) {
      assert.ok(FileConfigSchema.safeParse({ version: 1, classify: { paths: [{ pattern, kind: "code" }] } }).success, pattern);
    }
  });

  test("rejects the same extension under two kinds, case-insensitively", () => {
    assert.ok(!FileConfigSchema.safeParse({ version: 1, classify: { extensions: { code: [".vue"], asset: [".VUE"] } } }).success);
    assert.ok(FileConfigSchema.safeParse({ version: 1, classify: { extensions: { code: [".vue", ".VUE"] } } }).success);
  });

  test("lowercases extensions at load", () => {
    const r = FileConfigSchema.safeParse({ version: 1, classify: { extensions: { code: [".VUE"] } } });
    assert.ok(r.success);
    assert.deepEqual(r.data.classify.extensions.code, [".vue"]);
  });

  test("asset is accepted as an angle kind and a tier match kind", () => {
    const gates = {
      draft: {
        angles: [{ name: "assets-check", kinds: ["asset"] }],
        tiers: [{ name: "assets", match: { kinds: ["asset"] }, angles: ["assets-check"] }],
      },
    };
    assert.ok(FileConfigSchema.safeParse({ version: 1, gates }).success);
  });
});

describe("gates.size.planningBand", () => {
  test("minLoc accepts an override and 0, and rejects a negative or unknown key", () => {
    assert.equal(DevLoopConfigSchema.parse({ version: 1, gates: { size: { planningBand: { minLoc: 90 } } } }).gates.size.planningBand.minLoc, 90);
    assert.equal(DevLoopConfigSchema.parse({ version: 1, gates: { size: { planningBand: { minLoc: 0 } } } }).gates.size.planningBand.minLoc, 0);
    assert.ok(!DevLoopConfigSchema.safeParse({ version: 1, gates: { size: { planningBand: { minLoc: -1 } } } }).success);
    assert.ok(!DevLoopConfigSchema.safeParse({ version: 1, gates: { size: { planningBand: { maxLoc: 400 } } } }).success);
  });

  test("a .devloops that sets minLoc still loads with no error, and its description says it has no effect", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-planning-band-"));
    try {
      await writeFile(path.join(dir, ".devloops"), "version: 1\ngates:\n  size:\n    planningBand:\n      minLoc: 90\n", "utf8");
      const { config, errors } = await loadDevLoopConfig({ repoRoot: dir });
      assert.deepEqual(errors, []);
      assert.equal(config.gates.size.planningBand.minLoc, 90);
      const description = DevLoopConfigSchema.shape.gates.unwrap().shape.size.unwrap().shape.planningBand.unwrap().shape.minLoc.description;
      assert.match(description, /no effect/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("lightModeCapState: weighted LOC or non-doc file count decides over; invalid LOC is reported, never over", () => {
  const t = { maxFiles: 2, maxLines: 20 };
  assert.deepEqual(lightModeCapState(lightConfig(), t, { changedFiles: ["a.mjs", "d.md"], sizeOutcome: { wholeLogicLoc: 20 } }), { over: false, locValid: true });
  assert.equal(lightModeCapState(lightConfig(), t, { changedFiles: ["a.mjs"], sizeOutcome: { wholeLogicLoc: 21 } }).over, true);
  assert.equal(lightModeCapState(lightConfig(), t, { changedFiles: ["a.mjs", "b.mjs", "c.mjs"], sizeOutcome: { wholeLogicLoc: 1 } }).over, true);
  for (const sizeOutcome of [null, {}, { wholeLogicLoc: -1 }, { wholeLogicLoc: NaN }]) {
    assert.deepEqual(lightModeCapState(lightConfig(), t, { changedFiles: ["a.mjs"], sizeOutcome }), { over: false, locValid: false });
  }
  assert.equal(touchesConfigSource([".devloops", "a.mjs"]), true);
  assert.equal(touchesConfigSource(["a.mjs"]), false);
});

describe("version-only manifest exemption (GATE-EXEC-PROPORTIONALITY)", () => {
  const manifest = (over = {}) => JSON.stringify({
    name: "x",
    version: "1.0.0",
    scripts: { test: "t" },
    dependencies: { "@dev-loops/core": "^1.0.0", yaml: "^2.0.0" },
    ...over,
  });
  const withDeps = (deps, version = "1.0.0") => manifest({ version, dependencies: deps });
  const base = manifest();

  test("a version-only change is accepted", () => {
    assert.equal(isVersionOnlyManifestChange(base, manifest({ version: "1.1.0" })), true);
  });

  test("a version plus first-party pin change is accepted (caret and exact, prerelease)", () => {
    assert.equal(isVersionOnlyManifestChange(base, withDeps({ "@dev-loops/core": "^1.1.0", yaml: "^2.0.0" }, "1.1.0")), true);
    const plugin = JSON.stringify({ version: "1.0.0", dependencies: { "dev-loops": "1.0.0" } });
    assert.equal(isVersionOnlyManifestChange(plugin, JSON.stringify({ version: "1.1.0-rc.1", dependencies: { "dev-loops": "1.1.0-rc.1" } })), true);
  });

  test("any other changed key is rejected", () => {
    assert.equal(isVersionOnlyManifestChange(base, withDeps({ "@dev-loops/core": "^1.0.0", yaml: "^3.0.0" })), false);
    assert.equal(isVersionOnlyManifestChange(base, withDeps({ "@dev-loops/core": "^1.0.0", yaml: "^2.0.0", zod: "^4.0.0" })), false);
    for (const key of ["scripts", "bin", "files", "engines"]) {
      assert.equal(isVersionOnlyManifestChange(base, manifest({ version: "1.1.0", [key]: { changed: "1" } })), false, key);
    }
  });

  test("a changed head version must be plain semver, an unchanged object version is rejected, and a prerelease semver is accepted",() => {
    const { version: _omitted, ...noVersion } = JSON.parse(base);
    assert.equal(isVersionOnlyManifestChange(base, JSON.stringify(noVersion)), false, "deleted");
    for (const version of [2, { v: "1.1.0" }, "next", "^1.1.0", null]) {
      assert.equal(isVersionOnlyManifestChange(base, manifest({ version })), false, JSON.stringify(version));
    }
    assert.equal(isVersionOnlyManifestChange(manifest({ version: { v: "1" } }), manifest({ version: { v: "1" } })), false, "unchanged object");
    assert.equal(isVersionOnlyManifestChange(base, manifest({ version: "1.1.0-rc.1+b2" })), true);
  });

  test("a pin that is not ^?<semver> is rejected", () => {
    for (const pin of ["file:../x", "github:owner/repo", "https://example.com/x.tgz", "*", "~1.1.0", "1.1"]) {
      assert.equal(isVersionOnlyManifestChange(base, withDeps({ "@dev-loops/core": pin, yaml: "^2.0.0" }, "1.1.0")), false, pin);
    }
  });

  test("a first-party entry added or removed is rejected", () => {
    assert.equal(isVersionOnlyManifestChange(base, withDeps({ yaml: "^2.0.0" })), false);
    assert.equal(isVersionOnlyManifestChange(base, withDeps({ "@dev-loops/core": "^1.0.0", "dev-loops": "1.0.0", yaml: "^2.0.0" })), false);
  });

  test("text that is not a plain object at base or head is rejected", () => {
    for (const bad of ["{not json", "null", "[]", "\"s\"", ""]) {
      assert.equal(isVersionOnlyManifestChange(bad, base), false, `base ${bad}`);
      assert.equal(isVersionOnlyManifestChange(base, bad), false, `head ${bad}`);
    }
  });

  test("touchesRiskPath skips only the package.json globs for a listed manifest", () => {
    assert.equal(touchesRiskPath(["package.json"], [], ["package.json"]), false);
    assert.equal(touchesRiskPath(["packages/core/package.json", ".claude/package.json"], [], ["packages/core/package.json", ".claude/package.json"]), false);
    assert.equal(touchesRiskPath(["package.json"], [], []), true);
    assert.equal(touchesRiskPath(["package.json"]), true);
    assert.equal(touchesRiskPath(["packages/core/package.json"], [], ["package.json"]), true);
  });

  test("a listed manifest that matches another shipped glob or an additive glob still touches", () => {
    assert.equal(touchesRiskPath(["scripts/release/package.json"], [], ["scripts/release/package.json"]), true);
    assert.equal(touchesRiskPath(["package.json"], ["package.json"], ["package.json"]), true);
    assert.equal(touchesRiskPath(["pkg/package.json"], ["pkg/**"], ["pkg/package.json"]), true);
  });

  test("a listed manifest does not exempt other files in the diff", () => {
    assert.equal(touchesRiskPath(["package.json", "scripts/loop/check-size-budget.mjs"], [], ["package.json"]), true);
  });

  test("resolveGateDispatchMode and resolveReviewProportionality honor versionOnlyManifests and default to risk_path_touch", () => {
    const facts = { changedFiles: ["package.json"], sizeOutcome: { outcome: "pass", wholeLogicLoc: 0, tierLogicLoc: { t1: 0 } } };
    assert.equal(resolveGateDispatchMode(lightConfig(), "draft", facts).reason, "risk_path_touch");
    assert.equal(resolveGateDispatchMode(lightConfig(), "draft", { ...facts, versionOnlyManifests: ["package.json"] }).mode, "inline");
    assert.equal(resolveReviewProportionality(lightConfig(), "draft", facts).floors.riskPath, true);
    assert.equal(resolveReviewProportionality(lightConfig(), "draft", { ...facts, versionOnlyManifests: ["package.json"] }).floors.riskPath, false);
  });
});

test("refinement.secondModel accepts pi only, and this repository's .devloops sets it", async () => {
  for (const [value, ok] of [["pi", true], ["claude", false], ["codex", false], ["true", false], ['""', false]]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "second-model-key-"));
    try {
      await writeFile(path.join(dir, ".devloops"), `version: 1\nrefinement:\n  secondModel: ${value}\n`);
      const { errors } = await loadDevLoopConfig({ repoRoot: dir });
      assert.equal(errors.length === 0, ok, `${value}: ${JSON.stringify(errors)}`);
      if (!ok) assert.ok(JSON.stringify(errors).includes("refinement.secondModel"), value);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const repo = await loadDevLoopConfig({ repoRoot: fileURLToPath(new URL("../../..", import.meta.url)) });
  assert.deepEqual(repo.errors, []);
  assert.equal(repo.config.refinement.secondModel, "pi");
});

describe("refinement.personas", () => {
  const load = async (devloops) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "devloop-config-personas-"));
    try {
      await writeFile(path.join(tmpDir, ".devloops"), devloops);
      const { loadDevLoopConfig } = await import("../src/config/config.mjs");
      return await loadDevLoopConfig({ repoRoot: tmpDir });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  };
  const persona = (id, extra = "") => `    - id: ${id}\n      device: desktop\n      brief: Uses it.${extra}\n`;

  test("a config without the key resolves to the three shipped personas", async () => {
    const result = await load("version: 1\n");
    assert.deepEqual(result.errors, []);
    const personas = result.config.refinement.personas;
    assert.deepEqual(personas.map((p) => p.id), ["desktop-user", "phone-user", "screen-reader-user"]);
    assert.match(personas[2].brief, /screen reader or keyboard only/);
  });

  test("a repository layer replaces the whole default list", async () => {
    const result = await load(`version: 1\nrefinement:\n  personas:\n${persona("a")}${persona("b")}`);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.config.refinement.personas.map((p) => p.id), ["a", "b"]);
  });

  test("an empty list loads", async () => {
    const result = await load("version: 1\nrefinement:\n  personas: []\n");
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.config.refinement.personas, []);
  });

  const invalid = {
    "an unknown field (assistiveTech)": [persona("a", "\n      assistiveTech: nvda"), "refinement.personas.0"],
    "a missing id": ["    - device: desktop\n      brief: x\n", "refinement.personas.0.id"],
    "a missing device": ["    - id: a\n      brief: x\n", "refinement.personas.0.device"],
    "a missing brief": ["    - id: a\n      device: desktop\n", "refinement.personas.0.brief"],
    "a device other than desktop or phone": ["    - id: a\n      device: tablet\n      brief: x\n", "refinement.personas.0.device"],
    "a duplicate id": [`${persona("a")}${persona("a")}`, "refinement.personas.1.id"],
    "more than 10 entries": [Array.from({ length: 11 }, (_, i) => persona(`p${i}`)).join(""), "refinement.personas"],
  };
  for (const [name, [body, keyPath]] of Object.entries(invalid)) {
    test(`${name} fails the load with the key path`, async () => {
      const result = await load(`version: 1\nrefinement:\n  personas:\n${body}`);
      assert.ok(result.errors.length > 0, "expected a load error");
      assert.ok(JSON.stringify(result.errors).includes(keyPath), `errors: ${JSON.stringify(result.errors)}`);
    });
  }
});

test("the shipped deep angle asks whether code outside the diff still uses what the PR removes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "deep-prompt-"));
  try {
    const { config } = await loadDevLoopConfig({ repoRoot: dir });
    const { prompt } = resolveReviewerRole(config, "deep");
    assert.ok(prompt.includes("Does code outside the diff still read or call what this PR removes?"), prompt);
    assert.match(prompt, /`references` entries of `\.adjacentCode\.files`/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
