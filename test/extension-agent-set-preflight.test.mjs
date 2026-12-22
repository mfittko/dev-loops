import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NATIVE_PI_CHILD_MARKER } from "@dev-loops/core/loop/run-context";
import { initGitFixture, runGitFixture } from "./_helpers.mjs";
import extension from "../extension/index.ts";
import { findProjectRoot, renderProjectAgents } from "../extension/sync-packaged-agents.ts";

const repoRoot = path.resolve(new URL("../", import.meta.url).pathname);
const RAW = "---\nname: quality\ntools: read, search, execute\n---\nbody\n";
const RENDERED = "---\nname: quality\ntools: read, grep, find, ls, bash\n---\nbody\n";

function tmpProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-set-"));
}

function writeAt(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function dl(dir) {
  fs.mkdirSync(path.join(dir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dev-loops" }));
}

const offeredTools = ["read", "grep", "find", "ls", "bash", "edit", "write"].map((name) => ({ name }));

async function launch(cwd, input = { agent: "quality" }, toolName = "subagent", tools = offeredTools, {
  getAvailable = () => [], startChild = () => {},
} = {}) {
  const events = new Map();
  extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }), getAllTools: () => tools });
  const result = await events.get("tool_call")({ toolName, input }, {
    cwd, modelRegistry: { getAvailable }, scopedModels: [{ model: { provider: "test", id: "scoped-only" } }],
  });
  // Pi invokes the tool executor only when no tool_call handler blocks it.
  if (!result?.block) startChild();
  return result;
}

