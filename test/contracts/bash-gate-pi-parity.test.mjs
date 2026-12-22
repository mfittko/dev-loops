import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, test } from "bun:test";
import { decideBashGateDeny } from "@dev-loops/core/loop/bash-gate-decisions";
import { resolvePiBashGateFacts } from "../../extension/bash-gate-facts.ts";
import { probeRepoContext } from "../../extension/post-merge-update.ts";
import extension from "../../extension/index.ts";
import { createPiExtensionAdapter } from "../../extension/pi-extension-adapter.ts";
import { decidePiToolCall } from "../../extension/readonly-role-gate.ts";

const HOOK = fileURLToPath(new URL("../../.claude/hooks/pre-tool-use-bash-gate.mjs", import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-parity-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const cwd = path.join(root, "subdir");
const config = path.join(root, ".devloops.yaml");
const slug = "example/parity";
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (name.startsWith("GIT_") || name === "DEVLOOPS_COORDINATOR_READONLY") delete env[name];
}
const git = (args, dir = root) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8", timeout: 5000 });
for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) {
  const result = git(args);
  assert.equal(result.status, 0, result.stderr);
}
const mergeAllowedConfig = "version: 1\nautonomy:\n  humanMergeOnly: false\n";
fs.mkdirSync(cwd);
fs.writeFileSync(config, mergeAllowedConfig);

