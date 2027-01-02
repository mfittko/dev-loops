import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { ASYNC_CONTEXT_ENV_MARKERS } from "@dev-loops/core/loop/run-context";
import { evaluateSubagentStop } from "../../.claude/hooks/subagent-stop-uncommitted-guard.mjs";
import { buildDispatchPointer } from "../../scripts/github/_work-order-protocol.mts";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mts";
import { initGitFixture, runGitFixture } from "../_helpers.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
// Hook scripts live under the plugin root (.claude/hooks) so the Claude plugin can bundle them
// via ${CLAUDE_PLUGIN_ROOT}; the repo's own project .claude/settings.json references the same
// scripts via ${CLAUDE_PROJECT_DIR}/.claude/hooks (#824).
const hooksDir = path.join(repoRoot, ".claude", "hooks");

function runHook(script, payload, env = {}) {
  // Build a clean env with the async-context markers explicitly removed (not set to `undefined`,
  // whose spawnSync handling is version-dependent and could coerce to the string "undefined").
  // Marker names come from the adapter (run-context) so this file names no harness env vars —
  // the cli-harness-agnostic contract confines those literals to the adapter boundary. Strip the
  // whole async-context set (run-id carriers AND the native pi-subagents >= 0.65 markers), not
  // just the carriers: the native markers also resolve to a run id, so leaving them ambient
  // would silently exempt the non-exempt cases under a Pi async-subagent session.
  const childEnv = { ...process.env };
  for (const marker of ASYNC_CONTEXT_ENV_MARKERS) delete childEnv[marker];
  // Strip the one SubagentStop exemption signal the hook still reads so non-exempt tests are
  // deterministic regardless of host env (a leaked DEVLOOPS_COMMIT_AUTH_PENDING=1 would silently
  // exempt the dirty case). The exempt test explicitly sets it to "1" below, which overrides this.
  // #1619 review finding. The #1786 DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT exemption was removed in
  // #1936, so the hook no longer reads that var — a leaked host value is inert and needs no strip;
  // the #1936 "no escape" tests still set it explicitly to prove it grants no exemption.
  delete childEnv["DEVLOOPS_COMMIT_AUTH_PENDING"];
  // Strip DEVLOOPS_COORDINATOR_READONLY unless the test explicitly supplies it via `env` below —
  // this repo's OWN .claude/settings.json sets it to "1" for this repo's own Claude sessions, so a
  // "fail-open when unset" e2e case run under such a session would otherwise inherit strict
  // enforcement from the parent process and exercise the deny path instead (Copilot review, #2082).
  delete childEnv["DEVLOOPS_COORDINATOR_READONLY"];
  // Strip the main-agent read-only flag and its bypass so the host session's values never change
  // the hook decision; a test that needs either sets it through `env` below.
  delete childEnv["DEVLOOPS_MAIN_AGENT_READONLY"];
  delete childEnv["DEVLOOPS_ALLOW_MAIN"];
  const res = spawnSync("node", [path.join(hooksDir, script)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...childEnv, ...env },
  });
  let json = null;
  try {
    json = res.stdout.trim() ? JSON.parse(res.stdout) : null;
  } catch {
    json = null;
  }
  // SubagentStop blocks via exit code 2 + plain-text stderr (unlike PreToolUse's stdout JSON), so
  // surface stderr for those assertions.
  return { code: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test(".claude/settings.json enables DEVLOOPS_COORDINATOR_READONLY — the only thing making the coordinator→worker write/verify boundaries live in this repo (#2082 pre-PR review)", () => {
  const raw = fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8");
  const settings = JSON.parse(raw);
  assert.equal(settings.env?.DEVLOOPS_COORDINATOR_READONLY, "1", "DEVLOOPS_COORDINATOR_READONLY must be set to \"1\" in this repo's own .claude/settings.json env");
});

test(".claude/settings.json is valid JSON and every hook command uses the ${CLAUDE_PROJECT_DIR}/.claude/hooks/ prefix", () => {
  const raw = fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8");
  const settings = JSON.parse(raw);
  // Project hooks reference the scripts under .claude/hooks via ${CLAUDE_PROJECT_DIR} (#824).
  for (const command of hookEntries(settings.hooks).map((e) => e.command)) {
    assert.match(command, /^node \$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\//);
  }
});

// Each entry is "event|matcher|script". Both files name the same scripts under different prefixes.
function hookEntries(hooks) {
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => ({
      key: `${event}|${g.matcher}|${h.command.match(/([\w-]+\.mjs)/)[1]}`,
      command: h.command,
    }))));
}

test("the checkout disables the dev-loops plugin so one hook source runs per session (#4036)", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8"));
  assert.equal(settings.enabledPlugins?.["dev-loops@dev-loops"], false);
});

test(".claude/settings.json and .claude/hooks/hooks.json register the same (event, matcher, script) set (#4036)", () => {
  const keys = (file) => hookEntries(JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", ...file), "utf8")).hooks).map((e) => e.key).sort();
  const project = keys(["settings.json"]);
  assert.ok(project.some((k) => k.startsWith("SubagentStop|*|")), "settings.json must register SubagentStop");
  assert.deepEqual(project, keys(["hooks", "hooks.json"]));
});

test(".claude/hooks/hooks.json wires the plugin hooks via ${CLAUDE_PLUGIN_ROOT} (#824)", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "hooks", "hooks.json"), "utf8")).hooks;
  const bashGate = hooks.PreToolUse.find((h) => h.matcher === "Bash");
  const writeGuard = hooks.PreToolUse.find((h) => h.matcher === "Edit|Write|NotebookEdit");
  const subagentStop = hooks.SubagentStop?.find((h) => h.matcher === "*");
  assert.match(bashGate.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/pre-tool-use-bash-gate\.mjs/);
  assert.match(writeGuard.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/pre-tool-use-write-guard\.mjs/);
  assert.ok(subagentStop, "SubagentStop matcher must be registered in hooks.json");
  assert.equal(hooks.SubagentStop.length, 1);
  assert.match(subagentStop.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/subagent-stop-uncommitted-guard\.mjs/);
});

test("the two hook scripts (+ _hook-io, _fixer-grants) exist under the plugin root", () => {
  for (const script of ["_hook-io.mjs", "_fixer-grants.mjs", "pre-tool-use-bash-gate.mjs", "pre-tool-use-write-guard.mjs"]) {
    assert.ok(fs.existsSync(path.join(hooksDir, script)), `missing hook script ${script}`);
  }
});

test("neither hook registration file registers a PostToolUse Bash entry (ADR 3794)", () => {
  for (const file of [["settings.json"], ["hooks", "hooks.json"]]) {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", ...file), "utf8"));
    assert.equal(hooks.PostToolUse.some((g) => g.matcher === "Bash"), false, file.join("/"));
  }
});

test("the SubagentStop uncommitted-work guard hook exists under the plugin root (#1619)", () => {
  assert.ok(fs.existsSync(path.join(hooksDir, "subagent-stop-uncommitted-guard.mjs")), "missing subagent-stop-uncommitted-guard.mjs");
});

test("the self-contained hook bundle modules exist under the plugin root (#843)", () => {
  for (const module of ["_bash-command-classify.mjs", "_bash-gate-decisions.mjs", "_run-context.mjs", "_hook-decisions.mjs"]) {
    assert.ok(fs.existsSync(path.join(hooksDir, module)), `missing bundled module ${module}`);
  }
});