async function withHome(fn) {
  const prev = process.env.HOME;
  const home = tmpProject();
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

async function withProject(fn) {
  const root = tmpProject();
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const configSuffix = path.join("extensions", "subagent", "config.json");
const rejectedDepthConfig = '{"maxSubagentDepth":3,"worktree":"invalid"}';

function installSubagentLoader(installDir, { unavailable, fixedDepth, packageName = "pi-subagents" } = {}) {
  const pkg = path.join(installDir, "npm", "node_modules", packageName);
  const entry = path.join(pkg, "bundle", "index.js");
  writeAt(path.join(pkg, "package.json"), JSON.stringify({ name: packageName, type: "module" }));
  writeAt(entry, "export default function () {}\n");
  if (!unavailable) {
    // Model pi-subagents' getAgentDir (src/shared/utils.js), and its loader's result, not its schema.
    writeAt(path.join(pkg, "src", "extension", "config.js"), `
      import { readFileSync } from "node:fs";
      import { homedir } from "node:os";
      import { join } from "node:path";
      export function loadConfig() {
        const fixedDepth = ${JSON.stringify(fixedDepth)};
        if (fixedDepth !== undefined) return { maxSubagentDepth: fixedDepth };
        const configured = process.env.PI_CODING_AGENT_DIR;
        const home = process.env.HOME || process.env.USERPROFILE || homedir();
        const agentDir = configured === "~" ? home
          : configured?.startsWith("~/") || configured?.startsWith("~\\\\") ? join(home, configured.slice(2))
          : configured || join(home, ".pi", "agent");
        const config = readFileSync(join(agentDir, ${JSON.stringify(configSuffix)}), "utf8");
        return config === ${JSON.stringify(rejectedDepthConfig)} ? {} : JSON.parse(config);
      }
    `);
  }
  return entry;
}

const workflowLaunch = {
  toolName: "subagent_launch",
  input: { workflowRunId: "workflow-1", key: "drive", agent: "dev-loop", task: "Drive the issue" },
};

// pi-subagents 0.90.0 src/shared/types.js: resolveCurrentMaxSubagentDepth calls
// normalizeMaxSubagentDepth, which coerces strings with Number (blank/whitespace -> 0).
for (const {
  name, envDepth, config, dir, child, input, toolName, blockedAt, fallback, loaderUnavailable,
  projectTool, inactiveUserDepth, registration,
} of [
  { name: "default ceiling 2", blockedAt: 2, fallback: true },
  { name: "env ceiling 2 overrides config ceiling 3", envDepth: "2", config: '{"maxSubagentDepth":3}', blockedAt: 2 },
  { name: "empty env means ceiling 0", envDepth: "", config: '{"maxSubagentDepth":3}', blockedAt: 0 },
  { name: "whitespace env means ceiling 0", envDepth: " \t ", config: '{"maxSubagentDepth":3}', blockedAt: 0 },
  { name: "config ceiling 3", config: '{"maxSubagentDepth":3}' },
  { name: "env ceiling 3 overrides config ceiling 2", envDepth: "3", config: '{"maxSubagentDepth":2}' },
  { name: "fractional env falls back to config", envDepth: "2.5", config: '{"maxSubagentDepth":"3"}' },
  { name: "negative ceiling falls back to default", config: '{"maxSubagentDepth":-1}', blockedAt: 2, fallback: true },
  { name: "invalid config JSON falls back to default", config: "{", blockedAt: 2, fallback: true },
  { name: "rejected config with ceiling 3 falls back to default", config: rejectedDepthConfig, blockedAt: 2, fallback: true },
  { name: "unavailable loader directs users to the env override", config: '{"maxSubagentDepth":3}', loaderUnavailable: true, blockedAt: 2, fallback: true },
  { name: "project-only registered tool accepts ceiling 3", projectTool: true, config: '{"maxSubagentDepth":3}' },
  { ...workflowLaunch, name: "workflow uses the registered project tool over a conflicting user copy", projectTool: true, inactiveUserDepth: 2, config: '{"maxSubagentDepth":3}' },
  { name: "active project tool rejection cannot be overridden by an inactive user loader", projectTool: true, inactiveUserDepth: 3, config: rejectedDepthConfig, blockedAt: 2, fallback: true },
  { name: "missing tool provenance cannot select an installed user loader", registration: "missing", config: '{"maxSubagentDepth":3}', blockedAt: 2, fallback: true },
  { name: "relative tool provenance is not used to load a package", registration: "relative", config: '{"maxSubagentDepth":3}', blockedAt: 2, fallback: true },
  { name: "a different registered package cannot select an installed user loader", registration: "different-package", config: '{"maxSubagentDepth":3}', blockedAt: 2, fallback: true },
  { name: "default agent directory", dir: ".pi/agent", config: '{"maxSubagentDepth":3}' },
  { name: "home-relative agent directory", dir: "~/agent", config: '{"maxSubagentDepth":3}' },
  { name: "default agent directory is named in the refusal at configured ceiling 2", dir: ".pi/agent", config: '{"maxSubagentDepth":2}', blockedAt: 2 },
  { name: "home-relative agent directory is expanded in the refusal at configured ceiling 2", dir: "~/agent", config: '{"maxSubagentDepth":2}', blockedAt: 2 },
  { name: "child process leaves inherited ceiling to Pi", child: "1" },
  { name: "other agents are not blocked", input: { agent: "quality" } },
  { name: "management action is not a launch", input: { action: "get", agent: "dev-loop" } },
  { name: "trimmed direct launch with unset action", input: { action: "null", agent: " dev-loop " }, blockedAt: 2, fallback: true },
  { ...workflowLaunch, name: "fresh workflow launch is blocked at ceiling 2", blockedAt: 2, fallback: true },
  { ...workflowLaunch, name: "fresh workflow launch proceeds at ceiling 3", envDepth: "3" },
  { ...workflowLaunch, name: "workflow resume is not a fresh launch", input: { ...workflowLaunch.input, resume: "run-1" } },
  {
    name: "workflow resume without an agent proceeds at ceiling 2",
    toolName: "subagent_launch",
    input: { workflowRunId: "workflow-1", key: "drive", resume: "run-1", task: "Continue driving the issue" },
    envDepth: "2",
  },
]) {
  test(`dev-loop depth preflight: ${name}`, () =>
    withProject(async (root) => {
      const agentDir = path.join(root, dir === ".pi/agent" ? dir : "agent");
      const configPath = path.join(agentDir, configSuffix);
      const userEntry = !projectTool || inactiveUserDepth !== undefined
        ? installSubagentLoader(agentDir, { unavailable: loaderUnavailable, fixedDepth: inactiveUserDepth })
        : undefined;
      const entry = projectTool
        ? installSubagentLoader(path.join(root, "project", ".pi"))
        : userEntry;
      const sourcePath = registration === "different-package"
        ? installSubagentLoader(agentDir, { packageName: "other" })
        : registration === "relative" ? path.relative(process.cwd(), entry) : entry;
      const tools = registration === "missing" ? [] : [{ name: "subagent", sourceInfo: { path: sourcePath } }];
      if (config !== undefined) writeAt(configPath, config);
      const env = {
        HOME: root,
        PI_CODING_AGENT_DIR: dir === ".pi/agent" ? undefined : dir ?? path.join(root, "agent"),
        PI_SUBAGENT_MAX_DEPTH: envDepth,
        [NATIVE_PI_CHILD_MARKER]: child,
      };
      const previous = Object.entries(env).map(([key]) => [key, process.env[key]]);
      const apply = (entries) => {
        for (const [key, value] of entries) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      };
      try {
        apply(Object.entries(env));
        const cwd = projectTool ? path.join(root, "project") : root;
        const result = await launch(cwd, input ?? { agent: "dev-loop" }, toolName, tools);
        if (blockedAt === undefined) {
          assert.deepEqual(result, { block: false });
        } else {
          assert.equal(result.block, true);
          assert.ok(result.reason.includes(`${fallback ? "fallback" : "configured"} ceiling ${blockedAt}`));
          assert.ok(result.reason.includes(configPath), `Expected refusal to name ${configPath}: ${result.reason}`);
          assert.match(result.reason, /Set PI_SUBAGENT_MAX_DEPTH=3 and restart Pi/);
          assert.match(result.reason, /maxSubagentDepth to 3/);
          assert.match(result.reason, /only if the active loader accepts the file and no PI_SUBAGENT_MAX_DEPTH override takes precedence/);
          if (fallback) assert.match(result.reason, /could not verify the configured ceiling/);
        }
      } finally {
        apply(previous);
      }
    }));
}

test("a raw rendered dev-loops file blocks the launch and names its path and tokens", () =>
  withProject(async (root) => {
    dl(root);
    const file = path.join(root, ".pi", "agents", "quality.agent.md");
    writeAt(file, RAW);
    const res = await launch(root);
    assert.equal(res.block, true);
    assert.match(res.reason, /^agent_set_not_rendered/);
    assert.ok(res.reason.includes(file));
    assert.ok(res.reason.includes("search, execute"));
  }));

for (const toolName of ["subagent", "subagent_launch"]) {
  test(`${toolName} refuses all unavailable tools on the selected packaged agent before execution`, () =>
    withProject(async (root) => {
      dl(root);
      const wt = path.join(root, "wt");
      dl(wt);
      const file = path.join(wt, ".pi", "agents", "quality.agent.md");
      writeAt(file, RENDERED.replace("ls, bash", "unknown_a, unknown_b"));
      let starts = 0;
      const result = await launch(root, { agent: "quality", cwd: "wt" }, toolName, offeredTools, {
        startChild: () => { starts++; },
      });
      assert.equal(result.block, true);
      assert.match(result.reason, /^unsupported_child_tools:/);
      assert.ok(result.reason.includes(file));
      assert.match(result.reason, /unknown_a, unknown_b/);
      assert.match(result.reason, /Install or enable/);
      assert.equal(starts, 0);
    }));
}

for (const { name, pin, override, toolName, refused, action, resume } of [
  { name: "unknown rendered pin", pin: "test/missing", refused: "test/missing" },
  { name: "unknown direct override wins over an available pin", pin: "test/available", override: "other/available", refused: "other/available" },
  { name: "unknown workflow override", toolName: "subagent_launch", override: "test/available:unknown", refused: "test/available:unknown" },
  { name: "catalogue model and thinking suffix pass outside scoped models", pin: "test/available:high" },
  { name: "available bare-id override wins over a missing pin", pin: "test/missing", override: "available" },
  { name: "explicit inherit overrides a missing pin", pin: "test/missing", override: "inherit" },
  { name: "no override or pin inherits" },
  { name: "management action skips the model check", pin: "test/missing", action: "get" },
  { name: "workflow resume skips the model check", pin: "test/missing", toolName: "subagent_launch", resume: "run-1" },
]) {
  test(`child model preflight: ${name}`, () =>
    withProject(async (root) => {
      dl(root);
      writeAt(path.join(root, ".pi", "agents", "quality.agent.md"),
        pin === undefined ? RENDERED : RENDERED.replace("\n---\n", `\nmodel: ${JSON.stringify(pin)}\n---\n`));
      let starts = 0;
      let catalogueReads = 0;
      const result = await launch(root, { agent: "quality", model: override, action, resume }, toolName, offeredTools, {
        getAvailable: () => { catalogueReads++; return [{ provider: "test", id: "available" }]; },
        startChild: () => { starts++; },
      });
      if (refused) {
        assert.equal(result.block, true);
        assert.match(result.reason, /^model_not_enabled:/);
        assert.ok(result.reason.includes(refused));
        assert.match(result.reason, /\.devloops/);
        assert.equal(starts, 0);
      } else {
        assert.deepEqual(result, { block: false });
        assert.equal(starts, 1);
      }
      const effectiveModel = override ?? pin;
      assert.equal(catalogueReads, !action && !resume && effectiveModel && effectiveModel !== "inherit" ? 1 : 0);
    }));
}

test("other packaged files and custom project agents are not checked for launch availability", () =>
  withProject(async (root) => {
    dl(root);
    writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), RENDERED);
    for (const agent of ["developer", "custom"]) {
      writeAt(path.join(root, ".pi", "agents", `${agent}.agent.md`), RENDERED.replace("ls", "unknown"));
    }
    assert.deepEqual(await launch(root), { block: false });
    assert.deepEqual(await launch(root, { agent: "custom", model: "test/missing" }), { block: false });
  }));

