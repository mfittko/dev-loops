import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, spyOn, test } from "bun:test";
import { decideBashGateDeny } from "@dev-loops/core/loop/bash-gate-decisions";
import { resolvePiBashGateFacts } from "../../extension/bash-gate-facts.ts";
import extension from "../../extension/index.ts";
import { createPiExtensionAdapter } from "../../extension/pi-extension-adapter.ts";
import { createPostMergeUpdateHook, PRE_PR_READY_GATE_SCRIPT } from "../../extension/post-merge-update.ts";
import { decidePiToolCall } from "../../extension/readonly-role-gate.ts";

const HOOK = fileURLToPath(new URL("../../.claude/hooks/pre-tool-use-bash-gate.mjs", import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-parity-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const cwd = path.join(root, "subdir");
const config = path.join(root, ".devloops.yaml");
const slug = "acme/app";
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (name.startsWith("GIT_") || name === "DEVLOOPS_COORDINATOR_READONLY") delete env[name];
}
env.GIT_CONFIG_GLOBAL = env.GIT_CONFIG_SYSTEM = os.devNull;
const git = (args, dir = root) => spawnSync("git", args, { cwd: dir, env, encoding: "utf8", timeout: 5000 });
for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) {
  const result = git(args);
  assert.equal(result.status, 0, result.stderr);
}
const mergeAllowedConfig = "version: 1\nautonomy:\n  humanMergeOnly: false\n";
fs.mkdirSync(cwd);
fs.writeFileSync(config, mergeAllowedConfig);

const rootProbe = "git rev-parse --show-toplevel";
const gitProbeEnv = "env -u GIT_CONFIG -u GIT_DIR -u GIT_COMMON_DIR -u GIT_WORK_TREE -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS";
const localGit = `${gitProbeEnv} GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null git --git-dir=.git --work-tree=.`;
const remoteProbe = `set -o pipefail; (${gitProbeEnv} git rev-parse --path-format=absolute --git-common-dir --absolute-git-dir --show-toplevel`
  + ` && ${localGit} config --type=path --show-scope --show-origin --null --get-regexp '^(remote\\.origin\\.url|include\\.path|includeif\\..*\\.path)$') 2>/dev/null | head -c 16385`;
