// CLI e2e coverage for `dev-loops gate resolve-role` (issue #2336). Real
// subprocess invocations so the assertions bind to the ACTUAL process exit
// code, not an in-process mock of it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = path.join(REPO_ROOT, "cli/index.mjs");
const LAUNCHER = path.join(REPO_ROOT, ".claude/bin/dev-loops-run");

async function makeFixtureRepo({ defaultsYaml = null, devloops = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-2336-resolve-role-"));
  // `.devloops` (bare, no extension) marks a synthetic repo root for
  // resolveRepoRoot even before any content is written for it.
  if (devloops !== null) {
    await writeFile(path.join(dir, ".devloops"), devloops);
  } else {
    // Every fixture needs SOME repo-root marker; an empty .devloops layer is
    // rejected (EMPTY_FILE), so default to a minimal valid layer instead.
    await writeFile(path.join(dir, ".devloops"), "version: 1\n");
  }
  if (defaultsYaml !== null) {
    await mkdir(path.join(dir, ".pi/dev-loop"), { recursive: true });
    await writeFile(path.join(dir, ".pi/dev-loop/defaults.yaml"), defaultsYaml);
  }
  return dir;
}

function runCli(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [CLI, "gate", "resolve-role", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, ...env },
  });
}

function parseJson(stdout) {
  return JSON.parse(stdout.trim().split("\n").pop());
}