const rootProbe = "git rev-parse --show-toplevel";
const remoteProbe = "env -u GIT_CONFIG -u GIT_DIR -u GIT_COMMON_DIR -u GIT_WORK_TREE git config --local --get remote.origin.url";
const assertProbe = (bin, argv, options, command, dir) => {
  assert.equal(bin, "bash");
  assert.deepEqual(argv, ["-lc", command]);
  assert.deepEqual(options, { cwd: dir, timeout: 5000 });
};
function exec(bin, argv, options, probeEnv = env) {
  const command = argv[1];
  const isRoot = command === rootProbe;
  assertProbe(bin, argv, options, isRoot ? rootProbe : remoteProbe, isRoot ? cwd : root);
  // Run the actual probe without sourcing the test runner's login files.
  const result = spawnSync(bin, ["--noprofile", "--norc", "-c", command], { ...options, env: probeEnv, encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, killed: false };
}

const handlers = new Map();
extension({ exec, on: (event, handler) => handlers.set(event, handler), registerCommand() {} });
const pi = (command, role) => handlers.get("tool_call")({ toolName: "bash", input: { command } }, {
  cwd,
  getSystemPrompt: () => role ? `<active_agent name="${role}"/>` : "main session",
});
function claude(command, role, vars) {
  const result = spawnSync("node", [HOOK], {
    cwd, env: { ...env, ...vars }, encoding: "utf8", timeout: 5000,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd, agent_type: role ?? undefined }),
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason : null;
}

const waitRule = "COPILOT-FOLLOWUP-WAIT-TOOLS";
const bodyRule = "ADR-TRIPWIRE-STANDING-WAIVER";
const bodyWrite = `gh api repos/${slug}/pulls/5 -f body=example`;
const foreignBodyWrite = bodyWrite.replace(slug, "elsewhere/repo");
for (const [command, rule, role] of [
  ["gh api graphql -f query='mutation { resolveReviewThread }'", "COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER", "developer"],
  ["gh pr comment 5 --body '/copilot'", "COPILOT-FOLLOWUP-REQUEST-HELPER-ONLY"],
  [bodyWrite, bodyRule],
  ["gh run rerun 5", "RAW-GH-WRAPPER-ONLY", "dev-loop"],
  ["gh run rerun 5", null],
  ["grep '; git merge main ;' README.md", null, "review"],
  ["while grep -q pending result; do sleep 1; done", waitRule],
  ["until grep -q ready result; do sleep 1; done", waitRule],
  ["for i in $items; do sleep 1; done", waitRule],
  ["for i in {1..4}; do test -s result && break; sleep 1; done", null],
]) {
  test(`Pi and Claude ${rule ? "deny" : "allow"}: ${command} (${role ?? "main"})`, async () => {
    const reason = claude(command, role);
    if (rule) assert.ok(reason?.includes(rule), reason);
    else assert.equal(reason, null);
    assert.deepEqual(await pi(command, role), reason ? { block: true, reason } : { block: false });
  });
}

test("the opt-in coordinator verify deny still applies only on Claude", async () => {
  const command = "bun run test";
  const role = "dev-loop";
  const key = "DEVLOOPS_COORDINATOR_READONLY";
  assert.equal(claude(command, role), null);
  assert.match(claude(command, role, { [key]: "1" }), /COORDINATOR-VERIFY-BOUNDARY/);
  const previous = process.env[key];
  process.env[key] = "1";
  try {
    assert.deepEqual(await pi(command, role), { block: false });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

test("Pi evaluates a shared deny before the reviewer read/search shortcut", async () => {
  const command = "rg merge-pr scripts";
  assert.deepEqual(decidePiToolCall({ toolName: "bash", input: { command }, agentType: "review" }), { block: false });
  const result = await pi(command, "review");
  assert.equal(result.block, true);
  assert.match(result.reason, /MERGE_PR_OWNER/);
});

function assertPiFactsFailClosed(facts, command = bodyWrite, rule = bodyRule) {
  assert.deepEqual(facts, {
    command, role: null, repoSlug: null, managedRepoSlug: null,
    inManagedContext: true, humanMergeOnly: true, enforceCoordinator: false, readyGate: null,
  });
  assert.equal(decideBashGateDeny(facts)?.ruleId, rule);
}

async function assertPiProbeFailsClosed(probe, probeCwd = cwd) {
  const calls = [];
  const adapter = createPiExtensionAdapter({ exec: async (...args) => {
    calls.push(args);
    return args[1][1] === rootProbe ? probe() : { code: 1 };
  } });
  assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, probeCwd, bodyWrite, null));
  assert.equal(calls.length, 1);
  assertProbe(...calls[0], rootProbe, probeCwd);
}

for (const [label, probe] of [
  ["killed at the timeout", () => ({ code: 143, killed: true, stdout: `${root}\n` })],
  ["success exit marked killed", () => ({ code: 0, killed: true, stdout: `${root}\n` })],
  ["login-shell banner", () => ({ code: 0, stdout: `Welcome to bash\n${root}\n` })],
  ["single-line absolute banner prefix", () => ({ code: 0, stdout: `${root}${root}\n` })],
  ["existing directory outside the cwd ancestry", () => ({ code: 0, stdout: `${path.join(root, ".git")}\n` })],
  ["failed exit", () => ({ code: 128, stdout: "" })],
  ["missing root", () => ({ code: 0, stdout: "" })],
  ["exec rejection", () => { throw new Error("probe failed"); }],
]) {
  test(`Pi repo probe fails closed: ${label}`, async () => assertPiProbeFailsClosed(probe));
}

test("Pi rejects an apparent ancestor root that skips a nearer checkout boundary", async () => {
  const parent = fs.mkdtempSync(path.join(root, "nested-"));
  try {
    const child = path.join(parent, "managed");
    fs.mkdirSync(child);
    for (const dir of [parent, child]) {
      const init = git(["init", "-q"], dir);
      assert.equal(init.status, 0, init.stderr);
    }
    fs.writeFileSync(path.join(child, ".devloops.yaml"), mergeAllowedConfig);
    const alias = path.join(parent, "banner-managed");
    fs.symlinkSync(parent, alias);
    await assertPiProbeFailsClosed(() => ({ code: 0, stdout: `${alias}\n` }), child);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

for (const change of ["cwd retargeted", "config added", "checkout replaced", "git pointer replaced"]) {
  test(`Pi revalidates the checkout after the origin lookup: ${change}`, async () => {
    const scratch = fs.mkdtempSync(path.join(root, "origin-race-"));
    const unmanaged = path.join(scratch, "unmanaged");
    const alias = path.join(scratch, "alias");
    const gitDir = path.join(scratch, "git-dir");
    try {
      fs.mkdirSync(unmanaged);
      const init = git(["init", "-q", "--separate-git-dir", gitDir], unmanaged);
      assert.equal(init.status, 0, init.stderr);
      fs.symlinkSync(unmanaged, alias);
      const calls = [];
      let replacePointer = false;
      if (change === "git pointer replaced") {
        fs.writeFileSync(path.join(unmanaged, ".devloops.yaml"), mergeAllowedConfig);
        assert.equal(git(["remote", "add", "origin", `https://github.com/${slug}.git`], unmanaged).status, 0);
        const other = path.join(scratch, "other");
        fs.mkdirSync(other);
        assert.equal(git(["init", "-q", "--separate-git-dir", path.join(scratch, "other-git-dir")], other).status, 0);
      }
      const adapter = createPiExtensionAdapter({ exec: async (...args) => {
        calls.push(args);
        if (args[1][1] === rootProbe) {
          assertProbe(...args, rootProbe, alias);
          const result = git(["rev-parse", "--show-toplevel"], alias);
          return { code: result.status, stdout: result.stdout };
        }
        assertProbe(...args, remoteProbe, unmanaged);
        if (change === "cwd retargeted") {
          fs.unlinkSync(alias);
          fs.symlinkSync(root, alias);
        } else if (change === "config added") {
          fs.writeFileSync(path.join(unmanaged, ".devloops.yaml"), mergeAllowedConfig);
          throw new Error("origin lookup failed");
        } else if (change === "checkout replaced") {
          fs.renameSync(unmanaged, `${unmanaged}-old`);
          fs.mkdirSync(unmanaged);
          fs.copyFileSync(path.join(`${unmanaged}-old`, ".git"), path.join(unmanaged, ".git"));
        } else {
          if (replacePointer) fs.renameSync(path.join(scratch, "other", ".git"), path.join(unmanaged, ".git"));
          else return { code: 0, stdout: `https://github.com/${slug}.git\n` };
        }
        return { code: 0, stdout: "https://github.com/elsewhere/repo.git\n" };
      } });
      if (change === "git pointer replaced") {
        const facts = await resolvePiBashGateFacts(adapter.exec, alias, foreignBodyWrite, null);
        assert.equal(facts.managedRepoSlug, slug);
        assert.equal(decideBashGateDeny(facts), null);
        replacePointer = true;
        calls.length = 0;
      }
      assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, alias, bodyWrite, null));
      assert.equal(calls.length, 2);
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

test("Pi repo probe fails closed if the checkout moves after Git resolves it", async () => {
  const moved = `${root}-moved`;
  const result = exec("bash", ["-lc", rootProbe], { cwd, timeout: 5000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${root}\n`);
  fs.renameSync(root, moved);
  try {
    await assertPiProbeFailsClosed(() => result);
  } finally {
    fs.renameSync(moved, root);
  }
});

for (const [label, target] of [["looping", config], ["dangling", `${config}.missing`]]) {
  test(`Pi repo probe fails closed on a ${label} config symlink`, async () => {
    fs.unlinkSync(config);
    try {
      fs.symlinkSync(target, config);
      await assertPiProbeFailsClosed(() => exec("bash", ["-lc", rootProbe], { cwd, timeout: 5000 }));
    } finally {
      fs.rmSync(config, { force: true });
      fs.writeFileSync(config, mergeAllowedConfig);
    }
  });
}

test("Pi rejects a config symlink to a FIFO before loading merge policy", { skip: process.platform === "win32" }, async () => {
  // An earlier variant must not hide a non-regular candidate from the probe.
  const variant = path.join(root, ".devloops.json");
  const fifo = path.join(root, "config-pipe");
  const result = spawnSync("mkfifo", [fifo], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  try {
    fs.symlinkSync(fifo, variant);
    // Check the probe first so a regression never attempts to read the FIFO.
    await assertPiProbeFailsClosed(() => exec("bash", ["-lc", rootProbe], { cwd, timeout: 5000 }));
    const facts = await resolvePiBashGateFacts(createPiExtensionAdapter({ exec }).exec, cwd, "gh pr merge 5", null);
    assertPiFactsFailClosed(facts, "gh pr merge 5", "STOP-HUMAN-MERGE-001");
  } finally {
    fs.rmSync(variant, { force: true });
    fs.rmSync(fifo, { force: true });
  }
});

for (const relativePath of ["package.json", ".pi/dev-loop/defaults.yaml"]) {
  test(`Pi refuses to read a merge-policy pipe at ${relativePath}`, { skip: process.platform === "win32" }, async () => {
    const file = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fifo = path.join(root, "merge-policy-pipe");
    const result = spawnSync("mkfifo", [fifo], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    const adapter = createPiExtensionAdapter({ exec });
    const merge = "gh pr merge 5";
    try {
      fs.writeFileSync(file, relativePath === "package.json" ? "{}\n" : "version: 1\n");
      const control = await resolvePiBashGateFacts(adapter.exec, cwd, merge, null);
      assert.equal(decideBashGateDeny(control)?.ruleId, "RAW-GH-PR-MERGE-BYPASS");
      fs.unlinkSync(file);
      fs.symlinkSync(fifo, file);
      // Exercise the real pipe only through the metadata probe so a regression cannot hang the suite.
      assert.equal((await probeRepoContext(adapter.exec, cwd, true)).repoRoot, null);
      fs.unlinkSync(file);
      fs.symlinkSync(os.devNull, file);
      assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, cwd, merge, null), merge, "STOP-HUMAN-MERGE-001");
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(fifo, { force: true });
    }
  });
}

test("Pi scopes managed body writes to the checkout origin despite inherited Git config", async () => {
  const GIT_CONFIG = path.join(root, "external-git-config");
  fs.writeFileSync(GIT_CONFIG, '[remote "origin"]\n  url = https://github.com/elsewhere/repo.git\n');
  try {
    const adapter = createPiExtensionAdapter({ exec: (...args) => exec(...args, { ...env, GIT_CONFIG }) });
    const managed = await resolvePiBashGateFacts(adapter.exec, cwd, bodyWrite, null);
    assert.equal(managed.managedRepoSlug, slug);
    assert.equal(decideBashGateDeny(managed)?.ruleId, bodyRule);
    const foreign = await resolvePiBashGateFacts(adapter.exec, cwd, foreignBodyWrite, null);
    assert.equal(decideBashGateDeny(foreign), null);
  } finally {
    fs.rmSync(GIT_CONFIG);
  }
});

test("an interrupted origin lookup cannot establish a foreign target", async () => {
  const calls = [];
  const adapter = createPiExtensionAdapter({ exec: async (...args) => {
    calls.push(args);
    if (args[1][1] === rootProbe) return exec(...args);
    return { code: 0, killed: true, stdout: "https://github.com/elsewhere/repo.git\n" };
  } });
  const facts = await resolvePiBashGateFacts(adapter.exec, cwd, bodyWrite, null);
  assert.equal(calls.length, 2);
  assertProbe(...calls[1], remoteProbe, root);
  assert.equal(facts.inManagedContext, true);
  assert.equal(facts.managedRepoSlug, null);
  assert.equal(decideBashGateDeny(facts)?.ruleId, bodyRule);
});

test("Pi refuses a malformed Bash tool call", async () => {
  const result = await pi(undefined);
  assert.equal(result.block, true);
  assert.match(result.reason, /HOOK_GUARD_FAILED/);
});

test("Pi uses the resolved origin to scope raw body writes", async () => {
  assert.deepEqual(await pi(bodyWrite.replace(slug, "elsewhere/repo")), { block: false });
});

for (const [command, rule] of [
  ["gh pr merge 42", "STOP-HUMAN-MERGE-001"],
  ["gh pr ready 42", "GATE-COMMENT-DRAFT-REQUIREMENTS"],
]) {
  test(`Pi tool_call denies ${command} outside a checkout`, async () => {
    const events = new Map();
    extension({
      on: (event, handler) => events.set(event, handler), registerCommand() {},
      exec: async (...args) => {
        assertProbe(...args, rootProbe, cwd);
        return { code: 128, stdout: "" };
      },
    });
    const result = await events.get("tool_call")({ toolName: "bash", input: { command } }, { cwd });
    assert.equal(result.block, true);
    assert.match(result.reason, new RegExp(rule));
  });
}

test("Pi leaves ready unprobed and raw merge denied, including the human-only invariant", async () => {
  const merge = "gh pr merge 5";
  assert.match((await pi("gh pr ready 5")).reason, /GATE-COMMENT-DRAFT-REQUIREMENTS/);
  assert.match((await pi(merge)).reason, /RAW-GH-PR-MERGE-BYPASS/);
  try {
    fs.writeFileSync(config, "version: 1\nautonomy:\n  humanMergeOnly: true\n");
    assert.match((await pi(merge)).reason, /STOP-HUMAN-MERGE-001/);
    fs.writeFileSync(config, "autonomy: [\n");
    assert.match((await pi(merge)).reason, /STOP-HUMAN-MERGE-001/);
    fs.unlinkSync(config);
    assert.deepEqual(await pi(bodyWrite), { block: false });
  } finally {
    fs.writeFileSync(config, mergeAllowedConfig);
  }
});
