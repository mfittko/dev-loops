import assert from "node:assert/strict";
import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { renderPiAgent } from "../../extension/pi-agent-render.mjs";
import { loadDevLoopConfig, resolveConductorSettings, resolveGateAngleContract, resolveGateConfig, resolveGateTier, resolveRoleModel } from "@dev-loops/core/config";

// ---------------------------------------------------------------------------
// gates.<gate>.tiers (GATE-EXEC-DIFF-CLASS-TIER) is a plain string array of
// angle names, checked against the gate's angle pool only at RESOLVE time.
// A typo'd angle name silently voids the whole tier match
// (resolveGateTier's angle_outside_pool reason) rather than erroring at
// config-load time. This test loads THIS repo's own merged config (.devloops
// at the worktree root, merged with the shipped extension defaults) and pins
// every configured tier angle against the real resolved pool, so a typo
// fails here rather than silently degrading a gate round to "no tier match"
// at gate time.
// ---------------------------------------------------------------------------

const GATE_KEYS = ["draft", "preApproval"];

test("this repo's Codex coordinators select the high model while shared role tiers and angle dispatch are preserved", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, []);
  const codex = config.models.harnesses.codex;
  const tiers = codex?.tiers;
  for (const tier of ["low", "high", "pre-pr-strong"]) {
    assert.equal(typeof tiers?.[tier]?.model, "string", `${tier} must carry a Codex model`);
    assert.ok(tiers[tier].model.trim(), `${tier} must carry a nonempty Codex model`);
  }
  assert.equal(tiers.dev?.model, tiers.low.model, "the Codex dev tier keeps the low tier model");
  for (const [role, tier] of [["developer", "dev"], ["docs", "low"], ["quality", "low"], ["fixer", "dev"], ["refiner", "high"], ["judge", "high"], ["pre-push-reviewer", "pre-pr-strong"]]) {
    assert.equal(config.models.roleTiers[role] ?? (["docs", "quality"].includes(role) ? "low" : role === "refiner" ? "high" : undefined), tier, `${role} must map to ${tier}`);
    assert.equal(resolveRoleModel(config, { role, harness: "codex" }), tiers[tier].model);
    assert.equal(resolveRoleModel(config, { role, harness: "codex", kind: "angle" }), null);
  }
  const high = tiers.high.model;
  assert.equal(resolveConductorSettings(config, { harness: "codex" }).model, high);
  for (const role of ["dev-loop", "gate-coordinator"]) {
    assert.equal(config.models.roleTiers[role], "low", `${role} must keep the shared low tier`);
    assert.equal(codex.roles?.[role]?.model, high, `${role} must explicitly override the Codex model`);
    assert.equal(resolveRoleModel(config, { role, harness: "codex" }), high);
    assert.equal(resolveRoleModel(config, { role, harness: "codex", kind: "angle" }), null);
  }
});