test("a consumer root with its own raw agents is never blocked", () =>
  withProject(async (root) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "some-consumer" }));
    writeAt(path.join(root, ".pi", "agents", "developer.agent.md"), "---\nname: developer\ntools: read, search, execute\n---\nbody\n");
    writeAt(path.join(root, ".pi", "agents", "my-consumer-agent.agent.md"), RAW);
    assert.deepEqual(await launch(root, { agent: "developer" }), { block: false });
    assert.deepEqual(await launch(root, { agent: "my-consumer-agent" }), { block: false });
  }));

test("a symlink to the raw agent sources is refused", () =>
  withProject(async (root) => {
    dl(root);
    fs.mkdirSync(path.join(root, ".pi"));
    fs.symlinkSync(path.join(repoRoot, "agents"), path.join(root, ".pi", "agents"));
    const res = await launch(root);
    assert.match(res.reason, /^agent_set_not_rendered/);
    assert.match(res.reason, /search/);
  }));

test("render output passes", () =>
  withProject(async (root) => {
    dl(root);
    renderProjectAgents(root);
    assert.deepEqual(await launch(root), { block: false });
  }));

test("an absent .pi/agents passes", () =>
  withProject(async (root) => {
    dl(root);
    assert.deepEqual(await launch(root), { block: false });
    assert.equal(fs.existsSync(path.join(root, ".pi", "agents")), false);
  }));