const originOutput = (slug, topLevel = root) => `${root}/.git\n${root}/.git\n${topLevel}\nlocal\0file:.git/config\0remote.origin.url\nhttps://github.com/${slug}.git\0`;
const assertProbe = (bin, argv, options, command, dir) => {
  assert.equal(bin, "bash");
  assert.deepEqual(argv, ["-lc", command]);
  assert.deepEqual(options, { cwd: dir, timeout: 5000 });
};
// Run the actual probe without sourcing the test runner's login files.
function runProbe(bin, command, options, probeEnv) {
  const result = spawnSync(bin, ["--noprofile", "--norc", "-c", command], { ...options, env: probeEnv, encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, killed: false };
}
function exec(bin, argv, options, probeEnv = env) {
  const command = argv[1];
  const isRoot = command === rootProbe;
  assertProbe(bin, argv, options, isRoot ? rootProbe : remoteProbe, isRoot ? cwd : root);
  return runProbe(bin, command, options, probeEnv);
}

const handlers = new Map();
extension({ exec, on: (event, handler) => handlers.set(event, handler), registerCommand() {} });
const pi = (command, role) => handlers.get("tool_call")({ toolName: "bash", input: { command } }, {
  cwd,
  getSystemPrompt: () => role ? `<active_agent name="${role}"/>` : "main session",
});
function claude(command, role, vars, dir = cwd) {
  const result = spawnSync("node", [HOOK], {
    cwd: dir, env: { ...env, ...vars }, encoding: "utf8", timeout: 5000,
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir, agent_type: role ?? undefined }),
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

for (const [label, rootOutput, usable] of [
  ["a plain absolute path", `${root}\n`, true],
  ["blank lines", `\n${root}\n`, true],
  ["whitespace-only padding", ` \t\r\n${root}\r\n\t \r\n`, true],
  ["a shell banner", `Welcome to bash\n${root}\n`, false],
  ["a second path", `${cwd}\n${root}\n`, false],
]) {
  test(`operator ready ${usable ? "checks evidence with" : "does not trust"} root output containing ${label}`, async () => {
    const calls = [];
    const adapter = createPiExtensionAdapter({ exec: async (bin, argv, options) => {
      if (argv[1] !== rootProbe) return exec(bin, argv, options);
      assertProbe(bin, argv, options, rootProbe, cwd);
      return { code: 0, stdout: rootOutput };
    } });
    const hook = createPostMergeUpdateHook({ exec: adapter.exec, runCommand: async args => {
      calls.push(args);
      return { code: 1, stderr: JSON.stringify({ error: "no clean draft_gate evidence" }) };
    } });
    const result = await hook.onUserBash({ command: "gh pr ready 42", cwd });
    if (usable) {
      assert.equal(result?.result.output, "gh pr ready blocked: no clean draft_gate evidence");
      assert.equal(result.result.exitCode, 1);
      assert.deepEqual(calls, [{ command: `${PRE_PR_READY_GATE_SCRIPT} --repo ${slug} --pr 42`, cwd: root, timeout: 30000 }]);
    } else {
      assert.equal(result, undefined);
      assert.deepEqual(calls, []);
    }
    if (rootOutput !== `${root}\n`) {
      await assertPiProbeFailsClosed(() => ({ code: 0, stdout: rootOutput }));
    }
  });
}

for (const [kind, command] of [
  ["nested boundary", "gh pr ready 42"],
  ["missing boundary", `gh pr ready 42 -R ${slug}`],
  ["unreadable boundary", `gh pr ready 42 -R ${slug}`],
  ["outside Git", "gh pr ready 42 -R example/project"],
]) {
  test(`operator ready checkout revalidation: ${kind}`, async () => {
    const scratch = fs.mkdtempSync(path.join(root, "ready-boundary-"));
    const dir = kind === "nested boundary" ? path.join(scratch, "nested") : scratch;
    const outside = kind === "outside Git";
    try {
      if (!outside) fs.writeFileSync(path.join(scratch, ".devloops.yaml"), mergeAllowedConfig);
      if (kind === "nested boundary") fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      if (kind === "unreadable boundary") fs.symlinkSync(path.join(scratch, "absent"), path.join(dir, ".git"));
      const calls = [];
      const hook = createPostMergeUpdateHook({
        exec: createPiExtensionAdapter({ exec: async (bin, argv, options) => {
          calls.push([bin, argv, options]);
          return outside ? { code: 128, stdout: "" } : { code: 0, stdout: `${scratch}\n` };
        } }).exec,
        runCommand: async args => { calls.push(args); return { code: 0 }; },
      });
      const result = await hook.onUserBash({ command, cwd: dir });
      assert.equal(calls.length, 1);
      assertProbe(...calls[0], rootProbe, dir);
      if (outside) assert.equal(result, undefined);
      else {
        assert.equal(result?.result.exitCode, 1);
        assert.match(result.result.output, /could not revalidate the managed checkout/);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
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
        if (change === "git pointer replaced") {
          const result = runProbe(args[0], remoteProbe, args[2], env);
          if (replacePointer && calls.length === 2) fs.renameSync(path.join(scratch, "other", ".git"), path.join(unmanaged, ".git"));
          return result;
        }
        assert.equal(calls.length, 2);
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
        }
        return { code: 1, stdout: "" };
      } });
      if (change === "git pointer replaced") {
        const facts = await resolvePiBashGateFacts(adapter.exec, alias, foreignBodyWrite, null);
        assert.equal(facts.managedRepoSlug, slug);
        assert.equal(decideBashGateDeny(facts), null);
        replacePointer = true;
        calls.length = 0;
      }
      assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, alias, bodyWrite, null));
      assert.equal(calls.length, change === "git pointer replaced" ? 3 : 2);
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
    const variant = path.join(root, ".devloops.json");
    try {
      fs.symlinkSync(label === "looping" ? variant : target, variant);
      await assertPiProbeFailsClosed(() => exec("bash", ["-lc", rootProbe], { cwd, timeout: 5000 }));
    } finally {
      fs.rmSync(variant, { force: true });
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
      assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, cwd, merge, null), merge, "STOP-HUMAN-MERGE-001");
      fs.unlinkSync(file);
      fs.symlinkSync(os.devNull, file);
      assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter.exec, cwd, merge, null), merge, "STOP-HUMAN-MERGE-001");
    } finally {
      fs.rmSync(file, { force: true });
      fs.rmSync(fifo, { force: true });
    }
  });
}