// Keep the repo's Pi policy guard local: concrete ids and tier distinctness are
// operator choices (ADR 0176, amending 0175).
function assertPiTierPolicy(tiers) {
  for (const tier of ["low", "dev", "high", "pre-pr-strong"]) {
    const model = tiers[tier]?.pi;
    // Components must be non-empty, not dot segments, and free of whitespace
    // or URI suffixes. Nested and dotted model ids remain valid.
    assert.ok(
      typeof model === "string" && /^(?!\.{1,2}(?:\/|$))[^/\s?#]+(?:\/(?!\.{1,2}(?:\/|$))[^/\s?#]+)+$/.test(model),
      `${tier}.pi must carry a concrete provider-qualified Pi model id`,
    );
  }
}

function assertAngleTierPolicy(entries, gate) {
  for (const entry of entries) {
    if (!entry || entry.name === undefined || entry.enabled === false) continue;
    assert.equal(Object.hasOwn(entry, "model"), false, `${gate} angle ${entry.name} must not declare a model override`);
    if (entry.tier === undefined) continue;
    assert.equal(entry.tier, "high", `${gate} angle ${entry.name} must declare the high tier, not ${entry.tier}`);
  }
}

function assertGateAngleModelPolicy(config) {
  const highPi = config.models.tiers.high.pi;
  for (const gate of ["draft", "preApproval", "spike"]) {
    const { pool } = resolveGateAngleContract(config, gate);
    assert.ok(Array.isArray(pool) && pool.length > 0, `gates.${gate} must resolve a non-empty angle pool`);
    for (const angle of pool) {
      assert.equal(resolveRoleModel(config, { role: angle, harness: "claude", kind: "angle" }), "opus", `${gate} angle ${angle} on claude`);
      assert.equal(resolveRoleModel(config, { role: angle, harness: "pi", kind: "angle" }), highPi, `${gate} angle ${angle} on pi`);
    }
  }
}

const syntheticPiTiers = () => ({
  low: { pi: "provider/cheap" },
  dev: { pi: "provider/dev" },
  high: { pi: "provider/review" },
  "pre-pr-strong": { pi: "provider/review" },
});

for (const model of ["p/m", "provider/model", "provider/nested/model", "another-provider/new-model", "provider.example/model.v1"]) {
  test(`Pi tier policy accepts a provider-qualified review model: ${model}`, () => {
    const tiers = syntheticPiTiers();
    tiers.high.pi = model;
    tiers["pre-pr-strong"].pi = model;
    assert.doesNotThrow(() => assertPiTierPolicy(tiers));
  });
}

for (const tier of ["low", "dev", "high", "pre-pr-strong"]) {
  for (const model of [undefined, null, "", "sonnet", "opus", "haiku", "fable", "/", "/model", "openrouter/", "a/", "provider//model", "provider//", "provider/model/", "provider/nested//model", "provider/white space", " provider/model", "provider/.", "provider/..", "../..", "./model", "../model", "provider/./model", "provider/../model", "provider/model?x=1", "provider/model#frag", "provider?x/model", "provider#frag/model"]) {
    test(`Pi tier policy rejects ${tier}.pi = ${JSON.stringify(model)}`, () => {
      const tiers = syntheticPiTiers();
      tiers[tier].pi = model;
      assert.throws(() => assertPiTierPolicy(tiers), { code: "ERR_ASSERTION" });
    });
  }
  test(`Pi tier policy rejects a missing ${tier} harness key`, () => {
    const tiers = syntheticPiTiers();
    delete tiers[tier].pi;
    assert.throws(() => assertPiTierPolicy(tiers), { code: "ERR_ASSERTION" });
  });
}

for (const entry of [{ name: "x", tier: "high" }, { name: "x" }, { name: "x", tier: "low", enabled: false }, { name: "x", model: "sonnet", enabled: false }, "x"]) {
  test(`angle tier policy accepts high, inherited or disabled entries: ${JSON.stringify(entry)}`, () => {
    assert.doesNotThrow(() => assertAngleTierPolicy([entry], "synthetic"));
  });
}

for (const tier of ["pre-pr-strong", "low"]) {
  test(`angle tier policy rejects the ${tier} alias`, () => {
    assert.throws(() => assertAngleTierPolicy([{ name: "x", tier }], "synthetic"), { code: "ERR_ASSERTION" });
  });
}

for (const harness of ["claude", "pi"]) {
  test(`raw entry and resolved-model policies reject a spike-only ${harness} model override`, async () => {
    const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
    assert.deepEqual(errors, []);
    const synthetic = structuredClone(config);
    const angle = "synthetic-spike-only-model-policy";
    for (const gate of GATE_KEYS) {
      assert.ok(!resolveGateAngleContract(synthetic, gate).pool.includes(angle), `${angle} must not be shadowed by ${gate}`);
    }
    const entry = { name: angle };
    synthetic.gates.spike.angles.push(entry);
    assert.ok(resolveGateAngleContract(synthetic, "spike").pool.includes(angle));
    assert.doesNotThrow(() => assertGateAngleModelPolicy(synthetic));

    // Opus preserves Claude's expectation while violating Pi's concrete model,
    // so the Pi case reaches the Pi assertion rather than failing on Claude.
    entry.model = harness === "claude" ? "sonnet" : "opus";
    // Raw entries must reject the escape hatch even before model resolution.
    assert.throws(() => assertAngleTierPolicy([entry], "spike"), {
      code: "ERR_ASSERTION",
      message: new RegExp(`spike angle ${angle} must not declare a model override`),
    });
    if (harness === "claude") {
      // A concrete angle model is Pi-only; Claude's escape hatch is the angle tier.
      assert.equal(resolveRoleModel(synthetic, { role: angle, harness, kind: "angle" }), "opus");
      delete entry.model;
      entry.tier = "low";
      assert.notEqual(resolveRoleModel(synthetic, { role: angle, harness, kind: "angle" }), "opus");
    } else {
      assert.equal(resolveRoleModel(synthetic, { role: angle, harness, kind: "angle" }), entry.model);
    }
    assert.throws(() => assertGateAngleModelPolicy(synthetic), {
      code: "ERR_ASSERTION",
      message: new RegExp(`spike angle ${angle} on ${harness}`),
    });
  });
}

test("raw entry policy rejects a shared-name model override hidden by another gate", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, []);
  const synthetic = structuredClone(config);
  const angle = "scope";
  for (const gate of ["draft", "spike"]) {
    assert.ok(resolveGateAngleContract(synthetic, gate).pool.includes(angle), `${angle} must be shared with ${gate}`);
  }
  const entry = synthetic.gates.spike.angles.find((entry) => entry.name === angle);
  assert.ok(entry && entry.enabled !== false);
  entry.tier = "high";
  entry.model = "sonnet";

  // Draft wins the name lookup, hiding spike's override from both harnesses.
  assert.doesNotThrow(() => assertGateAngleModelPolicy(synthetic));
  assert.throws(() => assertAngleTierPolicy(synthetic.gates.spike.angles, "spike"), {
    code: "ERR_ASSERTION",
    message: /spike angle scope must not declare a model override/,
  });
});