test("merge hook descriptions retain the transition owner without requiring a current-head draft gate", () => {
  for (const file of [
    "packages/core/src/claude/hook-decisions.mjs",
    ".claude/hooks/_hook-decisions.mjs",
    ".claude/hooks/pre-tool-use-bash-gate.mjs",
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    const description = source.match(/\*\s+- `gh pr merge`[^]*?(?=\n \*\s+-)/)?.[0];
    assert.ok(description, `${file} must describe its merge boundary`);
    assert.match(description, /GATE-COMMENT-DRAFT-REQUIREMENTS/);
    assert.match(description, /skills\/docs\/gate-review-comment-contract\.md/);
    assert.doesNotMatch(description, /current[- ]head\s+draft_gate/);
    assert.match(description, /current[- ]head\s+pre_approval_gate/);
  }
});

test("no .claude/hooks script imports an unresolvable bare package (#843)", () => {
  // The marketplace plugin bundle has no node_modules, so a bare specifier like
  // `@dev-loops/core/...` is unresolvable from the plugin cache and crashes the hook on load.
  // Hooks (and their vendored bundle modules) may only import `node:` builtins or relative paths.
  const importPattern = /^\s*(?:import|export)\b[^"';]*?\bfrom\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;
  const offenders = [];
  for (const file of fs.readdirSync(hooksDir).filter((f) => f.endsWith(".mjs"))) {
    const body = fs.readFileSync(path.join(hooksDir, file), "utf8");
    // Fresh regex per file: a shared /g regex would carry `lastIndex` across files and skip
    // imports at the top of later files (Copilot review, PR #844).
    for (const match of body.matchAll(new RegExp(importPattern))) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      const resolvable = spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../");
      if (!resolvable) offenders.push(`${file} → ${spec}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Bundled hooks must only import node: builtins or relative paths (no node_modules in the plugin):\n${offenders.join("\n")}`,
  );
});

test("package.json files allowlist ships the plugin hooks", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.ok(pkg.files.includes(".claude/hooks/"), "files allowlist must ship .claude/hooks/");
});

test("bash-gate hook passes through non-gh-pr-ready commands", () => {
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: "npm test" },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.equal(json, null, "no deny output for an allowed command");
});

test("bash-gate hook lets the judge run only its work-order pull; shell, test and build commands are denied (ADR 0106)", () => {
  const pull = "dev-loops-run scripts/github/pull-work-order.mjs j1790000000000-abcdef12";
  const decide = (command, agent_type = "dev-loops:judge") =>
    runHook("pre-tool-use-bash-gate.mjs", { tool_name: "Bash", tool_input: { command }, cwd: repoRoot, agent_type }).json?.hookSpecificOutput?.permissionDecision ?? "allow";
  assert.equal(decide(pull), "allow");
  assert.equal(decide(pull, "judge"), "allow");
  for (const command of ["npm test", "bun run verify", "cat /etc/passwd", `${pull}; id`, `${pull} > out.txt`, `${pull} $(id)`, `${pull} && bun test`, `${pull}\nid`]) {
    assert.equal(decide(command), "deny", command);
  }
  assert.equal(decide("npm test", "review"), "allow", "other workers keep their shell");
});

test("write-guard hook lets the judge write only its verdict files under a checkout's tmp/gate-judge/ (ADR 0106)", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "judge-write-guard-")));
  try {
    // gitFixture is the file's hermetic helper (defined below; tests run after module load).
    for (const args of [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "init"], ["worktree", "add", "-q", "wt"]]) {
      const result = gitFixture(args, root);
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    }
    const rel = "tmp/gate-judge/o-r/pr-7/draft_gate-abc/j1-aa";
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.mkdirSync(path.join(root, "scripts"));
    fs.symlinkSync(path.join(root, "scripts"), path.join(root, rel, "link"));
    // Dangling symlinks: realpath cannot follow them, so only lstat sees the escape.
    fs.symlinkSync(path.join(root, "scripts", "evil.mjs"), path.join(root, rel, "judge-verdict.json"));
    fs.symlinkSync(path.join(root, "scripts", "missing"), path.join(root, "tmp/gate-judge/o-r/dangling"));
    const decide = (tool_input, agent_type = "dev-loops:judge", tool_name = "Write") =>
      runHook("pre-tool-use-write-guard.mjs", { tool_name, tool_input, cwd: root, agent_type }).json?.hookSpecificOutput?.permissionDecision ?? "allow";
    assert.equal(decide({ file_path: path.join(root, rel, "spec-authority-verdict.json") }), "allow");
    assert.equal(decide({ file_path: `${rel}/spec-authority-verdict.json` }, "judge"), "allow", "relative path resolves against cwd");
    assert.equal(decide({ file_path: path.join(root, "wt", rel, "judge-verdict.json") }), "allow", "a linked worktree's tmp root is an emit root");
    for (const tool_input of [{}, { file_path: "" }, { file_path: "package.json" }, { file_path: path.join(root, "scripts/github/pull-work-order.mts") },
      { file_path: `${rel}/../../../../../scripts/judge-verdict.json` }, { file_path: `${rel}/link/judge-verdict.json` }, { file_path: `${rel}/package.json` },
      { file_path: `${rel}/judge-verdict.json` }, { file_path: "tmp/gate-judge/o-r/dangling/judge-verdict.json" },
      { file_path: "tmp/gate-judge/o-r/dangling/tmp/gate-judge/a/b/c/d/judge-verdict.json" },
      { file_path: path.join(root, "scripts/tmp/gate-judge/z/judge-verdict.json") },
      { file_path: "/tmp/gate-judge/z/spec-authority-verdict.json" }]) {
      assert.equal(decide(tool_input), "deny", JSON.stringify(tool_input));
    }
    assert.equal(decide({ notebook_path: path.join(root, "x.ipynb") }, "judge", "NotebookEdit"), "deny");
    assert.equal(decide({ file_path: "package.json" }, "refiner"), "allow", "the judge boundary leaves unrelated agents alone");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bash-gate hook denies an ungated gh pr ready in the target repo (e2e, stubbed guard)", () => {
  // Stub the gate guard to exit 1 (no clean draft_gate evidence) so the spawn + deny wiring is
  // exercised deterministically without touching the network.
  const stub = path.join(repoRoot, "tmp", `gate-stub-deny-${process.pid}.mjs`);
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, "process.exit(1);\n", "utf8");
  try {
    const { code, json } = runHook(
      "pre-tool-use-bash-gate.mjs",
      { tool_name: "Bash", tool_input: { command: "gh pr ready 999999" }, cwd: repoRoot },
      { DEVLOOPS_PRE_PR_READY_GATE_SCRIPT: stub },
    );
    assert.equal(code, 0);
    assert.ok(json, "expected a structured decision");
    assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /the readiness checks did not pass for PR #999999/);
  } finally {
    fs.rmSync(stub, { force: true });
  }
});

test("bash-gate hook surfaces a trust-config refusal (exit 3) with its remedy instead of a missing-verdict deny", () => {
  const stub = path.join(repoRoot, "tmp", `gate-stub-exit3-${process.pid}.mjs`);
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, "process.stderr.write(JSON.stringify({ ok: false, error: 'refusing to run; run: git fetch origin', state: 'missing' }) + '\\n');\nprocess.exit(3);\n", "utf8");
  try {
    const { code, json } = runHook(
      "pre-tool-use-bash-gate.mjs",
      { tool_name: "Bash", tool_input: { command: "gh pr ready 999999" }, cwd: repoRoot },
      { DEVLOOPS_PRE_PR_READY_GATE_SCRIPT: stub },
    );
    assert.equal(code, 0);
    assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /run: git fetch origin/);
  } finally {
    fs.rmSync(stub, { force: true });
  }
});

test("bash-gate hook allows gh pr ready when the (stubbed) draft gate passes", () => {
  const stub = path.join(repoRoot, "tmp", `gate-stub-pass-${process.pid}.mjs`);
  fs.mkdirSync(path.dirname(stub), { recursive: true });
  fs.writeFileSync(stub, "process.exit(0);\n", "utf8");
  try {
    const { code, json } = runHook(
      "pre-tool-use-bash-gate.mjs",
      { tool_name: "Bash", tool_input: { command: "gh pr ready 999999" }, cwd: repoRoot },
      { DEVLOOPS_PRE_PR_READY_GATE_SCRIPT: stub },
    );
    assert.equal(code, 0);
    assert.equal(json, null, "gate-passed ready must be allowed");
  } finally {
    fs.rmSync(stub, { force: true });
  }
});