test("the dev-loops remedy names provision-worktree and a session restart", () =>
  withProject(async (root) => {
    writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), RAW);
    dl(root);
    const own = (await launch(root)).reason;
    assert.match(own, /provision-worktree\.mjs --worktree-path <worktree> --repo-root <main-checkout>/);
    assert.match(own, /restart the Pi session/);
  }));

test("the project root is the nearest ancestor holding .pi or .agents, not .git", () =>
  withProject(async (root) => {
    dl(root);
    writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), RAW);
    const sub = path.join(root, "packages", "core");
    fs.mkdirSync(path.join(sub, ".git"), { recursive: true });
    assert.match((await launch(sub)).reason, /^agent_set_not_rendered/);
    const alone = path.join(root, "alone");
    fs.mkdirSync(path.join(alone, ".git"), { recursive: true });
    dl(alone);
    writeAt(path.join(alone, ".pi", "agents", "quality.agent.md"), RENDERED);
    assert.deepEqual(await launch(alone), { block: false });
  }));

test("input.cwd, relative or absolute, selects the checked project", () =>
  withProject(async (root) => {
    const wt = path.join(root, "wt");
    dl(wt);
    writeAt(path.join(wt, ".pi", "agents", "quality.agent.md"), RAW);
    const clean = path.join(root, "clean");
    dl(clean);
    fs.mkdirSync(path.join(clean, ".pi"), { recursive: true });
    assert.equal((await launch(clean, { agent: "quality", cwd: wt })).block, true);
    assert.equal((await launch(clean, { agent: "quality", cwd: "../wt" })).block, true);
    assert.equal((await launch(clean, { agent: "quality", options: { cwd: wt } })).block, true);
  }));