test("every configured tier angle is inside its gate's resolved angle pool", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

  for (const gate of GATE_KEYS) {
    const { tiers } = resolveGateConfig(config, gate);
    const { pool } = resolveGateAngleContract(config, gate);
    assert.ok(Array.isArray(tiers) && tiers.length > 0, `gates.${gate}.tiers must be configured for this pin to be meaningful`);
    for (const tier of tiers) {
      for (const angle of tier.angles) {
        assert.ok(
          pool === null || pool.includes(angle),
          `gates.${gate}.tiers["${tier.name}"].angles includes "${angle}", which is outside the resolved ${gate} pool ${JSON.stringify(pool)}`,
        );
      }
    }
  }
});

// Pre-PR review phase (issue #2305): the reviewer model is config-resolved and
// harness-agnostic — never hardcoded. THIS repo opts the Claude-Code harness's
// pre-push-reviewer role into Opus 5.5 and the Pi harness into the review tier.
// Pins the real merged .devloops so the opt-in cannot silently drift.
//
// The concrete Pi model id is the OPERATOR's choice, not the repo's: it is read
// from the tier the config under test declares, never pinned as a literal, so
// switching the model needs a `.devloops` edit only. The repo owns the tier
// STRUCTURE — which role maps to which tier, and which harness key carries a
// concrete model — and that structure is asserted against literals below.
test("this repo's .devloops resolves the pre-push-reviewer to Opus on Claude and to the review tier's Pi model (issue #2305)", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

  assert.equal(
    resolveRoleModel(config, { role: "pre-push-reviewer", harness: "claude" }),
    "opus",
    "Claude-Code harness pre-push-reviewer must resolve to the Opus model token via .devloops",
  );
  // Structure: the pre-push reviewer runs on its own strong tier, and that tier
  // carries a concrete Pi model. A wrong role->tier mapping, a missing tier or
  // a missing harness key fails this contract; a different model id does not.
  assert.equal(
    config.models.roleTiers["pre-push-reviewer"],
    "pre-pr-strong",
    "the pre-push-reviewer role must map to the pre-pr-strong tier",
  );
  assert.equal(
    config.models.roleTiers["pre-PR-reviewer"],
    undefined,
    "the rename leaves no alias: the old role key is gone from the repo config",
  );
  assertPiTierPolicy(config.models.tiers);
  const prePrStrongPi = config.models.tiers["pre-pr-strong"]?.pi;
  assert.equal(
    resolveRoleModel(config, { role: "pre-push-reviewer", harness: "pi" }),
    prePrStrongPi,
    "Pi harness pre-push-reviewer must resolve to the pre-pr-strong tier's configured Pi model",
  );
});