test("bash-gate hook denies a raw gh pr create in the target repo (e2e)", () => {
  // No gate stub needed — create is an unconditional block routing to the wrapper.
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: "gh pr create --title x --body y" },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /dev-loops-run --repo-root <checkout> cli\/index\.mjs pr create/);
});

test("bash-gate hook allows the create-pr.mjs wrapper (e2e)", () => {
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: "node scripts/github/create-pr.mjs --title x --fill" },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.equal(json, null, "the canonical wrapper must pass through");
});

test("bash-gate hook denies an inline interpreter in the target repo (e2e, #1622 decision seam)", () => {
  // Regression for the #1622 enforcement-seam finding: the six guard-rule predicates are decided in
  // decideBashGate, so the real hook deny path (line ~65 short-circuit) must exercise at least one of
  // them. Reverting the predicate from the early-return short-circuit must fail this test.
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: 'node -e "console.log(1)"' },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.ok(json, "expected a structured deny for an inline interpreter");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /OPS-NO-INLINE-INTERPRETER/);
});

test("bash-gate hook denies a raw gh api sub_issues write in the target repo (e2e, #1622)", () => {
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: "gh api -X POST repos/mfittko/dev-loops/issues/5/sub_issues -f child=6" },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.ok(json, "expected a structured deny for a sub_issues write");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /manage-sub-issues/);
});

// A throwaway git repo (outside this repo's own worktree) carrying only a `.devloops` config
// file variant — enough for `git rev-parse --show-toplevel` to resolve without a remote (the
// managed-context check never needs repoSlug).
function makeManagedConfigRepo(configFilename) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-devloops-variant-"));
  initGitFixture(dir, { commit: null });
  if (configFilename) {
    fs.writeFileSync(path.join(dir, configFilename), "schemaVersion: 1\n", "utf8");
  }
  return dir;
}

test("bash-gate hook recognizes every .devloops config variant (bare/.yaml/.yml/.json) as a managed repo — denies git stash (e2e, config-variant fail-closed gap)", () => {
  // Mirrors the config loader's own variant list (config.mts's `["", ".yaml", ".yml", ".json"]`
  // loop). git stash is a clean signal here: `inManagedRepo` (and thus the deny) is gated purely
  // on `inManagedContext`, with no repoSlug/network dependency to stub.
  for (const ext of ["", ".yaml", ".yml", ".json"]) {
    const dir = makeManagedConfigRepo(`.devloops${ext}`);
    try {
      const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
        tool_name: "Bash",
        tool_input: { command: "git stash" },
        cwd: dir,
      });
      assert.equal(code, 0);
      assert.ok(json, `.devloops${ext} must be recognized as a managed-repo config (git stash must be denied)`);
      assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
      assert.match(json.hookSpecificOutput.permissionDecisionReason, /git stash blocked/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// bash-gate hook — coordinator verify-command delegation boundary (#2082)
// ---------------------------------------------------------------------------

test("bash-gate hook denies a dev-loop coordinator running bun run verify under strict coordinator enforcement (e2e)", () => {
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    { tool_name: "Bash", tool_input: { command: "bun run verify" }, cwd: repoRoot, agent_type: "dev-loop" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /COORDINATOR-VERIFY-BOUNDARY/);
});

test("bash-gate hook allows a worker subagent running bun run verify under strict coordinator enforcement (e2e)", () => {
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    { tool_name: "Bash", tool_input: { command: "bun run verify" }, cwd: repoRoot, agent_type: "developer" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json, null, "worker subagent (developer) must not be denied by the coordinator verify boundary");
});

test("bash-gate hook allows a dev-loop coordinator running bun run verify when DEVLOOPS_COORDINATOR_READONLY is unset (fail-open, e2e)", () => {
  const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
    tool_name: "Bash",
    tool_input: { command: "bun run verify" },
    cwd: repoRoot,
    agent_type: "dev-loop",
  });
  assert.equal(code, 0);
  assert.equal(json, null, "no deny when DEVLOOPS_COORDINATOR_READONLY is unset");
});

test("bash-gate hook denies a namespaced dev-loops:dev-loop coordinator running bun run verify under strict coordinator enforcement (#2082 pre-PR review, e2e)", () => {
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    { tool_name: "Bash", tool_input: { command: "bun run verify" }, cwd: repoRoot, agent_type: "dev-loops:dev-loop" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /COORDINATOR-VERIFY-BOUNDARY/);
});

test("bash-gate hook allows a namespaced dev-loops:developer worker running bun run verify under strict coordinator enforcement (#2082 pre-PR review, e2e)", () => {
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    { tool_name: "Bash", tool_input: { command: "bun run verify" }, cwd: repoRoot, agent_type: "dev-loops:developer" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json, null, "namespaced worker subagent must not be denied by the coordinator verify boundary");
});

test("bash-gate hook ALLOWS a null-agent_type (top-level/inline) bun run verify under strict coordinator enforcement — this boundary scopes to the dispatched coordinator subagent only, not the top-level agent (Copilot round-2 #2326, e2e)", () => {
  // The coordinator-verify-delegation boundary is keyed on agent_type === "dev-loop" (a DISPATCHED
  // coordinator subagent). The top-level/inline agent has agent_type null and is governed by the
  // SEPARATE main-agent boundary (DEVLOOPS_MAIN_AGENT_READONLY), not this one — see
  // skills/docs/main-agent-contract.md's "Guarded surface and deliberate ceilings" note. This test
  // locks that scope: a null agent_type must NOT be denied here, even under strict enforcement.
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    { tool_name: "Bash", tool_input: { command: "bun run verify" }, cwd: repoRoot, agent_type: null },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(
    json,
    null,
    "a null agent_type (top-level/inline agent) must not be denied by the coordinator-verify boundary — that is the main-agent boundary's job",
  );
});

test("bash-gate hook denies a dev-loop coordinator running an env-flag-wrapped verify command under strict coordinator enforcement (Copilot round-2 #2326, e2e)", () => {
  // `env -u DEVLOOPS_COORDINATOR_READONLY bun run verify` does not change the HOOK's own decision
  // (the `-u` affects only the child process env); the real gap Copilot flagged was the classifier
  // not matching an `env` OPTION form at all. Locks the classifier extension end-to-end.
  const { code, json } = runHook(
    "pre-tool-use-bash-gate.mjs",
    {
      tool_name: "Bash",
      tool_input: { command: "env -u DEVLOOPS_COORDINATOR_READONLY bun run verify" },
      cwd: repoRoot,
      agent_type: "dev-loop",
    },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /COORDINATOR-VERIFY-BOUNDARY/);
});

test("bash-gate hook allows git stash in a repo with no .devloops config at all (unmanaged, pass-through)", () => {
  const dir = makeManagedConfigRepo(null);
  try {
    const { code, json } = runHook("pre-tool-use-bash-gate.mjs", {
      tool_name: "Bash",
      tool_input: { command: "git stash" },
      cwd: dir,
    });
    assert.equal(code, 0);
    assert.equal(json, null, "an unmanaged repo (no .devloops config present) must not gate git stash");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("write-guard hook fails open when enforcement is disabled (default)", () => {
  const { code, json } = runHook("pre-tool-use-write-guard.mjs", {
    tool_name: "Write",
    tool_input: { file_path: path.join(repoRoot, "package.json") },
    cwd: repoRoot,
  });
  assert.equal(code, 0);
  assert.equal(json, null, "no deny when DEVLOOPS_MAIN_AGENT_READONLY is unset");
});

test("write-guard hook denies a main-agent repo mutation under strict enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot },
    { DEVLOOPS_MAIN_AGENT_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /Main-agent read-only boundary/);
});

test("write-guard hook denies a main-agent notebook_path mutation of a tracked file under strict enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(repoRoot, "package.json") }, cwd: repoRoot },
    { DEVLOOPS_MAIN_AGENT_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json?.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /Main-agent read-only boundary/);
});

test("write-guard hook allows a dev-loop subagent (run id) mutation under strict enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot },
    { DEVLOOPS_MAIN_AGENT_READONLY: "1", DEVLOOPS_RUN_ID: "devloops-test" },
  );
  assert.equal(code, 0);
  assert.equal(json, null, "subagent run-id context must be allowed");
});