test("the project-root walk stops at the home directory", () => {
  const home = tmpProject();
  try {
    fs.mkdirSync(path.join(home, ".pi"));
    const cwd = path.join(home, "work", "proj");
    fs.mkdirSync(cwd, { recursive: true });
    assert.equal(findProjectRoot(cwd, home), cwd);
    fs.mkdirSync(path.join(home, "work", ".pi"));
    assert.equal(findProjectRoot(cwd, home), path.join(home, "work"));
    assert.equal(findProjectRoot(home, home), home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a cwd that names a file does not throw in the project-root walk", () =>
  withProject(async (root) => {
    const file = path.join(root, "afile");
    fs.writeFileSync(file, "x");
    assert.doesNotThrow(() => findProjectRoot(path.join(file, "child")));
    dl(root);
    assert.deepEqual(await launch(root, { agent: "quality", cwd: file }), { block: false });
  }));

test("session_start syncs the resolved project root", () =>
  withProject(async (root) => {
    dl(root);
    writeAt(path.join(root, "agents", "quality.agent.md"), RAW);
    writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), RAW);
    const sub = path.join(root, "packages", "core");
    fs.mkdirSync(sub, { recursive: true });
    const events = new Map();
    extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
    await withHome(() => events.get("session_start")({}, { cwd: sub, getSessionId: () => "s" }));
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, ".pi", "agents", "quality.agent.md"), "utf8"),
      /tools:.*\b(search|execute)\b/,
    );
    assert.deepEqual(await launch(sub), { block: false });
    assert.equal(fs.existsSync(path.join(sub, ".pi")), false);
  }));

test("session_start renders .pi/agents in a fresh dev-loops-shaped clone", () =>
  withProject(async (root) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "dev-loops" }));
    writeAt(path.join(root, "agents", "quality.agent.md"), "---\nname: quality\ntools: read, search, execute, bash\n---\nbody\n");
    fs.writeFileSync(path.join(root, ".devloops"), "version: 1\nmodels:\n  tiers:\n    low:\n      claude: sonnet\n      pi: test/pinned-model\n  roleTiers:\n    quality: low\n");
    const events = new Map();
    extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
    await withHome(() => events.get("session_start")({}, { cwd: root, getSessionId: () => "s" }));
    const dir = path.join(root, ".pi", "agents");
    assert.match(fs.readFileSync(path.join(dir, "quality.agent.md"), "utf8"), /^model: "test\/pinned-model"$/m);
    assert.equal(fs.lstatSync(dir).isDirectory(), true);
    assert.deepEqual(await launch(root, undefined, undefined, offeredTools, {
      getAvailable: () => [{ provider: "test", id: "pinned-model" }],
    }), { block: false });
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "quality.agent.md"), "utf8"), /tools:.*\b(search|execute)\b/);
  }));

test("session_start in a git main checkout leaves git status empty with a real .pi/agents directory", () =>
  withProject(async (root) => {
    initGitFixture(root, { commit: null });
    fs.copyFileSync(path.join(repoRoot, ".gitignore"), path.join(root, ".gitignore"));
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "dev-loops" }));
    writeAt(path.join(root, "agents", "quality.agent.md"), "---\nname: quality\ntools: read, search, execute, bash\n---\nbody\n");
    runGitFixture(root, ["add", "-A"]);
    runGitFixture(root, ["commit", "-q", "-m", "init"]);
    const events = new Map();
    extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
    await withHome(() => events.get("session_start")({}, { cwd: root, getSessionId: () => "s" }));
    const dir = path.join(root, ".pi", "agents");
    assert.equal(fs.lstatSync(dir).isDirectory(), true);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, "quality.agent.md"), "utf8"), /tools:.*\b(search|execute)\b/);
    assert.equal(runGitFixture(root, ["status", "--porcelain", "--untracked-files=all"]), "");
  }));