// Regular vs. strong split: routine roles run on the regular tier (sonnet on
// Claude; on Pi the regular tier carries the operator's cheap model), except
// developer and fixer, which run on the dev tier; review,
// refiner, the pre-push reviewer and every gate angle stay on opus.
test("this repo's .devloops preserves role-to-tier routing, concrete Pi review models and Claude tokens", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);

  // The STRUCTURE is the repo's invariant and is asserted against literals:
  // which role maps to which tier, and which harness key carries a concrete
  // model. The concrete Pi model ids are the operator's choice, so they are
  // read from the tier the config under test declares — a model switch needs a
  // `.devloops` edit only, while a wrong tier mapping, a wrong role mapping or
  // a missing harness key still fails here.
  assert.equal(
    config.models.roleTiers.developer,
    "dev",
    "the developer role must map to the dev tier",
  );
  assert.equal(config.models.tiers.dev?.claude, "sonnet", "dev.claude must explicitly carry sonnet");
  assert.equal(
    config.models.roleTiers.fixer,
    "dev",
    "the fixer role must map to the dev tier",
  );
  assert.equal(
    config.models.roleTiers.judge,
    "high",
    "the judge role must map to the strong tier",
  );
  // These roles may omit overrides and inherit their built-in aliases. Check
  // any configured alias directly, even when two tiers share the same models.
  for (const role of ["docs", "quality"]) {
    assert.equal(config.models.roleTiers[role] ?? "low", "low", `${role} must map to the regular tier`);
  }
  for (const role of ["review", "refiner"]) {
    assert.equal(config.models.roleTiers[role] ?? "high", "high", `${role} must map to the strong tier`);
  }
  // Check configured Claude tokens directly: resolver fallback must not hide
  // a missing harness key (in particular high.claude inherits built-in opus).
  for (const [tier, token] of [["low", "sonnet"], ["high", "opus"], ["pre-pr-strong", "opus"]]) {
    assert.equal(config.models.tiers[tier]?.claude, token, `${tier}.claude must explicitly carry ${token}`);
  }
  const lowPi = config.models.tiers.low?.pi;
  const highPi = config.models.tiers.high?.pi;
  // Non-vacuity and model shape are shared with the pre-push reviewer guard.
  assertPiTierPolicy(config.models.tiers);

  for (const role of ["developer", "fixer", "dev-loop", "gate-coordinator", "docs", "quality"]) {
    assert.equal(resolveRoleModel(config, { role, harness: "claude" }), "sonnet", `${role} on claude`);
    assert.equal(
      resolveRoleModel(config, { role, harness: "pi" }),
      role === "developer" || role === "fixer" ? config.models.tiers.dev?.pi : lowPi,
      `${role} on pi`,
    );
  }
  for (const role of ["review", "refiner", "judge"]) {
    assert.equal(resolveRoleModel(config, { role, harness: "claude" }), "opus", `${role} on claude`);
    assert.equal(resolveRoleModel(config, { role, harness: "pi" }), highPi, `${role} on pi`);
  }

  assertGateAngleModelPolicy(config);
  // An angle's OWN tier alias must be the strong tier, asserted on the alias
  // and not only on the resolved model: `high` and `pre-pr-strong` currently
  // carry the same models, so a wrong angle tier would otherwise pass by
  // self-consistency (the same reason the concrete model id is unpinned).
  // Check raw entries per gate: a shared name can hide a model override from
  // resolution, and enabled entries must never declare that escape hatch.
  // All schema-supported gates, including spike, can supply angle tier aliases.
  for (const gate of ["draft", "preApproval", "spike"]) {
    assertAngleTierPolicy(config.gates?.[gate]?.angles ?? [], gate);
  }
});