const CODEX_ROLES = ["developer", "docs", "quality", "refiner", "gate-coordinator", "judge", "fixer", "pre-push-reviewer"];
for (const role of CODEX_ROLES) {
  test(`ordinary Codex role resolver envelope and synthetic payload assembly for ${role}`, async () => {
    const dir = await makeFixtureRepo();
    try {
      for (const settings of (role === "developer" ? [null, { model: "native" }, { reasoningEffort: "medium" }, { model: null, reasoningEffort: null }] : [{ model: "native", reasoningEffort: "medium" }])) {
        await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { roles: settings ? { [role]: settings } : {} } } } }));
        const result = runCli(["--role", role, "--harness", "codex"], { cwd: dir });
        assert.equal(result.status, 0, result.stderr);
        const selected = parseJson(result.stdout);
        const nativeOverrides = { ...(settings?.model ? { model: settings.model } : {}), ...(settings?.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}) };
        assert.deepEqual(selected, { ok: true, harness: "codex", kind: "role", role, settings: { model: null, reasoningEffort: null, ...settings }, nativeOverrides, configErrors: [] });
        const calls = [];
        // Synthetic assembly only; agent-driven native no-fallback behavior needs separate native evidence.
        const task = { task_name: role, message: "Synthetic payload check", fork_turns: "none" };
        const spawn = async (args) => { calls.push(args); throw new Error("native refusal"); };
        await assert.rejects(() => spawn({ ...task, ...selected.nativeOverrides }), /native refusal/);
        assert.deepEqual(calls, [{ ...task, ...nativeOverrides }]);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test("ordinary Codex role resolver rejects selector conflicts and malformed selectors with exit 2", async () => {
  const dir = await makeFixtureRepo();
  try {
    for (const extra of [["--conductor"], ["--gate", "review"], ["--angle", "docs"]]) {
      assert.equal(runCli(["--role", "docs", "--harness", "codex", ...extra], { cwd: dir }).status, 2);
    }
    for (const args of [["--role"], ["--role", " " , "--harness", "codex"], ["--role", "docs"], ["--role", "docs", "--harness", "gemini"]]) {
      assert.equal(runCli(args, { cwd: dir }).status, 2);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ordinary Codex role resolver accepts a valid --jq filter and exits 2 on a malformed one",async () => {
  const dir = await makeFixtureRepo();
  try {
    const selector = ["--role", "docs", "--harness", "codex"];
    assert.equal(runCli([...selector, "--jq", ".nativeOverrides", "--silent"], { cwd: dir }).status, 0);
    assert.equal(runCli([...selector, "--jq", "["], { cwd: dir }).status, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ordinary Codex role resolver config error exits 1 in every output form", async () => {
  const dir = await makeFixtureRepo();
  try {
    const selector = ["--role", "docs", "--harness", "codex"];
    await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { roles: { docs: { model: " " } } } } } }));
    for (const extra of [[], ["--silent"], ["--jq", ".kind", "--silent"]]) {
      const refused = runCli([...selector, ...extra], { cwd: dir });
      assert.equal(refused.status, 1);
      if (!extra.length) assert.deepEqual(parseJson(refused.stdout).nativeOverrides, {});
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("conductor selector emits only configured native overrides", async () => {
  const dir = await makeFixtureRepo();
  try {
    for (const settings of [{}, { model: "native" }, { reasoningEffort: "medium" }, { model: null, reasoningEffort: null }]) {
      await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { conductor: "legacy", ...(Object.keys(settings).length ? { harnesses: { codex: { conductor: settings } } } : {}) } }));
      const r = runCli(["--conductor", "--harness", "codex"], { cwd: dir });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(parseJson(r.stdout), { ok: true, harness: "codex", kind: "conductor", settings: { model: null, reasoningEffort: null, ...settings }, nativeOverrides: { ...(settings.model ? { model: settings.model } : {}), ...(settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}) }, configErrors: [] });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("conductor selector retains argument refusal exits", async () => {
  const dir = await makeFixtureRepo();
  try {
    for (const args of [["--conductor"], ["--conductor", "--harness", "pi"], ["--conductor", "--harness", "codex", "--gate", "review"], ["--conductor", "--harness", "codex", "--angle", "docs"], ["--conductor=false", "--harness", "codex"], ["--conductor=unexpected", "--harness", "codex"]]) {
      const refused = runCli(args, { cwd: dir, env: { CODEX_THREAD_ID: "", CLAUDECODE: "" } });
      assert.equal(refused.status, 2);
      if (args.join(" ") === "--conductor --harness pi") assert.match(refused.stderr + refused.stdout, /--conductor requires --harness codex/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("conductor selector retains config error exits and malformed --jq exit", async () => {
  const dir = await makeFixtureRepo();
  try {
    await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { conductor: { model: " " } } } } }));
    for (const extra of [[], ["--jq", ".kind", "--silent"], ["--silent"]]) {
      const r = runCli(["--conductor", "--harness", "codex", ...extra], { cwd: dir });
      assert.equal(r.status, 1, r.stderr);
      if (!extra.length) assert.match(JSON.stringify(parseJson(r.stdout).configErrors), /models.harnesses.codex.conductor.model/);
      if (!extra.length) assert.match(JSON.stringify(parseJson(r.stdout).configErrors), /empty Codex token \\" \\"/);
    }
    assert.equal(runCli(["--conductor", "--harness", "codex", "--jq", "["], { cwd: dir }).status, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("initial conductor caller qualification emits the configured overrides and never falls back", async () => {
  const dir = await makeFixtureRepo();
  try {
    for (const [requested, emitted, selectorArgs] of [
      [null, {}, ["--conductor", "--harness", "codex"]],
      [{ model: "native" }, { model: "native" }, ["--conductor", "--harness", "codex"]],
      [{ reasoningEffort: "medium" }, { reasoning_effort: "medium" }, ["--conductor", "--harness", "codex"]],
      [{ model: " " }, null, ["--conductor", "--harness", "codex"]],
      [null, null, ["--conductor"]],
    ]) {
      await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1,
        ...(requested === null ? {} : { models: { harnesses: { codex: { conductor: requested } } } }) }));
      const selected = runCli(selectorArgs, { cwd: dir });
      assert.equal(selected.status, emitted === null ? (selectorArgs.length === 1 ? 2 : 1) : 0, selected.stderr);
      // A refusal exits non-zero (above); only a resolved selector emits the overrides to spawn with.
      if (emitted !== null) assert.deepEqual(parseJson(selected.stdout).nativeOverrides, emitted);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("help separates angle requirements and conductor output", async () => {
  const dir = await makeFixtureRepo();
  try {
    const result = runCli(["--help"], { cwd: dir });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Angle mode — required:/);
    assert.match(result.stdout, /Conductor mode — required:\s+--conductor --harness codex/);
    assert.match(result.stdout, /Conductor output \(stdout, JSON\)/);
    assert.match(result.stdout, /nativeOverrides.reasoning_effort/);
    assert.match(result.stdout, /Config errors \(exit 1\)/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Argument errors: exit 2, shared parse-error/usage shape.
// ---------------------------------------------------------------------------

test("missing --gate: exit 2, shared usage-error shape", async () => {
  const dir = await makeFixtureRepo();
  try {
    const r = runCli(["--angle", "correctness"], { cwd: dir });
    assert.equal(r.status, 2);
    const payload = JSON.parse(r.stderr.trim());
    assert.equal(payload.ok, false);
    assert.match(payload.error, /--gate/);
    assert.equal(payload.hint, "run with --help for usage");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("missing --angle: exit 2, shared usage-error shape", async () => {
  const dir = await makeFixtureRepo();
  try {
    const r = runCli(["--gate", "draft_gate"], { cwd: dir });
    assert.equal(r.status, 2);
    const payload = JSON.parse(r.stderr.trim());
    assert.equal(payload.ok, false);
    assert.match(payload.error, /--angle/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unknown --gate value: exit 2", async () => {
  const dir = await makeFixtureRepo();
  try {
    const r = runCli(["--gate", "not_a_real_gate", "--angle", "correctness"], { cwd: dir });
    assert.equal(r.status, 2);
    const payload = JSON.parse(r.stderr.trim());
    assert.match(payload.error, /--gate must be one of/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("whitespace-only --harness: exit 2 (never a silent env fallback)", async () => {
  const dir = await makeFixtureRepo();
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "correctness", "--harness", " "], { cwd: dir });
    assert.equal(r.status, 2);
    const payload = JSON.parse(r.stderr.trim());
    assert.match(payload.error, /--harness must be one of/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const alias of ["draft", "preApproval"]) {
  test(`config-key alias --gate ${alias} is rejected: exit 2 (never inferred/aliased)`, async () => {
    const dir = await makeFixtureRepo();
    try {
      const r = runCli(["--gate", alias, "--angle", "correctness"], { cwd: dir });
      assert.equal(r.status, 2);
      const payload = JSON.parse(r.stderr.trim());
      assert.match(payload.error, /--gate must be one of/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------
// Representative rows across equivalence classes: real process exit codes.
// ---------------------------------------------------------------------------

test("member angle, no config errors: exit 0, ok:true, status resolved", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - name: test-angle\n        persona: test-persona\n        prompt: \"Focus on the thing.\"\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "test-angle"], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "resolved");
    assert.equal(payload.persona, "test-persona");
    assert.equal(payload.prompt, "Focus on the thing.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-member angle: exit 1, ok:false, status non-member", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - correctness\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "totally-unconfigured-angle"], { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, "non-member");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("non-member with --jq .persona --silent still exits 1 (result.ok, not jq truthiness, decides exit)", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - correctness\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "totally-unconfigured-angle", "--jq", ".persona", "--silent"], { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("angle valid for a different operation is rejected: exit 1", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  preApproval:\n    angles:\n      - security\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "security"], { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, "non-member");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("configured member with no dedicated persona/prompt entry: exit 0, status fallback", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - test-angle\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "test-angle"], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "fallback");
    assert.equal(payload.fallback, true);
    assert.equal(payload.prompt, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concrete member with persona but no prompt: exit 0, status prompt-missing", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - name: test-angle\n        persona: test-persona\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "test-angle"], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "prompt-missing");
    assert.equal(payload.fallback, false);
    assert.equal(payload.prompt, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("standalone review operation authorizes the static draft+preApproval union", async () => {
  const dir = await makeFixtureRepo({
    devloops:
      "version: 1\ngates:\n  draft:\n    angles:\n      - correctness\n  preApproval:\n    angles:\n      - name: security\n        persona: security\n        prompt: \"Check for auth/permission regressions.\"\n",
  });
  try {
    const r1 = runCli(["--gate", "review", "--angle", "correctness"], { cwd: dir });
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = runCli(["--gate", "review", "--angle", "security"], { cwd: dir });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(parseJson(r2.stdout).persona, "security");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spike operation resolves only the gates.spike pool", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  spike:\n    angles:\n      - spike-only-lens\n",
  });
  try {
    const member = runCli(["--gate", "spike", "--angle", "spike-only-lens"], { cwd: dir });
    assert.equal(member.status, 0, member.stderr);
    const nonMember = runCli(["--gate", "draft_gate", "--angle", "spike-only-lens"], { cwd: dir });
    assert.equal(nonMember.status, 1, nonMember.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Layered config: extension defaults < .pi/dev-loop/defaults.yaml < .devloops
// (repository overrides win for persona/prompt/model), on both harnesses.
// ---------------------------------------------------------------------------

for (const harness of ["claude", "pi"]) {
  test(`layered config: .devloops overrides persona/prompt/model over .pi/dev-loop/defaults (harness=${harness})`, async () => {
    const dir = await makeFixtureRepo({
      defaultsYaml:
        "version: 1\ngates:\n  draft:\n    angles:\n      - name: test-angle\n        persona: base-persona\n        prompt: \"Base prompt.\"\n        model: base-model\n",
      devloops:
        "version: 1\ngates:\n  draft:\n    angles:\n      - name: test-angle\n        persona: override-persona\n        prompt: \"Override prompt.\"\n        model: override-model\n",
    });
    try {
      const r = runCli(["--gate", "draft_gate", "--angle", "test-angle", "--harness", harness], { cwd: dir });
      assert.equal(r.status, 0, r.stderr);
      const payload = parseJson(r.stdout);
      assert.equal(payload.persona, "override-persona");
      assert.equal(payload.prompt, "Override prompt.");
      // A concrete angle model is Pi-only; Claude resolves the angle's tier instead.
      if (harness === "pi") assert.equal(payload.model, "override-model");
      else assert.notEqual(payload.model, "override-model");
      assert.equal(payload.harness, harness);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

// The layered-config loop above pins a literal angle `model:`, which
// resolveRoleModel(kind: "angle") returns before it ever reads `harness`
// (config.mts), so it cannot prove --harness actually threads through. This
// fixture instead leaves the angle's `model` unset, sets a `tier:` alias, and
// configures `models.tiers.<alias>` with DISTINCT claude/pi ids — the only
// shape that can observe a harness mixup.
test("--harness selects the harness-specific tier model (no per-angle literal model)", async () => {
  const dir = await makeFixtureRepo({
    devloops:
      "version: 1\nmodels:\n  tiers:\n    resolve-role-2336-tier:\n      claude: claude-tier-model\n      pi: pi-tier-model\ngates:\n  draft:\n    angles:\n      - name: tiered-angle\n        persona: tiered-persona\n        prompt: \"Tiered prompt.\"\n        tier: resolve-role-2336-tier\n",
  });
  try {
    const claude = runCli(["--gate", "draft_gate", "--angle", "tiered-angle", "--harness", "claude"], { cwd: dir });
    assert.equal(claude.status, 0, claude.stderr);
    const claudePayload = parseJson(claude.stdout);
    assert.equal(claudePayload.model, "claude-tier-model");

    const pi = runCli(["--gate", "draft_gate", "--angle", "tiered-angle", "--harness", "pi"], { cwd: dir });
    assert.equal(pi.status, 0, pi.stderr);
    const piPayload = parseJson(pi.stdout);
    assert.equal(piPayload.model, "pi-tier-model");

    // Eligibility/exit code are harness-independent; only the model differs.
    assert.equal(claudePayload.ok, piPayload.ok);
    assert.notEqual(claudePayload.model, piPayload.model);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--harness defaults to the active Codex, Claude, or Pi harness", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - correctness\n",
  });
  try {
    const claudeDefault = runCli(["--gate", "draft_gate", "--angle", "correctness"], {
      cwd: dir,
      env: { CLAUDECODE: "1" },
    });
    assert.equal(parseJson(claudeDefault.stdout).harness, "claude");
    const codexDefault = runCli(["--gate", "draft_gate", "--angle", "correctness"], {
      cwd: dir,
      env: { CLAUDECODE: "", CODEX_THREAD_ID: "test-codex-thread" },
    });
    assert.equal(parseJson(codexDefault.stdout).harness, "codex");
    assert.equal(parseJson(codexDefault.stdout).model, null);
    const piDefault = runCli(["--gate", "draft_gate", "--angle", "correctness"], {
      cwd: dir,
      env: { CLAUDECODE: "", CODEX_THREAD_ID: "" },
    });
    assert.equal(parseJson(piDefault.stdout).harness, "pi");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Config-layer failures: fail closed, never a trusted shipped default.
// ---------------------------------------------------------------------------

test("a broken repository layer (malformed YAML) fails closed: exit 1", async () => {
  const dir = await makeFixtureRepo({ devloops: "gates: [not, valid, :::" });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "correctness"], { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, "config-error");
    assert.ok(payload.configErrors.length > 0);
    assert.match(r.stderr, /config_load_failed: .*\.devloops.*Fix or remove/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Each individual config layer validates on its OWN — schema-valid at both
// `.pi/dev-loop/defaults.yaml` and `.devloops` in isolation — but the later
// layer's `models.tiers` wholesale-replaces the earlier layer's, leaving the
// earlier layer's `models.roleTiers` entry pointing at a tier alias that no
// longer exists once merged. Only the FINAL merged-schema check (layer
// "merged") catches this; per-layer validation cannot.
test("a merged-validation error (no single broken layer) fails closed: exit 1", async () => {
  const dir = await makeFixtureRepo({
    defaultsYaml: "version: 1\nmodels:\n  tiers:\n    mytier:\n      claude: model-a\n  roleTiers:\n    test-angle: mytier\n",
    devloops: "version: 1\nmodels:\n  tiers:\n    othertier:\n      claude: model-b\n",
  });
  try {
    const r = runCli(["--gate", "draft_gate", "--angle", "test-angle"], { cwd: dir });
    assert.equal(r.status, 1, r.stderr);
    const payload = parseJson(r.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.status, "config-error");
    assert.ok(payload.configErrors.some((e) => e.layer === "merged"), JSON.stringify(payload.configErrors));
    assert.match(r.stderr, /\.devloops or \.pi\/dev-loop\/defaults: Config validation failed.*Fix or remove/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Cross-harness: package-root Pi form and the generated Claude launcher form
// both run against the reviewed worktree/repo and agree on ok/exit.
// ---------------------------------------------------------------------------

test("package-root `node cli/index.mjs` and `.claude/bin/dev-loops-run` agree on ok/exit", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - name: test-angle\n        persona: test-persona\n        prompt: \"Focus.\"\n",
  });
  try {
    const piForm = spawnSync(process.execPath, [CLI, "gate", "resolve-role", "--gate", "draft_gate", "--angle", "test-angle"], {
      cwd: dir,
      encoding: "utf8",
    });
    const claudeForm = spawnSync(process.execPath, [LAUNCHER, "cli/index.mjs", "gate", "resolve-role", "--gate", "draft_gate", "--angle", "test-angle"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(piForm.status, 0, piForm.stderr);
    assert.equal(claudeForm.status, piForm.status);
    const piPayload = parseJson(piForm.stdout);
    const claudePayload = parseJson(claudeForm.stdout);
    assert.equal(claudePayload.ok, piPayload.ok);
    assert.equal(claudePayload.status, piPayload.status);
    assert.equal(claudePayload.persona, piPayload.persona);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cross-harness non-member also agrees on ok/exit (nonzero)", async () => {
  const dir = await makeFixtureRepo({
    devloops: "version: 1\ngates:\n  draft:\n    angles:\n      - correctness\n",
  });
  try {
    const piForm = spawnSync(process.execPath, [CLI, "gate", "resolve-role", "--gate", "draft_gate", "--angle", "unconfigured-angle"], {
      cwd: dir,
      encoding: "utf8",
    });
    const claudeForm = spawnSync(process.execPath, [LAUNCHER, "cli/index.mjs", "gate", "resolve-role", "--gate", "draft_gate", "--angle", "unconfigured-angle"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(piForm.status, 1, piForm.stderr);
    assert.equal(claudeForm.status, 1, claudeForm.stderr);
    assert.equal(parseJson(claudeForm.stdout).ok, parseJson(piForm.stdout).ok);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi role resolver prints the mapped model, null when unmapped, and null with errors on a config error", async () => {
  const mapped = await makeFixtureRepo({ devloops: "version: 1\nmodels:\n  tiers:\n    pi-role-tier:\n      pi: pi-role-model\n  roleTiers:\n    pre-push-reviewer: pi-role-tier\n" });
  const unmapped = await makeFixtureRepo({ devloops: "version: 1\nmodels:\n  tiers:\n    pi-role-tier:\n      claude: sonnet\n  roleTiers:\n    pre-push-reviewer: pi-role-tier\n" });
  const broken = await makeFixtureRepo({ devloops: "version: 1\nmodels: 5\n" });
  const direct = await makeFixtureRepo({ devloops: "version: 1\nmodels:\n  roles:\n    pre-push-reviewer: direct-role-model\n" });
  try {
    const args = ["--role", "pre-push-reviewer", "--harness", "pi"];
    const directOut = runCli(args, { cwd: direct });
    assert.equal(directOut.status, 0, directOut.stderr);
    assert.deepEqual(parseJson(directOut.stdout), { ok: true, role: "pre-push-reviewer", harness: "pi", model: "direct-role-model", configErrors: [] });
    const ok = runCli(args, { cwd: mapped });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(parseJson(ok.stdout), { ok: true, role: "pre-push-reviewer", harness: "pi", model: "pi-role-model", configErrors: [] });
    const none = runCli(args, { cwd: unmapped });
    assert.equal(none.status, 0, none.stderr);
    assert.deepEqual(parseJson(none.stdout), { ok: true, role: "pre-push-reviewer", harness: "pi", model: null, configErrors: [] });
    const bad = runCli(args, { cwd: broken });
    assert.equal(bad.status, 1);
    const payload = parseJson(bad.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.role, "pre-push-reviewer");
    assert.equal(payload.harness, "pi");
    assert.equal(payload.model, null);
    assert.ok(payload.configErrors.length > 0);
    for (const harness of ["gemini", "PI", "", " "]) assert.equal(runCli(["--role", "docs", "--harness", harness], { cwd: mapped }).status, 2, `harness ${JSON.stringify(harness)}`);
  } finally {
    for (const dir of [mapped, unmapped, broken, direct]) await rm(dir, { recursive: true, force: true });
  }
});

test("the discussion role inherits by default, also next to a gate angle of the same name, and takes models.roleTiers.discussion", async () => {
  const base = { version: 1, models: { tiers: { high: { claude: "claude-high", pi: "pi-high" } } } };
  const angle = { gates: { draft: { angles: [{ name: "discussion", persona: "review", prompt: "Discuss." }] } } };
  const dir = await makeFixtureRepo();
  try {
    for (const harness of ["claude", "pi"]) {
      for (const [config, expected] of [
        [base, null],
        [{ ...base, ...angle }, null],
        [{ ...base, models: { ...base.models, roleTiers: { discussion: "high" } } }, `${harness}-high`],
      ]) {
        await writeFile(path.join(dir, ".devloops"), JSON.stringify(config));
        const result = runCli(["--role", "discussion", "--harness", harness], { cwd: dir });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(parseJson(result.stdout).model, expected, `${harness} ${JSON.stringify(config)}`);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const CLAUDE_ROLES = ["developer", "docs", "quality", "dev-loop", "gate-coordinator", "review", "judge"];
const TIERED_DEVLOOPS = "version: 1\nmodels:\n  tiers:\n    low:\n      claude: sonnet\n  roleTiers:\n    dev-loop: low\n    gate-coordinator: low\n";
function claudeModel(dir, role) {
  const r = runCli(["--role", role, "--harness", "claude"], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const payload = parseJson(r.stdout);
  assert.deepEqual({ ok: payload.ok, role: payload.role, harness: payload.harness, configErrors: payload.configErrors }, { ok: true, role, harness: "claude", configErrors: [] });
  return payload.model;
}

test("Claude role resolver with zero config resolves every role, developer is opus, conductor exits 2 (#3133)", async () => {
  const zero = await makeFixtureRepo();
  try {
    const zeroModels = Object.fromEntries(CLAUDE_ROLES.map((role) => [role, claudeModel(zero, role)]));
    assert.equal(zeroModels.developer, "opus");
    assert.equal(runCli(["--conductor", "--harness", "claude"], { cwd: zero }).status, 2);
  } finally { await rm(zero, { recursive: true, force: true }); }
});

test("Claude role resolver maps the tiered roles to sonnet (#3133)", async () => {
  const tiered = await makeFixtureRepo({ devloops: TIERED_DEVLOOPS });
  try {
    for (const role of ["developer", "docs", "quality", "dev-loop", "gate-coordinator"]) assert.equal(claudeModel(tiered, role), "sonnet");
  } finally { await rm(tiered, { recursive: true, force: true }); }
});

test("Claude role resolver keeps review and judge zero-config models under tiers (#3133)", async () => {
  const zero = await makeFixtureRepo();
  const tiered = await makeFixtureRepo({ devloops: TIERED_DEVLOOPS });
  try {
    for (const role of ["review", "judge"]) assert.equal(claudeModel(tiered, role), claudeModel(zero, role));
  } finally {
    await rm(zero, { recursive: true, force: true });
    await rm(tiered, { recursive: true, force: true });
  }
});

for (const role of ["dev-loop", "gate-coordinator"]) {
  test(`Claude role resolver direct CLI and launcher-run CLI agree for ${role} (#3133)`, async () => {
    const tiered = await makeFixtureRepo({ devloops: TIERED_DEVLOOPS });
    try {
      const model = claudeModel(tiered, role);
      assert.equal(model, "sonnet");
      const viaLauncher = spawnSync(process.execPath, [LAUNCHER, "cli/index.mjs", "gate", "resolve-role", "--role", role, "--harness", "claude"], { cwd: tiered, encoding: "utf8", timeout: 10000 });
      assert.equal(viaLauncher.status, 0, viaLauncher.stderr);
      assert.equal(parseJson(viaLauncher.stdout).model, model);
    } finally { await rm(tiered, { recursive: true, force: true }); }
  });
}