function checkoutExec(dir, duringOrigin, probeEnv = env) {
  let originReads = 0;
  return createPiExtensionAdapter({ exec: async (bin, argv, options) => {
    const command = argv[1];
    assertProbe(bin, argv, options, command === rootProbe ? rootProbe : remoteProbe, dir);
    const result = runProbe(bin, command, options, probeEnv);
    if (command === remoteProbe) duringOrigin?.(++originReads, result);
    return result;
  } }).exec;
}

async function withLinkedWorktree(check) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-worktree-")));
  const main = path.join(scratch, "main");
  const worktree = path.join(scratch, "worktree");
  const run = (dir, ...args) => {
    const result = git(args, dir);
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    fs.mkdirSync(main);
    run(main, "init", "-q", "-b", "fixture-base");
    run(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false", "commit", "-qm", "fixture", "--allow-empty");
    run(main, "remote", "add", "origin", "https://github.com/elsewhere/repo.git");
    run(main, "config", "extensions.worktreeConfig", "true");
    run(main, "worktree", "add", "-q", "--detach", worktree);
    fs.writeFileSync(path.join(worktree, ".devloops.yaml"), mergeAllowedConfig);
    await check(worktree, (...args) => run(worktree, ...args));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

test("operator ready blocks if the verified managed worktree pointer is touched during lookup", async () => {
  await withLinkedWorktree(async worktree => {
    const pointer = path.join(worktree, ".git");
    const before = fs.statSync(pointer);
    let checked = false;
    const exec = checkoutExec(worktree, (read, result) => {
      if (read !== 2) return;
      assert.equal(result.code, 0, result.stderr);
      fs.utimesSync(pointer, before.atime, new Date(before.mtimeMs - 10000));
      checked = true;
    });
    const calls = [];
    const hook = createPostMergeUpdateHook({ exec, runCommand: async args => {
      calls.push(args);
      return { code: 1, stderr: "no clean draft_gate evidence" };
    } });
    const result = await hook.onUserBash({ command: "gh pr ready 42", cwd: worktree });
    assert.equal(checked, true);
    assert.equal(result?.result.exitCode, 1);
    assert.match(result.result.output, /gh pr ready blocked:.*checkout/);
    assert.deepEqual(calls, [], "neither the evidence check nor ready should run in an unverified checkout");
  });
});

test("Pi does not use matching origin captures from a different checkout to scope ready", async () => {
  const other = fs.mkdtempSync(path.join(root, "other-origin-"));
  try {
    for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/other/project.git"]]) {
      const result = git(args, other);
      assert.equal(result.status, 0, result.stderr);
    }
    const captures = Array.from({ length: 2 }, () => runProbe("bash", remoteProbe, { cwd: other, timeout: 5000 }, env));
    assert.equal(captures[0].code, 0, captures[0].stderr);
    assert.deepEqual(captures[0], captures[1]);
    const adapter = createPiExtensionAdapter({ exec: async (bin, argv, options) => {
      if (argv[1] === rootProbe) return exec(bin, argv, options);
      assertProbe(bin, argv, options, remoteProbe, root);
      assert.ok(captures.length, "unexpected extra origin lookup");
      return captures.shift();
    } });
    const foreign = await resolvePiBashGateFacts(createPiExtensionAdapter({ exec }).exec, cwd, "gh pr ready 42 -R other/project", null);
    assert.equal(foreign.managedRepoSlug, slug);
    assert.equal(decideBashGateDeny(foreign), null);

    const managed = await resolvePiBashGateFacts(adapter.exec, cwd, `gh pr ready 42 -R ${slug}`, null);
    assert.equal(decideBashGateDeny(managed)?.ruleId, "GATE-COMMENT-DRAFT-REQUIREMENTS");
    assert.equal(managed.inManagedContext, true);
    assert.equal(managed.managedRepoSlug, null);
    assert.equal(managed.readyGate, null);
    assert.ok(captures.length < 2, "the resolver must inspect the other checkout's capture");
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("Pi rechecks the canonical origin top level even when both captures have identical bytes", async () => {
  const scratch = fs.mkdtempSync(path.join(root, "origin-top-level-"));
  const alias = path.join(scratch, "alias");
  const command = "gh pr ready 42 -R other/project";
  try {
    fs.symlinkSync(root, alias);
    for (const retarget of [false, true]) {
      let reads = 0;
      const adapter = createPiExtensionAdapter({ exec: async (bin, argv, options) => {
        if (argv[1] === rootProbe) return exec(bin, argv, options);
        assertProbe(bin, argv, options, remoteProbe, root);
        if (++reads === 2 && retarget) {
          fs.unlinkSync(alias);
          fs.symlinkSync(cwd, alias);
        }
        return { code: 0, stdout: originOutput(slug, alias) };
      } });
      const facts = await resolvePiBashGateFacts(adapter.exec, cwd, command, null);
      assert.equal(reads, 2);
      assert.equal(facts.inManagedContext, true);
      assert.equal(facts.managedRepoSlug, retarget ? null : slug);
      assert.equal(decideBashGateDeny(facts)?.ruleId, retarget ? "GATE-COMMENT-DRAFT-REQUIREMENTS" : undefined);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("Pi and Claude both use the linked worktree's origin ahead of its common origin", async () => {
  await withLinkedWorktree(async (worktree, run) => {
    run("config", "--worktree", "remote.origin.url", `https://github.com/${slug}.git`);
    const piExec = checkoutExec(worktree);
    const facts = await resolvePiBashGateFacts(piExec, worktree, bodyWrite, null);
    const reason = claude(bodyWrite, null, {}, worktree);
    assert.match(reason, new RegExp(bodyRule));
    assert.equal(facts.managedRepoSlug, slug);
    assert.equal(decideBashGateDeny(facts)?.reason, reason);
    // Claude still has a broader token fallback, distinct from its shared managed-target decision.
    assert.match(claude(foreignBodyWrite, null, {}, worktree), /this command holds raw PR body-write tokens/);
    assert.equal(decideBashGateDeny(await resolvePiBashGateFacts(piExec, worktree, foreignBodyWrite, null)), null);
    run("config", "--worktree", "--add", "remote.origin.url", "https://github.com/elsewhere/repo.git");
    const ambiguous = await resolvePiBashGateFacts(piExec, worktree, bodyWrite, null);
    assert.equal(ambiguous.managedRepoSlug, null);
    assert.equal(decideBashGateDeny(ambiguous)?.ruleId, bodyRule);
  });
});

async function withInactiveOriginInclude(kind, check) {
  await withLinkedWorktree(async (worktree, run) => {
    run("switch", "-qc", "main");
    run("config", "--worktree", "remote.origin.url", "https://github.com/acme/app.git");
    const target = path.join(worktree, "missing-config");
    const include = path.join(worktree, "included-config");
    if (kind === "FIFO") {
      // A shared device's timestamps can change independently of this checkout.
      const result = spawnSync("mkfifo", [include], { encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 0, result.stderr);
    } else {
      fs.symlinkSync(target, include);
    }
    run("config", "--worktree", "includeIf.onbranch:release.path", include);
    await check(worktree, target);
  });
}

for (const [kind, command, rule] of [
  ["FIFO", "gh pr merge 5 -R other/project", undefined],
  ["FIFO", "gh pr merge 5 -R acme/app", "RAW-GH-PR-MERGE-BYPASS"],
  ["dangling link", "gh pr ready 42 -R other/project", undefined],
  ["dangling link", "gh pr ready 42 -R acme/app", "GATE-COMMENT-DRAFT-REQUIREMENTS"],
]) {
  test(`Pi retains the origin with an inactive ${kind} include: ${command}`, { skip: kind === "FIFO" && process.platform === "win32" }, async () => {
    await withInactiveOriginInclude(kind, async (worktree) => {
      const facts = await resolvePiBashGateFacts(checkoutExec(worktree), worktree, command, null);
      assert.equal(facts.inManagedContext, true);
      assert.equal(facts.managedRepoSlug, "acme/app");
      assert.equal(facts.humanMergeOnly, false);
      assert.equal(facts.readyGate, null);
      assert.equal(decideBashGateDeny(facts)?.ruleId, rule);
    });
  });
}

test("Pi preserves human-only merge policy with an inactive FIFO include", { skip: process.platform === "win32" }, async () => {
  await withInactiveOriginInclude("FIFO", async (worktree) => {
    fs.writeFileSync(path.join(worktree, ".devloops.yaml"), "version: 1\nautonomy:\n  humanMergeOnly: true\n");
    const facts = await resolvePiBashGateFacts(checkoutExec(worktree), worktree, "gh pr merge 5 -R other/project", null);
    assert.equal(facts.managedRepoSlug, "acme/app");
    assert.equal(decideBashGateDeny(facts)?.ruleId, "STOP-HUMAN-MERGE-001");
  });
});

test("Pi discards the origin when an inactive include link gains a target after the second Git capture", async () => {
  await withInactiveOriginInclude("dangling link", async (worktree, target) => {
    let targetCreated = false;
    const piExec = checkoutExec(worktree, (read, result) => {
      if (read !== 2) return;
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /github\.com\/acme\/app/);
      fs.writeFileSync(target, '[remote "origin"]\n  url = https://github.com/other/project.git\n');
      targetCreated = true;
    });
    const facts = await resolvePiBashGateFacts(piExec, worktree, "gh pr ready 42 -R other/project", null);
    assert.equal(targetCreated, true);
    assert.equal(facts.inManagedContext, true);
    assert.equal(facts.managedRepoSlug, null);
    assert.equal(decideBashGateDeny(facts)?.ruleId, "GATE-COMMENT-DRAFT-REQUIREMENTS");
  });
});

for (const source of ["absent worktree config", "worktree config without an origin", "empty worktree include", "absent relative include", "branch selector"]) {
  test(`Pi treats the origin as unknown when confirmation invalidates ${source}`, async () => {
    await withLinkedWorktree(async (worktree, run) => {
      const newOrigin = `[remote "origin"]\n  url = https://github.com/${slug}.git\n`;
      const include = path.join(worktree, "included-config");
      let change = () => run("config", "--worktree", "remote.origin.url", `https://github.com/${slug}.git`);
      if (source === "worktree config without an origin") run("config", "--worktree", "user.name", "Fixture");
      if (source === "empty worktree include") {
        fs.writeFileSync(include, "");
        run("config", "--worktree", "includeIf.gitdir:**.path", include);
        change = () => fs.writeFileSync(include, newOrigin);
      }
      if (source === "absent relative include") {
        const gitDir = git(["rev-parse", "--absolute-git-dir"], worktree);
        assert.equal(gitDir.status, 0, gitDir.stderr);
        run("config", "--worktree", "include.path", "./included-config");
        change = () => fs.writeFileSync(path.join(gitDir.stdout.trimEnd(), "included-config"), newOrigin);
      }
      if (source === "branch selector") {
        fs.writeFileSync(include, newOrigin);
        run("config", "--worktree", "includeIf.onbranch:selection.path", include);
        change = () => run("switch", "-qc", "selection");
      }
      let confirmed = false;
      const piExec = checkoutExec(worktree, (read, result) => {
        if (read !== 2) return;
        assert.match(result.stdout, /elsewhere\/repo/);
        change();
        confirmed = true;
      });
      const facts = await resolvePiBashGateFacts(piExec, worktree, bodyWrite, null);
      assert.equal(confirmed, true);
      assert.equal(facts.inManagedContext, true);
      assert.equal(facts.managedRepoSlug, null);
      assert.equal(decideBashGateDeny(facts)?.ruleId, bodyRule);
      const stable = await resolvePiBashGateFacts(checkoutExec(worktree), worktree, foreignBodyWrite, null);
      assert.equal(stable.managedRepoSlug, slug);
      assert.equal(decideBashGateDeny(stable), null);
    });
  });
}

for (const [change, changedAfter] of [["changed", 1], ["changed", 2], ["removed", 2], ["made non-regular", 2]]) {
  test(`Pi discards an origin whose source was ${change} after read ${changedAfter}`, async () => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-origin-")));
    const checkout = path.join(scratch, "checkout");
    try {
      fs.mkdirSync(checkout);
      const gitDir = path.join(scratch, "git-dir");
      for (const args of [["init", "-q", "--separate-git-dir", gitDir], ["remote", "add", "origin", "https://github.com/elsewhere/repo.git"]]) {
        const result = git(args, checkout);
        assert.equal(result.status, 0, result.stderr);
      }
      fs.writeFileSync(path.join(checkout, ".devloops.yaml"), mergeAllowedConfig);
      const newUrl = `https://github.com/${slug}.git`;
      assert.equal(decideBashGateDeny(await resolvePiBashGateFacts(checkoutExec(checkout), checkout, bodyWrite, null)), null);
      let changed = false;
      const configFile = path.join(gitDir, "config");
      const piExec = checkoutExec(checkout, (read, result) => {
        if (read !== changedAfter) return;
        assert.match(result.stdout, /elsewhere\/repo/);
        assert.equal(result.stdout.includes(newUrl), false);
        if (change === "changed") {
          const update = git(["remote", "set-url", "origin", newUrl], checkout);
          assert.equal(update.status, 0, update.stderr);
        } else {
          fs.renameSync(configFile, `${configFile}.moved`);
          if (change === "made non-regular") fs.mkdirSync(configFile);
        }
        changed = true;
      });
      const facts = await resolvePiBashGateFacts(piExec, checkout, bodyWrite, null);
      assert.equal(changed, true);
      assert.equal(facts.inManagedContext, true);
      assert.equal(facts.managedRepoSlug, null);
      assert.equal(decideBashGateDeny(facts)?.ruleId, bodyRule);
      if (change === "changed") {
        assert.equal(decideBashGateDeny(await resolvePiBashGateFacts(piExec, checkout, foreignBodyWrite, null)), null);
      }
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

test("Pi bounds repeated Git origin output before it reaches the adapter", async () => {
  const checkout = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-origin-limit-")));
  try {
    for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) {
      const result = git(args, checkout);
      assert.equal(result.status, 0, result.stderr);
    }
    fs.writeFileSync(path.join(checkout, ".devloops.yaml"), mergeAllowedConfig);
    const configFile = path.join(checkout, ".git", "config");
    const repeatOrigin = () => fs.appendFileSync(configFile, '\n[remote "origin"]\n' + '\turl = https://github.com/elsewhere/repo.git\n'.repeat(512));
    const stable = await resolvePiBashGateFacts(checkoutExec(checkout), checkout, foreignBodyWrite, null);
    assert.equal(stable.managedRepoSlug, slug);
    assert.equal(decideBashGateDeny(stable), null);

    for (const overflowOn of [2, 1]) {
      const sizes = [];
      const piExec = checkoutExec(checkout, (read, result) => {
        sizes.push(Buffer.byteLength(result.stdout));
        if (overflowOn === 2 && read === 1) repeatOrigin();
      });
      const facts = await resolvePiBashGateFacts(piExec, checkout, bodyWrite, null);
      assert.equal(sizes.length, overflowOn);
      assert.equal(sizes.at(-1), 16 * 1024 + 1, "adapter must only receive the bounded prefix and overflow byte");
      assert.equal(facts.inManagedContext, true);
      assert.equal(facts.managedRepoSlug, null);
      assert.equal(decideBashGateDeny(facts)?.ruleId, bodyRule);
    }
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

for (const manifest of ["regular", "oversized sparse file"]) {
  test(`Pi merge policy handles package.json (${manifest})`, async () => {
    const file = path.join(root, "package.json");
    try {
      fs.writeFileSync(file, "{}\n");
      if (manifest === "oversized sparse file") fs.truncateSync(file, 1024 * 1024 + 1);
      const merge = "gh pr merge 5";
      const facts = await resolvePiBashGateFacts(createPiExtensionAdapter({ exec }).exec, cwd, merge, null);
      if (manifest === "regular") assert.equal(decideBashGateDeny(facts)?.ruleId, "RAW-GH-PR-MERGE-BYPASS");
      else assertPiFactsFailClosed(facts, merge, "STOP-HUMAN-MERGE-001");
    } finally {
      fs.rmSync(file, { force: true });
    }
  });
}

for (const manifestState of ["oversized", "unreadable"]) {
  test(`Pi leaves an ${manifestState} external manifest unread without losing merge policy`, async () => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bash-gate-policy-")));
    const checkout = path.join(scratch, "checkout");
    const manifest = path.join(checkout, "package.json");
    const artifact = path.join(scratch, "artifact");
    const policy = path.join(checkout, ".devloops.yaml");
    const foreign = "gh pr merge 5 -R other/project";
    const factsFor = command => resolvePiBashGateFacts(checkoutExec(checkout), checkout, command, null);
    try {
      fs.mkdirSync(checkout);
      for (const args of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"]]) {
        const result = git(args, checkout);
        assert.equal(result.status, 0, result.stderr);
      }
      fs.writeFileSync(policy, mergeAllowedConfig);
      fs.writeFileSync(artifact, '{"name":"dev-loops","version":"9.9.9"}\n');
      if (manifestState === "oversized") fs.truncateSync(artifact, 1024 * 1024 + 1);
      fs.symlinkSync(artifact, manifest);
      const open = spyOn(fs, "openSync");
      const read = spyOn(fs, "readFileSync");
      const accessSync = fs.accessSync;
      const access = spyOn(fs, "accessSync").mockImplementation((file, mode) => {
        if (manifestState === "unreadable" && (file === artifact || file === manifest)) {
          throw Object.assign(new Error("unreadable fixture"), { code: "EACCES" });
        }
        return accessSync(file, mode);
      });
      try {
        for (const [command, rule] of [
          [foreign, undefined],
          ["gh pr merge 5 -R acme/app", "RAW-GH-PR-MERGE-BYPASS"],
          ["gh pr merge 5", "RAW-GH-PR-MERGE-BYPASS"],
        ]) {
          const facts = await factsFor(command);
          assert.equal(facts.managedRepoSlug, "acme/app");
          assert.equal(facts.humanMergeOnly, false);
          assert.equal(decideBashGateDeny(facts)?.ruleId, rule, command);
        }
        fs.writeFileSync(policy, "version: 1\nautonomy:\n  humanMergeOnly: true\n");
        const humanOnly = await factsFor(foreign);
        assert.equal(humanOnly.managedRepoSlug, "acme/app");
        assert.equal(decideBashGateDeny(humanOnly)?.ruleId, "STOP-HUMAN-MERGE-001");
        for (const spy of [open, read, access]) {
          assert.equal(spy.mock.calls.some(([file]) => file === artifact || file === manifest), false);
        }
      } finally {
        open.mockRestore();
        read.mockRestore();
        access.mockRestore();
      }
      fs.writeFileSync(policy, mergeAllowedConfig);
      fs.symlinkSync(artifact, path.join(checkout, ".devloops.json"));
      assertPiFactsFailClosed(await factsFor(foreign), foreign, "STOP-HUMAN-MERGE-001");
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

test("Git's configured ownership trust preserves local ready and self-update decisions", async () => {
  const scratch = fs.mkdtempSync(path.join(root, "ownership-policy-"));
  const global = path.join(scratch, "gitconfig");
  const system = path.join(scratch, "gitconfig-system");
  const checkout = path.join(scratch, "checkout");
  const probeEnv = { ...env, GIT_CONFIG_GLOBAL: global, GIT_CONFIG_SYSTEM: system, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  try {
    fs.mkdirSync(checkout);
    for (const args of [["init", "-q"], ["remote", "add", "origin", `https://github.com/${slug}.git`]]) {
      const setup = git(args, checkout);
      assert.equal(setup.status, 0, setup.stderr);
    }
    fs.writeFileSync(path.join(checkout, ".devloops.yaml"), mergeAllowedConfig);
    fs.writeFileSync(global, '[remote "origin"]\n  url = https://github.com/other/project.git\n');
    const foreign = "gh pr ready 42 -R other/project";
    const local = `gh pr ready 42 -R ${slug}`;
    const adapter = checkoutExec(checkout, undefined, probeEnv);
    assert.equal(runProbe("bash", rootProbe, { cwd: checkout, timeout: 5000 }, probeEnv).code, 128);
    assertPiFactsFailClosed(await resolvePiBashGateFacts(adapter, checkout, foreign, null), foreign, "GATE-COMMENT-DRAFT-REQUIREMENTS");

    const checks = [];
    const hook = createPostMergeUpdateHook({ exec: adapter, runCommand: async args => {
      checks.push(args);
      return { code: 1, stderr: "no clean draft_gate evidence" };
    } });
    for (const trustFile of [global, system]) {
      const original = fs.existsSync(trustFile) ? fs.readFileSync(trustFile, "utf8") : "";
      fs.writeFileSync(trustFile, `${original}\n[safe]\n  directory = ${checkout}\n`);
      assert.equal(await hook.onUserBash({ command: foreign, cwd: checkout }), undefined);
      const result = await hook.onUserBash({ command: local, cwd: checkout });
      assert.equal(result?.result.exitCode, 1);
      assert.match(result.result.output, /no clean draft_gate evidence/);
      assert.deepEqual(checks.splice(0), [{ command: `${PRE_PR_READY_GATE_SCRIPT} --repo ${slug} --pr 42`, cwd: checkout, timeout: 30000 }]);
      fs.writeFileSync(trustFile, original);
    }
    fs.appendFileSync(system, `\n[safe]\n  directory = ${checkout}\n`);
    const update = git(["remote", "set-url", "origin", "https://github.com/mfittko/dev-loops.git"], checkout);
    assert.equal(update.status, 0, update.stderr);
    await hook.onToolResult({ toolName: "bash", input: { command: "git merge main" } }, { cwd: checkout });
    assert.equal(hook.getState().pendingPostMergeUpdate, true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("Pi confirms merge identity after reading checkout policy", async () => {
  const localMerge = `gh pr merge 5 -R ${slug}`;
  const foreignMerge = "gh pr merge 5 -R other/project";
  let policyRead = false;
  let stable = false;
  const openSync = fs.openSync;
  const open = spyOn(fs, "openSync").mockImplementation((file, ...args) => {
    if (file === config) policyRead = true;
    return openSync(file, ...args);
  });
  try {
    const adapter = createPiExtensionAdapter({ exec: async (bin, argv, options) => {
      if (argv[1] === rootProbe) return exec(bin, argv, options);
      assertProbe(bin, argv, options, remoteProbe, root);
      return { code: 0, stdout: originOutput(stable || policyRead ? slug : "elsewhere/repo") };
    } });
    const facts = await resolvePiBashGateFacts(adapter.exec, cwd, localMerge, null);
    assert.equal(policyRead, true);
    assert.equal(facts.managedRepoSlug, null);
    assert.equal(facts.readyGate, null);
    assert.equal(decideBashGateDeny(facts)?.ruleId, "RAW-GH-PR-MERGE-BYPASS");

    stable = true;
    assert.equal(decideBashGateDeny(await resolvePiBashGateFacts(adapter.exec, cwd, foreignMerge, null)), null);
    fs.writeFileSync(config, "version: 1\nautonomy:\n  humanMergeOnly: true\n");
    assert.equal(decideBashGateDeny(await resolvePiBashGateFacts(adapter.exec, cwd, foreignMerge, null))?.ruleId, "STOP-HUMAN-MERGE-001");
  } finally {
    open.mockRestore();
    fs.writeFileSync(config, mergeAllowedConfig);
  }
});

test("Pi scopes managed body writes to the checkout origin despite inherited Git config", async () => {
  const GIT_CONFIG = path.join(root, "external-git-config");
  fs.writeFileSync(GIT_CONFIG, '[remote "origin"]\n  url = https://github.com/elsewhere/repo.git\n');
  try {
    const adapter = createPiExtensionAdapter({ exec: (...args) => exec(...args, {
      ...env, GIT_CONFIG, GIT_CONFIG_GLOBAL: GIT_CONFIG,
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.url", GIT_CONFIG_VALUE_0: "https://github.com/elsewhere/repo.git",
    }) });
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
    return { code: 0, killed: true, stdout: originOutput("elsewhere/repo") };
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