test("a synthetic matching diff resolves a non-empty tier angle set including the gate's mandatory angles", async () => {
  const { config } = await loadDevLoopConfig({ repoRoot: process.cwd() });

  for (const gate of GATE_KEYS) {
    const gateConfig = resolveGateConfig(config, gate);
    const [firstTier] = gateConfig.tiers;
    assert.ok(firstTier, `gates.${gate}.tiers must have at least one configured tier`);

    // Build a synthetic changed-file list that matches the first tier's kind
    // whitelist (one fabricated path per whitelisted kind) and stays under
    // any maxFiles/maxLines bound.
    const kinds = firstTier.match.kinds ?? ["docs"];
    const extensionByKind = { docs: "README.md", test: "example.test.mjs", config: "some.config.yaml", code: "some.mjs", ci: ".github/workflows/ci.yml" };
    const changedFiles = kinds.map((kind, i) => `synthetic-${i}-${extensionByKind[kind] ?? "file.txt"}`);
    const filesChanged = Math.min(changedFiles.length, firstTier.match.maxFiles ?? changedFiles.length);
    const linesChanged = Math.min(1, firstTier.match.maxLines ?? 1);

    const result = resolveGateTier(config, gate, { changedFiles, filesChanged, linesChanged, hasFullLabel: false });
    assert.equal(result.reason, "tier_match", `${gate} synthetic diff should match a configured tier; got ${JSON.stringify(result)}`);
    assert.ok(Array.isArray(result.angles) && result.angles.length > 0, `${gate} tier match must resolve a non-empty angle set`);

    for (const mandatoryAngle of gateConfig.mandatoryAngles) {
      assert.ok(
        result.angles.includes(mandatoryAngle),
        `${gate} tier-resolved angles must include mandatory angle "${mandatoryAngle}"; got ${JSON.stringify(result.angles)}`,
      );
    }
  }
});

// ADR 0176: a model change is a one-line `.devloops` edit, so no tracked file may
// name a concrete tier model id. Only provider-qualified ids (containing `/`) are
// checked; claude family tokens such as sonnet/opus are legitimate repo vocabulary.
test("no tracked file outside .devloops, docs/decisions and changes names a concrete tier model id (ADR 0176)", async () => {
  const { config } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  const ids = new Set(
    Object.values(config.models.tiers).flatMap((tier) => Object.values(tier)).filter((v) => typeof v === "string" && v.includes("/")),
  );
  assert.ok(ids.size > 0, "expected at least one provider-qualified tier model id");
  const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter((f) => f && f !== ".devloops" && !f.startsWith("docs/decisions/") && !f.startsWith("changes/"));
  const hits = [];
  for (const file of files) {
    let buf;
    try { buf = readFileSync(file); } catch { continue; }
    if (buf.includes(0)) continue;
    const text = buf.toString("utf8");
    for (const id of ids) if (text.includes(id)) hits.push(`${file}: ${id}`);
  }
  assert.deepEqual(hits, [], "tier model ids belong only in .devloops");
});

test("the Pi render pins coordinator and judge models from their respective tiers and replaces an existing model line", async () => {
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  assert.deepEqual(errors, [], `config load errors: ${JSON.stringify(errors)}`);
  const resolveModel = (role) => resolveRoleModel(config, { role, harness: "pi" });
  for (const [role, tier] of [["dev-loop", "low"], ["gate-coordinator", "low"], ["judge", "high"]]) {
    const model = config.models.tiers[tier].pi;
    assert.ok(model, `the ${tier} tier carries a Pi model`);
    const raw = readFileSync(`agents/${role}.agent.md`, "utf8");
    assert.doesNotMatch(raw, /^model:/m, `${role} source declares no model`);
    assert.match(renderPiAgent(raw, resolveModel), new RegExp(`^model: "${model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"$`, "m"), `${role} renders the pinned id`);
    assert.equal(renderPiAgent(raw), renderPiAgent(raw, () => null), `${role} without a resolved model is unchanged`);
  }
  const withModel = "---\nname: x\nmodel: old/id\ntools: read\n---\nbody\n";
  assert.equal(renderPiAgent(withModel, () => "new/id"), "---\nname: x\nmodel: \"new/id\"\ntools: read\n---\nbody\n");
  assert.equal(renderPiAgent(withModel), withModel);
});