test("write-guard hook allows a gitignored path under strict enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "tmp", "scratch.txt") }, cwd: repoRoot },
    { DEVLOOPS_MAIN_AGENT_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json, null, "gitignored tmp/ path must be allowed");
});

// ---------------------------------------------------------------------------
// Coordinator→worker delegation boundary — e2e hook behavior (boundary 3, #2082)
// ---------------------------------------------------------------------------

test("write-guard hook denies a dev-loop coordinator tracked-file write under strict coordinator enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot, agent_type: "dev-loop" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /Coordinator→worker delegation boundary/);
});

test("write-guard hook requires a worker grant independently of strict coordinator enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot, agent_type: "developer" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /WORKER_NO_GRANT/);
});

test("write-guard hook allows a dev-loop coordinator writing a gitignored tmp/ path under strict coordinator enforcement", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "tmp", "scratch.txt") }, cwd: repoRoot, agent_type: "dev-loop" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json, null, "gitignored tmp/ path must be allowed even for the coordinator");
});

test("write-guard hook denies a namespaced dev-loops:dev-loop coordinator tracked-file write under strict coordinator enforcement (#2082 pre-PR review)", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot, agent_type: "dev-loops:dev-loop" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.ok(json, "expected a structured decision");
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /Coordinator→worker delegation boundary/);
});

test("write-guard hook requires the same grant for a namespaced dev-loops:developer worker (#2082)", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot, agent_type: "dev-loops:developer" },
    { DEVLOOPS_COORDINATOR_READONLY: "1" },
  );
  assert.equal(code, 0);
  assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /WORKER_NO_GRANT/);
});

test("write-guard hook allows a dev-loop coordinator tracked-file write when DEVLOOPS_COORDINATOR_READONLY is unset (fail-open)", () => {
  const { code, json } = runHook(
    "pre-tool-use-write-guard.mjs",
    { tool_name: "Write", tool_input: { file_path: path.join(repoRoot, "package.json") }, cwd: repoRoot, agent_type: "dev-loop" },
    {},
  );
  assert.equal(code, 0);
  assert.equal(json, null, "no deny when DEVLOOPS_COORDINATOR_READONLY is unset");
});

// ---------------------------------------------------------------------------
// Wrong-checkout guard — e2e hook script behavior (boundary 1)
// ---------------------------------------------------------------------------
// The pure decider is unit-tested in packages/core/test/claude-hook-decisions.test.mjs;
// these exercise the hand-authored hook WIRING end to end: the git-worktree-list /
// check-ignore fact resolution, realpathNearestExisting, the suggested-path hint, AND the
// outer-catch fail-safe that denies an escaping write when `git worktree list` is
// unresolvable while cwd is under a worktree (AC4). Always-on: no DEVLOOPS_MAIN_AGENT_READONLY.
// Mutation anchor: revert the catch-block fail-safe and the escaping-target deny stops firing.

// Hermetic git env for the throwaway fixtures: pin an identity (CI runners may omit
// user.name/email) AND clear any ambient GIT_DIR/GIT_WORK_TREE/GIT_COMMON_DIR/GIT_INDEX_FILE
// so the fixture's git commands can never operate on the wrong repo (e.g. when these tests
// run inside a git hook or a CI step that sets them).
// `-c commit.gpgsign=false` (a repo-local signing config would fail the throwaway commit)
// and `-c core.hooksPath=` (never run this repo's own hooks against the fixture).
const gitFixture = (args, cwd) =>
  spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...gitEnvNoDirOverrides(),
      GIT_INDEX_FILE: undefined,
      GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
    },
  });

// A self-contained main checkout + a real linked worktree under its tmp/worktrees/, in os.tmpdir()
// (never under this repo, so it never pollutes repoRoot's own `git worktree list`).
function makeMainAndLinkedWorktree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcg-e2e-"));
  const main = path.join(root, "main");
  fs.mkdirSync(main, { recursive: true });
  initGitFixture(main, { branch: "main" });
  const wt = path.join(main, "tmp", "worktrees", "dev-loops", "issue-x");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  runGitFixture(main, ["worktree", "add", "-q", "-b", "issue-x", wt]);
  return { root, main, wt };
}