test("session_start leaves a consumer root with its own agents/ without .pi/agents", () =>
  withProject(async (root) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "some-consumer" }));
    writeAt(path.join(root, "agents", "x.agent.md"), "---\nname: x\ntools: read\n---\nbody\n");
    const events = new Map();
    extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
    await withHome(() => events.get("session_start")({}, { cwd: root, getSessionId: () => "s" }));
    assert.equal(fs.existsSync(path.join(root, ".pi", "agents")), false);
  }));

test("a tracked .pi/agents symlink refusal names the rebase step, the path and the tokens", () =>
  withProject(async (root) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "dev-loops" }));
    writeAt(path.join(root, "agents", "quality.agent.md"), RAW);
    fs.mkdirSync(path.join(root, ".pi"));
    fs.symlinkSync("../agents", path.join(root, ".pi", "agents"));
    const { checkAgentSetRendered } = await import("../extension/sync-packaged-agents.ts");
    const reason = checkAgentSetRendered(root, path.join(root, "agents"));
    assert.match(reason, /Rebase or merge the branch onto main first/);
    assert.match(reason, /quality\.agent\.md \(search, execute\)/);
    assert.match(reason, /cannot read Pi's project-trust state/);
  }));

test("a raw global copy is never checked", () =>
  withProject(async (root) => {
    dl(root);
    const prev = process.env.HOME;
    const home = tmpProject();
    process.env.HOME = home;
    try {
      writeAt(path.join(home, ".agents", "quality.agent.md"), RAW);
      assert.deepEqual(await launch(root), { block: false });
    } finally {
      process.env.HOME = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }));

test("an unreadable or missing packaged agents source refuses", () =>
  withProject(async (root) => {
    const { checkAgentSetRendered } = await import("../extension/sync-packaged-agents.ts");
    dl(root);
    const missing = path.join(root, "no-such-source");
    assert.match(checkAgentSetRendered(root, missing), /^agent_set_not_rendered.*no-such-source/);
    assert.match(checkAgentSetRendered(root, missing), /cannot read Pi's project-trust state/);
    const notDir = path.join(root, "file-source");
    fs.writeFileSync(notDir, "x");
    assert.match(checkAgentSetRendered(root, notDir), /^agent_set_not_rendered.*file-source/);
  }));

test("a directory at a rendered name refuses while a missing file passes", () =>
  withProject(async (root) => {
    const { checkAgentSetRendered } = await import("../extension/sync-packaged-agents.ts");
    dl(root);
    const src = path.join(root, "src");
    writeAt(path.join(src, "quality.agent.md"), RENDERED);
    assert.equal(checkAgentSetRendered(root, src), null);
    const asDir = path.join(root, ".pi", "agents", "quality.agent.md");
    fs.mkdirSync(asDir, { recursive: true });
    const res = checkAgentSetRendered(root, src);
    assert.match(res, /^agent_set_not_rendered/);
    assert.ok(res.includes(`${asDir} (unreadable)`));
  }));

test("session_start in a dev-loops checkout never runs the unpinned project sync", () =>
  withProject(async (root) => {
    dl(root);
    writeAt(path.join(root, "agents", "quality.agent.md"), RAW);
    // A packaged agent the checkout lacks: the unpinned sync would overwrite this pinned file.
    const PINNED = "---\nname: developer\nmodel: \"pin/me\"\n---\nbody\n";
    writeAt(path.join(root, ".pi", "agents", "developer.agent.md"), PINNED);
    const events = new Map();
    extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
    await withHome(() => events.get("session_start")({}, { cwd: root, getSessionId: () => "s" }));
    assert.equal(fs.readFileSync(path.join(root, ".pi", "agents", "developer.agent.md"), "utf8"), PINNED);
  }));