test("write-guard hook DENIES a main-checkout tracked-path write while cwd is a linked worktree (#1994 e2e, AC1)", () => {
  const { root, main, wt } = makeMainAndLinkedWorktree();
  try {
    const { code, json } = runHook("pre-tool-use-write-guard.mjs", {
      tool_name: "Write",
      tool_input: { file_path: path.join(main, "scripts", "x.mjs") }, // MAIN checkout, not the worktree
      cwd: wt,
    });
    assert.equal(code, 0);
    assert.ok(json, "expected a structured deny decision");
    assert.equal(json.hookSpecificOutput.permissionDecision, "deny");
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /WORKTREE-WRONG-CHECKOUT-GUARD/);
    // the hint names the worktree-local path to use instead
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /issue-x[/\\]scripts[/\\]x\.mjs/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("write-guard hook ALLOWS an in-worktree write from a linked worktree cwd (#1994 e2e, AC2)", () => {
  const { root, wt } = makeMainAndLinkedWorktree();
  try {
    const { code, json } = runHook("pre-tool-use-write-guard.mjs", {
      tool_name: "Write",
      tool_input: { file_path: path.join(wt, "scripts", "x.mjs") },
      cwd: wt,
    });
    assert.equal(code, 0);
    assert.equal(json, null, "an in-worktree write must be allowed");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("write-guard hook DENIES again with DEVLOOPS_ALLOW_MAIN unset but ALLOWS with it set (#1994 e2e, AC3 override)", () => {
  const { root, main, wt } = makeMainAndLinkedWorktree();
  try {
    const payload = { tool_name: "Write", tool_input: { file_path: path.join(main, "scripts", "x.mjs") }, cwd: wt };
    assert.equal(runHook("pre-tool-use-write-guard.mjs", payload).json.hookSpecificOutput.permissionDecision, "deny");
    const overridden = runHook("pre-tool-use-write-guard.mjs", payload, { DEVLOOPS_ALLOW_MAIN: "1" });
    assert.equal(overridden.json, null, "DEVLOOPS_ALLOW_MAIN=1 authorizes the deliberate main-checkout write");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AC4 fail-safe, hook Path B: `git worktree list` is UNRESOLVABLE (cwd is a non-git dir whose
// path is under tmp/worktrees/). The guard must still refuse a write escaping cwd's subtree.
function makeNonGitWorktreeDir() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcg-nogit-"));
  const dir = path.join(root, "tmp", "worktrees", "dev-loops", "issue-y");
  fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}

test("write-guard hook FAILS SAFE (deny) on an unresolvable git-worktree-list context while under a worktree (#1994 e2e, AC4)", () => {
  const { root, dir } = makeNonGitWorktreeDir();
  try {
    // Target escapes cwd's subtree → deny (fail-safe).
    const escaping = runHook("pre-tool-use-write-guard.mjs", {
      tool_name: "Write", tool_input: { file_path: path.join(os.tmpdir(), "elsewhere.txt") }, cwd: dir,
    });
    assert.equal(escaping.code, 0);
    assert.ok(escaping.json, "expected a structured deny decision");
    assert.equal(escaping.json.hookSpecificOutput.permissionDecision, "deny");
    assert.match(escaping.json.hookSpecificOutput.permissionDecisionReason, /WORKTREE-WRONG-CHECKOUT-GUARD/);

    // A write inside cwd's own subtree is still allowed.
    const inside = runHook("pre-tool-use-write-guard.mjs", {
      tool_name: "Write", tool_input: { file_path: path.join(dir, "sub", "f.txt") }, cwd: dir,
    });
    assert.equal(inside.json, null, "in-cwd-subtree write must be allowed even when git-list is unresolvable");

    // The override authorizes the escaping write.
    const overridden = runHook("pre-tool-use-write-guard.mjs", {
      tool_name: "Write", tool_input: { file_path: path.join(os.tmpdir(), "elsewhere.txt") }, cwd: dir,
    }, { DEVLOOPS_ALLOW_MAIN: "1" });
    assert.equal(overridden.json, null, "DEVLOOPS_ALLOW_MAIN=1 overrides the fail-safe deny");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// SubagentStop uncommitted-work guard (#1619) — e2e hook script behavior
// ---------------------------------------------------------------------------
// The guard fires only under tmp/worktrees/. Build a throwaway git repo there so the hook's
// real `git status --porcelain` + decider path is exercised end to end (not just the pure
// decider, which is covered in packages/core/test/claude-hook-decisions.test.mjs). Mutation
// anchor: revert the guard's block branch and the dirty case stops blocking.

function makeWorktree(slug, dirty) {
  const dir = path.join(repoRoot, "tmp", "worktrees", `subagent-stop-test-${slug}-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  // A fresh `git init` is already a clean worktree (empty `git status --porcelain`). git commit
  // is intentionally avoided so the test does not depend on a configured git user identity —
  // CI runners may omit user.name/user.email, which left `committed.txt` staged and made the
  // "clean" case dirty (the #1619 CI regression). An untracked file is enough to be dirty.
  initGitFixture(dir, { commit: null });
  if (dirty) {
    fs.writeFileSync(path.join(dir, "uncommitted.txt"), "dirty\n", "utf8");
  }
  return dir;
}

test("SubagentStop hook blocks a subagent stop with a dirty worktree under tmp/worktrees/ (#1619)", () => {
  const dir = makeWorktree("dirty", true);
  try {
    const decision = evaluateSubagentStop({ cwd: dir });
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
    assert.match(decision.reason, /uncommitted\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SubagentStop hook blocks a dirty worktree when the hook starts through a symlink", () => {
  const dir = makeWorktree("symlink", true);
  const linkRoot = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-stop-link-"));
  try {
    const link = path.join(linkRoot, "hooks");
    fs.symlinkSync(hooksDir, link);
    const input = { cwd: dir, agent_type: "developer" };
    const real = runHook("subagent-stop-uncommitted-guard.mjs", input);
    const linked = runHook(path.relative(hooksDir, path.join(link, "subagent-stop-uncommitted-guard.mjs")), input);
    assert.equal(real.code, 2);
    assert.match(real.stderr, /LOCAL-COMMIT-BEFORE-EXIT/);
    assert.deepEqual(linked, real);
  } finally {
    fs.rmSync(linkRoot, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Edited-path source (#3801): the cwd is a main checkout outside tmp/worktrees/; the edits sit in a linked worktree.
function withEditedWorktree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-stop-edited-"));
  try {
    const main = path.join(root, "main");
    fs.mkdirSync(main);
    initGitFixture(main, { branch: "main" });
    const wt = path.join(main, "tmp", "worktrees", "issue-1");
    runGitFixture(main, ["worktree", "add", "-q", "-b", "issue-1", wt]);
    const transcript = path.join(root, "transcript.jsonl");
    const writeTranscript = (...files) => fs.writeFileSync(
      transcript,
      "not json\n" + files.map((f) => JSON.stringify({ message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: f } }] } })).join("\n") + "\n",
      "utf8",
    );
    const input = { cwd: main, agent_type: "developer", agent_transcript_path: transcript };
    fn({ main, wt, input, writeTranscript });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("SubagentStop hook blocks an editing subagent with an uncommitted edit in a worktree outside its cwd (#3801)", () => {
  withEditedWorktree(({ wt, input, writeTranscript }) => {
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(wt, "b.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(wt, "c.ipynb"), "{}\n", "utf8");
    writeTranscript(path.join(wt, "a.txt"));
    // MultiEdit (file_path) and NotebookEdit (notebook_path) lines exercise both input keys.
    const toolLine = (name, input) => JSON.stringify({ message: { content: [{ type: "tool_use", name, input }] } });
    fs.appendFileSync(
      input.agent_transcript_path,
      toolLine("MultiEdit", { file_path: path.join(wt, "b.txt") }) + "\n" + toolLine("NotebookEdit", { notebook_path: path.join(wt, "c.ipynb") }) + "\n",
      "utf8",
    );
    const decision = evaluateSubagentStop(input);
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
    assert.match(decision.reason, /issue-1/);
    assert.match(decision.reason, /a\.txt/);
    assert.match(decision.reason, /b\.txt/);
    assert.match(decision.reason, /c\.ipynb/);
    // A second stop in the same sequence is allowed with an advisory.
    assert.equal(evaluateSubagentStop({ ...input, stop_hook_active: true }).decision, "allow");
  });
});

test("SubagentStop hook allows the cwd check on a continued stop with an advisory", () => {
  withEditedWorktree(({ wt, input, writeTranscript }) => {
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    writeTranscript(path.join(wt, "a.txt"));
    const decision = evaluateSubagentStop({ ...input, cwd: wt, stop_hook_active: true });
    assert.equal(decision.decision, "allow");
    assert.equal(decision.advisory, true);
    assert.match(decision.reason, /a\.txt/);
  });
});

test("SubagentStop hook allows an editing subagent that committed its edit, and ignores dirt it did not edit (#3801)", () => {
  withEditedWorktree(({ wt, input, writeTranscript }) => {
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(wt, "other.txt"), "y\n", "utf8");
    writeTranscript(path.join(wt, "a.txt"));
    runGitFixture(wt, ["add", "a.txt"]);
    runGitFixture(wt, ["commit", "-q", "-m", "a"]);
    assert.equal(evaluateSubagentStop(input).decision, "allow");
  });
});

test("SubagentStop hook ignores an errored edit call, and matches edited paths literally (#3801)", () => {
  withEditedWorktree(({ wt, input }) => {
    const line = (block) => JSON.stringify({ message: { content: [block] } });
    const edit = (id, file) => line({ type: "tool_use", id, name: "Edit", input: { file_path: file } });
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(wt, "[ab].txt"), "x\n", "utf8");
    runGitFixture(wt, ["add", "[ab].txt"]);
    runGitFixture(wt, ["commit", "-q", "-m", "ab"]);
    // The errored Edit of the dirty a.txt is no edit.
    fs.writeFileSync(input.agent_transcript_path, [
      edit("t1", path.join(wt, "a.txt")),
      line({ type: "tool_result", tool_use_id: "t1", is_error: true, content: "denied" }),
    ].join("\n") + "\n", "utf8");
    assert.equal(evaluateSubagentStop(input).decision, "allow");
    // The committed [ab].txt is the only edited path; the glob-matching dirty a.txt is not reported.
    fs.writeFileSync(input.agent_transcript_path, edit("t2", path.join(wt, "[ab].txt")) + "\n", "utf8");
    assert.equal(evaluateSubagentStop(input).decision, "allow");
  });
});

test("SubagentStop hook blocks an edit made through an in-tree symlinked directory (#3801)", () => {
  withEditedWorktree(({ wt, input, writeTranscript }) => {
    fs.mkdirSync(path.join(wt, "skills", "a"), { recursive: true });
    fs.writeFileSync(path.join(wt, "skills", "a", "f.md"), "x\n", "utf8");
    fs.symlinkSync("skills", path.join(wt, ".pi"));
    runGitFixture(wt, ["add", "."]);
    runGitFixture(wt, ["commit", "-q", "-m", "base"]);
    fs.writeFileSync(path.join(wt, "skills", "a", "f.md"), "y\n", "utf8");
    // Accepted forms: the real path and the path through the symlinked directory.
    for (const edited of [path.join(wt, "skills", "a", "f.md"), path.join(wt, ".pi", "a", "f.md")]) {
      writeTranscript(edited);
      const decision = evaluateSubagentStop(input);
      assert.equal(decision.decision, "block", edited);
      assert.match(decision.reason, /f\.md/);
    }
  });
});

test("SubagentStop hook keeps a root's dirt when git status fails for another edited root (#3801)", () => {
  withEditedWorktree(({ main, wt, input, writeTranscript }) => {
    const wt2 = path.join(main, "tmp", "worktrees", "issue-2");
    runGitFixture(main, ["worktree", "add", "-q", "-b", "issue-2", wt2]);
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(wt2, "b.txt"), "x\n", "utf8");
    writeTranscript(path.join(wt2, "b.txt"), path.join(wt, "a.txt"));
    const execFileSyncImpl = (command, args, options) => {
      if (args.includes("status") && options.cwd.endsWith("issue-2")) throw new Error("status failed");
      return execFileSync(command, args, options);
    };
    const decision = evaluateSubagentStop(input, { execFileSyncImpl });
    assert.equal(decision.decision, "block");
    assert.match(decision.reason, /a\.txt/);
    assert.doesNotMatch(decision.reason, /b\.txt/);
  });
});

test("SubagentStop hook falls back to the cwd-only result for a missing, empty or cwd-root-edit transcript (#3801)", () => {
  withEditedWorktree(({ main, wt, input, writeTranscript }) => {
    fs.writeFileSync(path.join(wt, "a.txt"), "x\n", "utf8");
    assert.equal(evaluateSubagentStop({ ...input, agent_transcript_path: path.join(wt, "missing.jsonl") }).decision, "allow");
    writeTranscript();
    assert.equal(evaluateSubagentStop(input).decision, "allow");
    // An unlisted directory under tmp/worktrees whose containing root is the cwd root (main): skipped.
    const ghost = path.join(main, "tmp", "worktrees", "ghost", "a.txt");
    fs.mkdirSync(path.dirname(ghost), { recursive: true });
    fs.writeFileSync(ghost, "x\n", "utf8");
    writeTranscript(ghost);
    assert.equal(evaluateSubagentStop(input).decision, "allow");
  });
});

test("SubagentStop hook allows a clean worktree under tmp/worktrees/ (#1619)", () => {
  const dir = makeWorktree("clean", false);
  try {
    const { code, stderr } = runHook("subagent-stop-uncommitted-guard.mjs", { cwd: dir });
    assert.equal(code, 0, "clean worktree must stop normally");
    assert.doesNotMatch(stderr, /^(?:policy-hook|stop):/m, "no block output for a clean worktree");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SubagentStop hook is unaffected by a cwd outside tmp/worktrees/ (#1619)", () => {
  // A cwd that is genuinely NOT under tmp/worktrees/ (os.tmpdir() is outside the repo tree).
  // The guard short-circuits on isUnderWorktreePath before git even runs, so the stop is allowed
  // regardless of git state. (repoRoot itself is under tmp/worktrees/ when tests run from a
  // worktree, so it cannot stand in for the outside case here.)
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-stop-outside-"));
  try {
    const { code, stderr } = runHook("subagent-stop-uncommitted-guard.mjs", { cwd: outside });
    assert.equal(code, 0, "cwd outside tmp/worktrees/ must be unaffected");
    assert.doesNotMatch(stderr, /^(?:policy-hook|stop):/m);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("SubagentStop hook exempts an interactive session awaiting commit authorization (#1619)", () => {
  const dir = makeWorktree("exempt", true);
  try {
    const { code, stderr } = runHook(
      "subagent-stop-uncommitted-guard.mjs",
      { cwd: dir },
      { DEVLOOPS_COMMIT_AUTH_PENDING: "1" },
    );
    assert.equal(code, 0, "pending-commit-authorization session must be exempt");
    assert.doesNotMatch(stderr, /^(?:policy-hook|stop):/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SubagentStop hook stays enforced for an editing dispatch — the removed orchestrator-owned-commit env var grants no escape (#1936)", () => {
  // #1936: the #1786 DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT exemption was removed. Setting it (as a
  // leaked/stale env var) must NOT exempt a dirty worktree — the "edit here, commit there" split
  // that deadlocked an editing subagent under a task-scoped no-commit instruction is gone. The
  // only resolution is to commit the dispatch's own work. Mutation anchor: reintroducing the
  // env-var allow branch in the hook would flip this exit code back to 0 and re-open the deadlock.
  const decision = evaluateSubagentStop(
    { cwd: path.join(repoRoot, "tmp", "worktrees", "editing") },
    {
      env: { DEVLOOPS_ORCHESTRATOR_OWNS_COMMIT: "1" },
      execFileSyncImpl: () => "?? uncommitted.txt\n",
    },
  );
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
});

test("SubagentStop hook fail-safe-allows a mkdir-only (non-git) dir under tmp/worktrees/ (#1685)", () => {
  // Every makeWorktree() fixture calls `git init`, so the hook always sees a valid git repo and
  // the fail-safe-allow catch path (`execFileSync("git", ["status","--porcelain"], { timeout:
  // 5000 })` throws → porcelain="" → allow the stop) is never exercised e2e. This test creates
  // the dir with `mkdir` only (no `git init`) OUTSIDE any git repo — so `git status --porcelain`
  // throws and the catch allows the stop: exit 0 + no block output. A dir under the repo's own
  // tmp/worktrees/ is nested inside the surrounding git repo, so git status would succeed there
  // and report the untracked dir as dirty instead of throwing; hosting the non-git dir under
  // os.tmpdir() (outside every repo, like the existing outside-path test) makes git genuinely
  // fail while the path still carries a tmp/worktrees/ segment so isUnderWorktreePath stays real.
  // Non-goal: the fail-safe allow on git error/timeout is the correct behavior — this test pins
  // it, it does not change it.
  const dir = path.join(os.tmpdir(), "tmp", "worktrees", `subagent-stop-test-nongit-${process.pid}`);
  // mkdir only — deliberately NO `git init` (and outside any git repo)
  fs.mkdirSync(dir, { recursive: true });
  try {
    const { code, stderr } = runHook("subagent-stop-uncommitted-guard.mjs", { cwd: dir });
    assert.equal(code, 0, "non-git dir under tmp/worktrees/ must fail-safe allow the stop (exit 0)");
    assert.doesNotMatch(stderr, /^(?:policy-hook|stop):/m, "fail-safe-allow path must not emit block output");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SubagentStop hook still blocks when porcelain output exceeds the 1MB Node default maxBuffer (#1686)", () => {
  // With Node's default execFileSync maxBuffer (1MB), `git status --porcelain` throws
  // ERR_CHILD_PROCESS_STDIO_MAXBUFFER once the output crosses that size, and the catch
  // turns that into a fail-safe allow — defeating the guard on exactly the worktrees
  // with the most uncommitted work. The hook raises maxBuffer to 10MB; this test
  // creates enough long-named untracked files to push porcelain past 1MB and asserts
  // the guard still blocks. Each fixture file's porcelain line is the `?? ` status prefix
  // (3 bytes) + the filename + a newline (1 byte); with the 241-byte filename below that's
  // 245 bytes/line, so ~4600 files (~1.1MB) clears the 1MB bound while real (much shorter)
  // paths need far more to hit the same bound. Beyond 10MB (~43k+ such long-line paths) the
  // fail-safe allow is the documented ceiling.
  const name = (i) => `f${String(i).padStart(5, "0")}-${"x".repeat(230)}.txt`;
  const porcelain = Array.from({ length: 4600 }, (_, i) => `?? ${name(i)}`).join("\n");
  const dirtyLineCount = porcelain.split("\n").length;
  assert.ok(Buffer.byteLength(porcelain, "utf8") > 1024 * 1024);
  let commandOptions;
  const decision = evaluateSubagentStop(
    { cwd: path.join(repoRoot, "tmp", "worktrees", "maxbuffer") },
    {
      execFileSyncImpl: (_command, _args, options) => {
        commandOptions = options;
        return porcelain;
      },
    },
  );
  assert.equal(commandOptions.maxBuffer, 10 * 1024 * 1024);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /LOCAL-COMMIT-BEFORE-EXIT/);
  // The reason itself stays bounded at 50 paths and reports the actual remainder.
  const MAX_LISTED_DIRTY_PATHS = 50;
  const expectedRemainder = dirtyLineCount - MAX_LISTED_DIRTY_PATHS;
  assert.match(decision.reason, new RegExp(`… and ${expectedRemainder} more`));
});

test("the Agent|Task dispatch guard is registered in settings.json and hooks.json", () => {
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8"));
  const project = settings.hooks.PreToolUse.find((h) => h.matcher === "Agent|Task");
  assert.ok(project, "Agent|Task PreToolUse matcher must be registered in settings.json");
  assert.match(project.hooks[0].command, /\$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\/pre-tool-use-agent-guard\.mjs/);
  const plugin = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "hooks", "hooks.json"), "utf8")).hooks.PreToolUse.find((h) => h.matcher === "Agent|Task");
  assert.ok(plugin, "Agent|Task PreToolUse matcher must be registered in hooks.json");
  assert.match(plugin.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/pre-tool-use-agent-guard\.mjs/);
});

test("the approval guard and the ask-approval hook are registered in hooks.json (MERGE-ASK-APPROVAL)", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "hooks", "hooks.json"), "utf8")).hooks;
  const guard = hooks.PreToolUse.find((h) => h.hooks.some((x) => x.command.includes("pre-tool-use-approval-guard.mjs")));
  assert.ok(guard, "the approval guard must be registered under PreToolUse in hooks.json");
  assert.match(guard.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/pre-tool-use-approval-guard\.mjs/);
  const ask = hooks.PostToolUse.find((h) => h.matcher === "AskUserQuestion");
  assert.ok(ask, "the AskUserQuestion PostToolUse matcher must be registered in hooks.json");
  assert.match(ask.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/post-tool-use-ask-approval\.mjs/);
  const answersGuard = hooks.PreToolUse.find((h) => h.matcher === "AskUserQuestion");
  assert.ok(answersGuard, "the AskUserQuestion PreToolUse answers guard must be registered in hooks.json");
  assert.match(answersGuard.hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/pre-tool-use-ask-answers-guard\.mjs/);
  const settings = JSON.parse(fs.readFileSync(path.join(repoRoot, ".claude", "settings.json"), "utf8")).hooks;
  const projectGuard = settings.PreToolUse.find((h) => h.matcher === "AskUserQuestion");
  assert.ok(projectGuard, "the AskUserQuestion PreToolUse answers guard must be registered in settings.json");
  assert.match(projectGuard.hooks[0].command, /\$\{CLAUDE_PROJECT_DIR\}\/\.claude\/hooks\/pre-tool-use-ask-answers-guard\.mjs/);
});

test("agent-guard hook denies a dev-loop gate-pointer review dispatch, allows a prose-briefed one and the main session (e2e)", () => {
  const run = (prompt, agent_type) => runHook("pre-tool-use-agent-guard.mjs", {
    tool_name: "Agent",
    tool_input: { subagent_type: "dev-loops:review", description: "review", prompt },
    cwd: repoRoot,
    ...(agent_type ? { agent_type } : {}),
  });
  const pointer = buildDispatchPointer({ workOrderRef: "review:o/r#7:draft_gate:abc123:u1", workOrderDigest: "ab12cd", executionIdentity: "r1790000000000-abcdef12-u1" });
  const denied = run(pointer, "dev-loops:dev-loop");
  assert.equal(denied.code, 0);
  assert.equal(denied.json?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(denied.json.hookSpecificOutput.permissionDecisionReason, /GATE_COORDINATOR_REQUIRED/);
  const judge = runHook("pre-tool-use-agent-guard.mjs", { tool_name: "Agent", tool_input: { subagent_type: "dev-loops:judge", description: "judge", prompt: "Judge PR 7." }, cwd: repoRoot, agent_type: "dev-loops:dev-loop" });
  assert.equal(judge.json?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(judge.json.hookSpecificOutput.permissionDecisionReason, /GATE_COORDINATOR_REQUIRED/);
  const prose = run("Pre-PR review of the fix: git diff abc123..def456.", "dev-loops:dev-loop");
  assert.equal(prose.code, 0);
  assert.equal(prose.json, null, "no deny output for a prose-briefed dev-loop review dispatch");
  const allowed = run("Review PR 7.");
  assert.equal(allowed.code, 0);
  assert.equal(allowed.json, null, "no deny output for a main-session dispatch");
});

test("agent-guard hook resolves a short judge pointer through the execution index: only a review-gate or external_threads ref is allowed (ADR 0267)", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-guard-judge-index-")));
  try {
    for (const args of [["init", "-q"], ["commit", "-q", "--allow-empty", "-m", "init"]]) {
      const result = gitFixture(args, root);
      assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    }
    const id = (n) => `j179000000000${n}-abcdef12`;
    const seed = (identity, workOrderRef) => {
      fs.mkdirSync(path.join(root, "tmp", "work-order-executions"), { recursive: true });
      fs.writeFileSync(path.join(root, "tmp", "work-order-executions", `${identity}.json`), JSON.stringify({ executionIdentity: identity, workOrderRef, workOrderDigest: "sha256:ab" }));
    };
    seed(id(1), `judge:o/r#7:review:${"a".repeat(40)}:${id(1)}`);
    seed(id(2), `judge:o/r#7:pre_approval_gate:${"a".repeat(40)}:${id(2)}`);
    const decide = (identity) => runHook("pre-tool-use-agent-guard.mjs", {
      tool_name: "Agent",
      tool_input: { subagent_type: "dev-loops:judge", description: "judge", prompt: `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${identity}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.` },
      cwd: root,
      agent_type: "dev-loops:dev-loop",
    }).json?.hookSpecificOutput?.permissionDecision ?? "allow";
    assert.equal(decide(id(1)), "allow", "review-gate ref resolved through the index");
    assert.equal(decide(id(2)), "deny", "lifecycle-gate ref");
    assert.equal(decide(id(3)), "deny", "identity with no index entry");
    seed(id(6), `judge:o/r#7:external_threads:${"a".repeat(40)}:${id(6)}`);
    assert.equal(decide(id(6)), "allow", "thread-mode ref resolved through the index");
    seed(id(7), `judge:o/r#7:issue_triage:${"a".repeat(40)}:${id(7)}`);
    assert.equal(decide(id(7)), "allow", "triage-mode ref resolved through the index");
    seed(id(8), `judge:o/r#7:draft_gate:${"a".repeat(40)}:${id(8)}`);
    assert.equal(decide(id(8)), "deny", "draft_gate ref");
    // The guard refuses what the pull refuses: conflicting entries across checkouts, and a malformed entry.
    const wt = path.join(root, "wt");
    const added = gitFixture(["worktree", "add", "-q", "-b", "wt", wt], root);
    assert.equal(added.status, 0, added.stderr);
    fs.mkdirSync(path.join(wt, "tmp", "work-order-executions"), { recursive: true });
    seed(id(4), `judge:o/r#7:review:${"a".repeat(40)}:${id(4)}`);
    fs.writeFileSync(path.join(wt, "tmp", "work-order-executions", `${id(4)}.json`), JSON.stringify({ executionIdentity: id(4), workOrderRef: `judge:o/r#7:pre_approval_gate:${"a".repeat(40)}:${id(4)}`, workOrderDigest: "sha256:ab" }));
    assert.equal(decide(id(4)), "deny", "conflicting entries across checkouts");
    fs.writeFileSync(path.join(root, "tmp", "work-order-executions", `${id(5)}.json`), JSON.stringify({ executionIdentity: id(5), workOrderRef: `judge:o/r#7:review:${"a".repeat(40)}:${id(5)}` }));
    assert.equal(decide(id(5)), "deny", "malformed entry without a digest");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Target-repo classification: a linked worktree under a gitignored directory of the main checkout
// ---------------------------------------------------------------------------

function withNestedWorktree(fn) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-guard-nested-")));
  const main = path.join(base, "main");
  try {
    fs.mkdirSync(main);
    initGitFixture(main, { branch: "main", commit: null });
    fs.writeFileSync(path.join(main, ".gitignore"), "tmp/\n");
    fs.writeFileSync(path.join(main, "README.md"), "x\n");
    runGitFixture(main, ["add", "."]);
    runGitFixture(main, ["commit", "-q", "-m", "init"]);
    const wt = path.join(main, "tmp", "worktrees", "issue-1");
    runGitFixture(main, ["worktree", "add", "-q", "-b", "issue-1", wt]);
    fs.mkdirSync(path.join(wt, "tmp", "scratch"), { recursive: true });
    fn({ main, wt, base });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const decisionOf = (cwd, file, agent_type, env) => {
  const res = runHook("pre-tool-use-write-guard.mjs", { tool_name: "Edit", tool_input: { file_path: file }, cwd, ...(agent_type ? { agent_type } : {}) }, env);
  assert.equal(res.code, 0, `hook crashed (exit ${res.code}): ${res.stderr}`);
  return res.json?.hookSpecificOutput?.permissionDecision ?? "allow";
};

test("write-guard hook classifies a target by its containing repository: a tracked linked-worktree file is a repo mutation", () => {
  withNestedWorktree(({ main, wt, base }) => {
    const coordinator = { DEVLOOPS_COORDINATOR_READONLY: "1" };
    const tracked = path.join(wt, "README.md");
    assert.equal(decisionOf(main, tracked, "dev-loop", coordinator), "deny");
    assert.equal(decisionOf(main, tracked, "dev-loops:dev-loop", coordinator), "deny");
    assert.equal(decisionOf(main, tracked, "developer", coordinator), "deny", "a linked worktree still requires a worker grant");
    assert.equal(decisionOf(main, path.join(wt, "tmp", "scratch", "n.txt"), "dev-loop", coordinator), "allow", "gitignored worktree file");
    fs.mkdirSync(path.join(base, "plain"));
    assert.equal(decisionOf(main, path.join(base, "plain", "f.txt"), "dev-loop", coordinator), "allow", "outside every repository");
    assert.equal(decisionOf(main, tracked, undefined, { DEVLOOPS_MAIN_AGENT_READONLY: "1", DEVLOOPS_ALLOW_MAIN: "1" }), "deny", "main agent");
    const mainBoundary = { DEVLOOPS_MAIN_AGENT_READONLY: "1" };
    assert.equal(decisionOf(main, tracked, "developer", mainBoundary), "deny", "the main-agent boundary grants no worker authority");
    assert.equal(decisionOf(main, path.join(main, "README.md"), "developer", mainBoundary), "deny", "developer denied on a main-checkout target under DEVLOOPS_MAIN_AGENT_READONLY=1");
    const other = path.join(base, "other");
    fs.mkdirSync(other);
    const init = gitFixture(["init", "-q", "-b", "main"], other);
    assert.equal(init.status, 0, `git init: ${init.stderr}`);
    assert.equal(decisionOf(main, path.join(main, "README.md"), "developer", { ...mainBoundary, GIT_COMMON_DIR: path.join(other, ".git"), GIT_INDEX_FILE: path.join(other, ".git", "index") }), "deny", "a foreign inherited GIT_COMMON_DIR/GIT_INDEX_FILE does not steer the worktree classification");
    assert.equal(decisionOf(main, tracked, "otherplugin:docs", mainBoundary), "deny", "a foreign-namespace docs agent is not a worker");
    assert.equal(decisionOf(main, tracked, "dev-loops:quality", { ...coordinator, ...mainBoundary }), "deny", "quality also needs its own grant");
    assert.equal(decisionOf(main, tracked, "general-purpose", mainBoundary), "deny", "generic subagent");
    // Git internals: rev-parse --show-toplevel fails there, and the guard must fail closed.
    for (const hook of [path.join(main, ".git", "hooks", "pre-commit"), path.join(main, ".git", "worktrees", "issue-1", "hooks", "pre-commit")]) {
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      assert.equal(decisionOf(main, hook, "dev-loop", coordinator), "deny", hook);
      assert.equal(decisionOf(main, hook, undefined, { DEVLOOPS_MAIN_AGENT_READONLY: "1", DEVLOOPS_ALLOW_MAIN: "1" }), "deny", hook);
    }
  });
});

test("write-guard hook denies a submodule git-dir hook write (rev-parse succeeds there via core.worktree)", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-guard-submodule-")));
  const git = (cwd, ...args) => {
    const result = gitFixture(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], cwd);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  };
  try {
    const lib = path.join(base, "lib");
    const main = path.join(base, "main");
    for (const dir of [lib, main]) {
      fs.mkdirSync(dir);
      git(dir, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(dir, "README.md"), "x\n");
      git(dir, "add", ".");
      git(dir, "commit", "-q", "-m", "init");
    }
    git(main, "submodule", "add", "-q", lib, "sub");
    const hook = path.join(main, ".git", "modules", "sub", "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    assert.equal(decisionOf(main, hook, "dev-loop", { DEVLOOPS_COORDINATOR_READONLY: "1" }), "deny", "coordinator");
    assert.equal(decisionOf(main, hook, undefined, { DEVLOOPS_MAIN_AGENT_READONLY: "1", DEVLOOPS_ALLOW_MAIN: "1" }), "deny", "main agent");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("write-guard hook lets the judge write a verdict in the emitter layout under a round root below a symlinked directory", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-guard-judge-")));
  const id = "j1790000000000-abcdef12";
  try {
    fs.mkdirSync(path.join(base, "real", "round", "tmp", "work-order-executions"), { recursive: true });
    fs.mkdirSync(path.join(base, "session"));
    fs.symlinkSync(path.join(base, "real"), path.join(base, "link"));
    const verdict = path.join(base, "link", "round", "tmp", "gate-judge", "o-r", "pr-7", "draft_gate-abc", id, "judge-verdict.json");
    const cwd = path.join(base, "session");
    assert.equal(decisionOf(cwd, verdict, "judge"), "deny", "no index entry for the identity");
    fs.writeFileSync(path.join(base, "real", "round", "tmp", "work-order-executions", `${id}.json`), "{}");
    assert.equal(decisionOf(cwd, verdict, "judge"), "allow");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("write-guard hook denies an emitter-layout verdict when the repo slug directory under the root is a symlink", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "write-guard-judge-slug-link-")));
  const id = "j1790000000000-abcdef12";
  try {
    const root = path.join(base, "round");
    fs.mkdirSync(path.join(root, "tmp", "work-order-executions"), { recursive: true });
    fs.mkdirSync(path.join(root, "tmp", "gate-judge"), { recursive: true });
    fs.mkdirSync(path.join(root, "tmp", "gate-judge", "real-o-r", "pr-7", "draft_gate-abc", id), { recursive: true });
    fs.mkdirSync(path.join(base, "session"));
    fs.writeFileSync(path.join(root, "tmp", "work-order-executions", `${id}.json`), "{}");
    fs.symlinkSync(path.join(root, "tmp", "gate-judge", "real-o-r"), path.join(root, "tmp", "gate-judge", "o-r"));
    const verdict = path.join(root, "tmp", "gate-judge", "o-r", "pr-7", "draft_gate-abc", id, "judge-verdict.json");
    const res = runHook("pre-tool-use-write-guard.mjs", { tool_name: "Write", tool_input: { file_path: verdict }, cwd: path.join(base, "session"), agent_type: "judge" });
    assert.equal(res.json?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /JUDGE_WRITE_BOUNDARY/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("answers guard denies a pre-filled answers map on the Copilot disposition question and allows it without answers", () => {
  const question = `Approve Copilot body disposition for o/r PR #7 review PRR_kwDOAbc at head ${"a".repeat(40)}?`;
  const call = (extra) => runHook("pre-tool-use-ask-answers-guard.mjs", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question }], ...extra } });
  assert.equal(call({ answers: { [question]: "Yes" } }).json?.hookSpecificOutput?.permissionDecision, "deny");
  assert.notEqual(call({}).json?.hookSpecificOutput?.permissionDecision, "deny");
});
