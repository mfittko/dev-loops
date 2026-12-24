import { test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NATIVE_PI_CHILD_MARKER } from "@dev-loops/core/loop/run-context";
import { initGitFixture, runGitFixture } from "./_helpers.mjs";
import extension from "../extension/index.ts";
import { PROJECT_AGENTS_SUBPATH } from "../extension/pi-agent-render.mjs";
import { findProjectRoot, renderProjectAgents } from "../extension/sync-packaged-agents.ts";

const repoRoot = path.resolve(new URL("../", import.meta.url).pathname);
const RAW = "---\nname: quality\ntools: read, search, execute\n---\nbody\n";
const RENDERED = "---\nname: quality\ndescription: Check change quality.\ntools: read, grep, find, ls, bash\n---\nbody\n";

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

const offeredTools = ["read", "grep", "find", "ls", "bash", "edit", "write", "subagent"].map((name) => ({ name }));
const builtinTools = offeredTools.slice(0, -1);
// The nine subagent tools of pi-subagents 0.91.0.
const subagentTools = ["subagent", "subagent_agents", "subagent_status", "subagent_steer", "subagent_resume",
  "subagent_stop", "subagent_wait", "subagent_reply", "subagent_workflow"].map((name) => ({ name }));

async function launch(cwd, input = { agent: "quality" }, toolName = "subagent", tools = offeredTools, {
  getAvailable = () => [], getAll = () => [], model, startChild = () => {},
} = {}) {
  const events = new Map();
  // Only top-level workflow fixtures emit subagent_launch; pi-subagents doesn't register it inside a child.
  const registered = toolName === "subagent_launch" ? [...tools, { name: "subagent_launch" }] : tools;
  extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }), getAllTools: () => registered });
  const result = await events.get("tool_call")({ toolName, input }, {
    cwd, model, modelRegistry: { getAvailable, getAll }, scopedModels: [{ model: { provider: "test", id: "scoped-only" } }],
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
  { name: "direct resume is not a launch", toolName: "subagent_resume", input: { id: "run-1", message: "Continue" } },
  { name: "trimmed direct launch", input: { agent: " dev-loop " }, blockedAt: 2, fallback: true },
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
      const tools = registration === "missing" ? []
        : subagentTools.map((tool) => (tool.name === "subagent" ? { ...tool, sourceInfo: { path: sourcePath } } : tool));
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

for (const { name, toolName, nativeChild } of [
  { name: "top-level direct launch", toolName: "subagent" },
  { name: "nested direct launch", toolName: "subagent", nativeChild: true },
  { name: "top-level workflow launch", toolName: "subagent_launch" },
]) {
  test(`${name} refuses all unavailable tools on the selected packaged agent before execution`, () =>
    withProject(async (root) => {
      dl(root);
      const wt = path.join(root, "wt");
      dl(wt);
      const file = path.join(wt, ".pi", "agents", "quality.agent.md");
      writeAt(file, RENDERED.replace("ls, bash", "unknown_a, unknown_b"));
      const input = toolName === "subagent"
        ? { agent: "quality", cwd: "wt", task: "Check the change" }
        : { ...workflowLaunch.input, agent: "quality", cwd: wt };
      let starts = 0;
      const previous = process.env[NATIVE_PI_CHILD_MARKER];
      if (nativeChild) process.env[NATIVE_PI_CHILD_MARKER] = "1";
      else delete process.env[NATIVE_PI_CHILD_MARKER];
      let result;
      try {
        result = await launch(root, input, toolName, offeredTools, { startChild: () => { starts++; } });
      } finally {
        if (previous === undefined) delete process.env[NATIVE_PI_CHILD_MARKER];
        else process.env[NATIVE_PI_CHILD_MARKER] = previous;
      }
      assert.equal(result.block, true);
      assert.match(result.reason, /^unsupported_child_tools:/);
      assert.ok(result.reason.includes(file));
      assert.match(result.reason, /unknown_a, unknown_b/);
      assert.match(result.reason, /Install or enable/);
      assert.doesNotMatch(result.reason, /npm:pi-subagents/);
      assert.equal(starts, 0);
    }));
}

async function withDepthThree(fn) {
  const env = { PI_SUBAGENT_MAX_DEPTH: "3", [NATIVE_PI_CHILD_MARKER]: undefined };
  const previous = Object.keys(env).map((key) => [key, process.env[key]]);
  const apply = (entries) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    apply(Object.entries(env));
    return await fn();
  } finally {
    apply(previous);
  }
}

test("the rendered dev-loop agent launches with the tools of pi-subagents 0.91.0", () =>
  withProject((root) => withDepthThree(async () => {
    dl(root);
    renderProjectAgents(root);
    assert.deepEqual(await launch(root, { agent: "dev-loop" }, "subagent", [...builtinTools, ...subagentTools]), { block: false });
  })));

for (const toolName of ["subagent", "subagent_launch"]) {
  test(`${toolName}: a dev-loop launch with the tools of pi-subagents 0.90.0 is refused and names the upgrade`, () =>
    withProject((root) => withDepthThree(async () => {
      dl(root);
      renderProjectAgents(root);
      const olderTools = [...builtinTools, ...["subagent", "subagent_supervisor", "bg_wait"].map((name) => ({ name }))];
      const input = toolName === "subagent" ? { agent: "dev-loop" } : { ...workflowLaunch.input, cwd: root };
      let starts = 0;
      const result = await launch(root, input, toolName, olderTools, { startChild: () => { starts++; } });
      assert.equal(result.block, true);
      assert.match(result.reason, /^unsupported_child_tools:.*subagent_reply/);
      assert.match(result.reason, /pi-subagents 0\.91\.0 or later.*pi install npm:pi-subagents@0\.91\.0.*restart Pi/);
      assert.equal(starts, 0);
    })));
}

for (const [toolName, input] of [
  ["subagent_resume", { id: "run-1", message: "Continue" }],
  ["subagent_workflow", { file: "wave.js" }],
]) {
  test(`${toolName} is refused when the rendered set holds raw tool names`, () =>
    withProject(async (root) => {
      dl(root);
      writeAt(path.join(root, PROJECT_AGENTS_SUBPATH, "quality.agent.md"), RAW);
      const result = await launch(root, input, toolName);
      assert.equal(result.block, true);
      assert.match(result.reason, /^agent_set_not_rendered:.*search, execute/);
      assert.match(result.reason, /provision-worktree\.mjs/);
    }));
}

const standardCatalogue = [{ provider: "test", id: "available" }];
const collisionCatalogue = [...standardCatalogue, { provider: "other", id: "available" }];
const aliasCatalogue = [{ provider: "test", id: "family-4-5" }, { provider: "test", id: "family-4-5-20251001" }];
const namespaceCatalogue = [{ provider: "proxy", id: "other/available" }];
const escapedCatalogue = [{ provider: "local", id: "team\\model" }, { provider: "local", id: 'team"model' }];
const malformedPin = String.raw`model: "local/team\q"`;

for (const {
  name, pin, pinLine = pin === undefined ? undefined : `model: ${JSON.stringify(pin)}`, override, toolName,
  refused, malformed, resume, reads = 1, catalogue = standardCatalogue, all = catalogue, parentProvider, emptyTools,
} of [
  { name: "unknown rendered pin", pin: "test/missing", refused: "test/missing" },
  { name: "backslash in a rendered pin matches the literal catalogue ID", pin: "local/team\\model", catalogue: escapedCatalogue },
  { name: "equivalent backslash dispatch override matches the same catalogue ID", override: "local/team\\model", catalogue: escapedCatalogue },
  { name: "quote in a rendered pin matches the literal catalogue ID", pin: 'local/team"model', catalogue: escapedCatalogue },
  { name: "missing escaped pin reports the decoded ID", pin: "local/team\\missing", catalogue: escapedCatalogue, refused: "local/team\\missing" },
  { name: "malformed JSON pin refuses without a catalogue lookup", pinLine: malformedPin, malformed: true, reads: 0 },
  { name: "usable override takes precedence over a malformed pin", pinLine: malformedPin, override: "test/available" },
  { name: "plain pin is still supported", pinLine: "model: test/available" },
  { name: "single-quoted pin is still supported", pinLine: "model: 'test/available'" },
  { name: "empty tools line does not consume the available model pin", emptyTools: true, pin: "test/available" },
  { name: "unknown direct override wins over an available pin", pin: "test/available", override: "other/available", refused: "other/available" },
  { name: "unknown top-level workflow override", toolName: "subagent_launch", override: "test/available:unknown", refused: "test/available:unknown" },
  { name: "catalogue model and thinking suffix pass outside scoped models", pin: "test/available:high" },
  { name: "available bare-id override wins over a missing pin", pin: "test/missing", override: "available" },
  { name: "explicit inherit overrides a missing pin", pin: "test/missing", override: "inherit", reads: 0 },
  { name: "no override or pin inherits", reads: 0 },
  { name: "null override uses an available rendered pin", override: "null", pin: "test/available" },
  { name: "null override reports the missing rendered pin", override: "null", pin: "test/missing", refused: "test/missing" },
  { name: "null override without a pin inherits", override: "null", reads: 0 },
  { name: "top-level workflow resume skips the model check", pin: "test/missing", toolName: "subagent_launch", resume: "run-1", reads: 0 },
  { name: "exact qualified id wins over date variants", override: "test/family-4-5", catalogue: aliasCatalogue },
  { name: "exact bare id wins over date variants", override: "family-4-5", catalogue: aliasCatalogue },
  { name: "ambiguous bare id needs a provider", override: "available", catalogue: collisionCatalogue, refused: "available" },
  { name: "unrelated session provider does not disambiguate", override: "available", catalogue: collisionCatalogue, parentProvider: "unrelated", refused: "available" },
  { name: "session provider disambiguates a bare id", override: "available", catalogue: collisionCatalogue, parentProvider: "other" },
  { name: "session provider disambiguates a normalized bare id", override: "AVAILABLE", catalogue: collisionCatalogue, parentProvider: "other" },
  { name: "qualifying provider disambiguates the id", override: "other/available", catalogue: collisionCatalogue, parentProvider: "test" },
  { name: "known unavailable provider does not match a namespaced id on another provider", override: "other/available", catalogue: namespaceCatalogue, all: [...namespaceCatalogue, ...collisionCatalogue], parentProvider: "proxy", refused: "other/available" },
  { name: "colon-qualified id cannot match a different provider", override: "other:available", catalogue: [{ provider: "proxy", id: "other:available" }], all: collisionCatalogue, refused: "other:available" },
  { name: "dot-qualified id cannot match a different provider", override: "other.available", catalogue: [{ provider: "proxy", id: "other.available" }], all: collisionCatalogue, refused: "other.available" },
  { name: "unknown provider prefix may be a namespaced id", override: "other/available", catalogue: namespaceCatalogue },
  { name: "qualified id may contain another slash", override: "proxy/other/available", catalogue: namespaceCatalogue },
  { name: "qualified id may repeat its provider namespace", override: "proxy/auto", catalogue: [{ provider: "proxy", id: "proxy/auto" }] },
  { name: "slash prefix, case and dots normalize", override: "TEST/Family-4.5", catalogue: aliasCatalogue.slice(0, 1) },
  { name: "colon prefix with a thinking suffix normalizes", override: "test:AVAILABLE:high" },
  { name: "dot prefix and compact date normalize", override: "test.available-20251001" },
  { name: "dashed date on catalogue id normalizes", override: "test/available", catalogue: [{ provider: "test", id: "available-2025-10-01" }] },
  { name: "implausible date is not removed", override: "test/available-20259901", refused: "test/available-20259901" },
  { name: "colon inside a literal id is retained", override: "test/available:high", catalogue: [{ provider: "test", id: "available:high" }] },
]) {
  test(`child model preflight: ${name}`, () =>
    withProject(async (root) => {
      const launchCwd = toolName === "subagent_launch" && !resume ? path.join(root, "workflow") : root;
      dl(launchCwd);
      const rendered = emptyTools ? RENDERED.replace("tools: read, grep, find, ls, bash", "tools: \t") : RENDERED;
      writeAt(path.join(launchCwd, ".pi", "agents", "quality.agent.md"),
        pinLine === undefined ? rendered : rendered.replace("\n---\n", `\n${pinLine}\n---\n`));
      let starts = 0;
      let catalogueReads = 0;
      const input = toolName === "subagent_launch"
        ? { ...workflowLaunch.input, agent: "quality", cwd: launchCwd, model: override, resume }
        : { agent: "quality", model: override, task: "Check the change" };
      const result = await launch(root, input, toolName, offeredTools, {
        getAvailable: () => { catalogueReads++; return catalogue; },
        getAll: () => all,
        model: parentProvider && { provider: parentProvider, id: "session-model" },
        startChild: () => { starts++; },
      });
      if (malformed) {
        assert.equal(result.block, true);
        assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md.*model pin/);
        assert.match(result.reason, /re-render/);
        assert.equal(starts, 0);
      } else if (refused) {
        assert.equal(result.block, true);
        assert.match(result.reason, /^model_not_enabled:/);
        assert.ok(result.reason.includes(JSON.stringify(refused)));
        assert.match(result.reason, /\.devloops/);
        assert.equal(starts, 0);
      } else {
        assert.deepEqual(result, { block: false });
        assert.equal(starts, 1);
      }
      assert.equal(catalogueReads, reads);
    }));
}

for (const toolName of ["subagent", "subagent_launch"]) {
  for (const override of ["", "   "]) {
    test(`${toolName}: blank model override ${JSON.stringify(override)} falls back to the rendered pin`, () =>
      withProject(async (root) => {
        dl(root);
        const file = path.join(root, PROJECT_AGENTS_SUBPATH, "quality.agent.md");
        writeAt(file, RENDERED.replace("\n---\n", '\nmodel: "test/missing"\n---\n'));
        let starts = 0;
        let catalogueReads = 0;
        const input = { ...(toolName === "subagent_launch" ? workflowLaunch.input : {}), agent: "quality" };
        const invoke = (model) => launch(root, { ...input, model }, toolName, offeredTools, {
          getAvailable: () => { catalogueReads++; return standardCatalogue; },
          startChild: () => { starts++; },
        });
        const result = await invoke(override);
        assert.equal(result.block, true);
        assert.match(result.reason, /^model_not_enabled:.*test\/missing/);
        assert.match(result.reason, /\.devloops/);
        assert.equal(starts, 0);
        assert.equal(catalogueReads, 1);

        assert.deepEqual(await invoke("inherit"), { block: false });
        assert.equal(catalogueReads, 1);
        assert.deepEqual(await invoke("test/available"), { block: false });
        assert.equal(catalogueReads, 2);
        writeAt(file, RENDERED);
        assert.deepEqual(await invoke(override), { block: false });
        assert.equal(catalogueReads, 2);
        assert.equal(starts, 3);
      }));
  }
}

for (const [label, scope] of [
  ["nested scope", { options: { agentScope: "user" } }],
  ["flat scope", { agentScope: "user" }],
  ["flat scope with nested null placeholder", { agentScope: "user", options: { agentScope: "null" } }],
  ["nested scope with flat null placeholder", { agentScope: "null", options: { agentScope: "user" } }],
]) {
  test(`user-only direct calls (${label}) skip availability but still check the rendered set`, () =>
    withProject(async (root) => {
      dl(root);
      const file = path.join(root, ".pi", "agents", "quality.agent.md");
      const userCall = { agent: "quality", ...scope };
      writeAt(file, RENDERED.replace("ls, bash", "unknown"));
      assert.match((await launch(root)).reason, /^unsupported_child_tools:/);
      assert.deepEqual(await launch(root, userCall), { block: false });
      writeAt(file, RENDERED.replace("\n---\n", '\nmodel: "test/missing"\n---\n'));
      assert.match((await launch(root)).reason, /^model_not_enabled:/);
      assert.deepEqual(await launch(root, userCall), { block: false });
      writeAt(file, RAW);
      assert.match((await launch(root, userCall)).reason, /^agent_set_not_rendered:/);
    }));
}

for (const [refusal, rendered] of [
  ["unsupported_child_tools", RENDERED.replace("ls, bash", "unknown")],
  ["model_not_enabled", RENDERED.replace("\n---\n", '\nmodel: "test/missing"\n---\n')],
]) {
  test(`explicit machine placement checks the session agent for ${refusal}`, () =>
    withProject(async (root) => withProject(async (elsewhere) => {
      dl(root);
      writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), rendered);
      const destination = path.join(elsewhere, "other-project");
      dl(destination);
      writeAt(path.join(destination, ".pi", "agents", "quality.agent.md"), RENDERED);
      let starts = 0;
      for (const cwd of [path.join(elsewhere, "missing"), destination]) {
        const result = await launch(root, { agent: "quality", cwd, options: { machine: "remote-host" } },
          "subagent", offeredTools, { startChild: () => { starts++; } });
        assert.equal(result.block, true);
        assert.ok(result.reason.startsWith(`${refusal}:`));
      }
      assert.equal(starts, 0);
      assert.deepEqual(await launch(root, { agent: "quality", cwd: destination, options: { machine: "null" } }), { block: false });
    })));
}

for (const link of ["file", "directory"]) {
  test(`a symlinked agent ${link} outside the rendered set skips availability but not the raw-source check`, () =>
    withProject(async (root) => withProject(async (external) => {
      dl(root);
      const dir = path.join(root, ".pi", "agents");
      const name = "quality.agent.md";
      const target = path.join(external, name);
      writeAt(target, RENDERED.replace("ls, bash", "unknown"));
      if (link === "file") {
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(target, path.join(dir, name));
      } else {
        fs.mkdirSync(path.dirname(dir));
        fs.symlinkSync(external, dir, "dir");
      }
      for (const toolName of ["subagent", "subagent_launch"]) {
        assert.deepEqual(await launch(root, { agent: "quality", model: "test/missing" }, toolName), { block: false });
      }
      writeAt(target, RAW.replace("---\nbody\n", "---partial"));
      assert.match((await launch(root)).reason, /^agent_set_not_rendered:.*quality\.agent\.md \(search, execute\)/);
    })));
}

for (const replacement of ["external symlink", "different regular file", "relocated parent directory"]) {
  test(`both launch paths refuse an unverified selected render after replacement: ${replacement}`, () =>
    withProject(async (root) => withProject(async (external) => {
      dl(root);
      const dir = path.join(root, PROJECT_AGENTS_SUBPATH);
      const file = path.join(dir, "quality.agent.md");
      const spare = path.join(external, "spare.agent.md");
      const moved = path.join(external, "rendered");
      const open = fs.openSync;
      const read = fs.readFileSync;
      const realpath = fs.realpathSync.native;
      let starts = 0;
      let catalogueReads = 0;
      let target;
      let replacements = 0;
      const replaceBeforeOpen = (name) => {
        if (name !== target) return;
        if (replacement === "external symlink") {
          fs.unlinkSync(file);
          fs.symlinkSync(spare, file);
        } else if (replacement === "different regular file") {
          fs.renameSync(spare, file);
        } else {
          fs.renameSync(dir, moved);
          fs.symlinkSync(moved, dir, "dir");
        }
        replacements++;
      };
      fs.openSync = (name, ...args) => {
        replaceBeforeOpen(name);
        return open(name, ...args);
      };
      fs.readFileSync = (name, ...args) => {
        replaceBeforeOpen(name); // Also exercise implementations that open by path inside readFileSync.
        return read(name, ...args);
      };
      try {
        const results = [];
        const pinned = RENDERED.replace("\n---\n", '\nmodel: "test/fixture"\n---\n');
        for (const toolName of ["subagent", "subagent_launch"]) {
          writeAt(file, replacement === "relocated parent directory" ? pinned : RENDERED);
          writeAt(spare, pinned);
          target = realpath(file);
          results.push(await launch(root, undefined, toolName, offeredTools, {
            getAvailable: () => { catalogueReads++; return []; },
            startChild: () => { starts++; },
          }));
          if (replacement === "external symlink") fs.unlinkSync(file);
          if (replacement === "relocated parent directory") {
            fs.unlinkSync(dir);
            fs.renameSync(moved, dir);
          }
        }
        assert.equal(replacements, 2);
        for (const result of results) {
          assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md \(unreadable\)/);
        }
        assert.equal(catalogueReads, 0);
        assert.equal(starts, 0);
      } finally {
        fs.openSync = open;
        fs.readFileSync = read;
      }
    })));
}

for (const toolName of ["subagent", "subagent_launch"]) {
  for (const change of ["dev", "ino", "missing"]) {
    test(`${toolName}: refuses when the rechecked render identity is ${change === "missing" ? "missing" : `different (${change})`}`, () =>
      withProject(async (root) => {
        dl(root);
        const file = path.join(root, PROJECT_AGENTS_SUBPATH, "quality.agent.md");
        writeAt(file, RENDERED.replace("ls, bash", "unknown"));
        const realpath = fs.realpathSync.native;
        const lstat = fs.lstatSync;
        const open = fs.openSync;
        const read = fs.readFileSync;
        const close = fs.closeSync;
        const target = realpath(file);
        let selectedFd;
        let rechecked = false;
        let closed = false;
        let reads = 0;
        let starts = 0;
        fs.openSync = (name, ...args) => {
          const fd = open(name, ...args);
          if (name === target) selectedFd = fd;
          return fd;
        };
        fs.realpathSync.native = (name, ...args) => {
          const resolved = realpath(name, ...args);
          if (name === target && selectedFd !== undefined) rechecked = true;
          return resolved;
        };
        fs.lstatSync = (name, ...args) => {
          const stats = lstat(name, ...args);
          if (name !== target || !rechecked) return stats;
          if (change === "missing") throw Object.assign(new Error("fixture lookup error"), { code: "ENOENT" });
          stats[change] += 1n;
          return stats;
        };
        fs.readFileSync = (name, ...args) => {
          if (name !== selectedFd || closed) return read(name, ...args);
          reads++;
          return RENDERED;
        };
        fs.closeSync = (fd) => {
          close(fd);
          if (fd === selectedFd) closed = true;
        };
        try {
          const input = { ...(toolName === "subagent_launch" ? workflowLaunch.input : {}), agent: "quality" };
          const result = await launch(root, input, toolName, offeredTools, { startChild: () => { starts++; } });
          assert.equal(result.block, true);
          assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md \(unreadable\)/);
          assert.equal(rechecked, true);
          assert.equal(closed, true);
          assert.equal(reads, 0);
          assert.equal(starts, 0);
        } finally {
          fs.realpathSync.native = realpath;
          fs.lstatSync = lstat;
          fs.openSync = open;
          fs.readFileSync = read;
          fs.closeSync = close;
        }
      }));
  }
}

test("selected availability stays bound to the target read during a directory sync", () =>
  withProject(async (root) => withProject(async (external) => {
    dl(root);
    const dir = path.join(root, PROJECT_AGENTS_SUBPATH);
    const file = path.join(dir, "quality.agent.md");
    writeAt(path.join(external, "quality.agent.md"), RENDERED.replace("ls, bash", "unknown"));
    fs.mkdirSync(path.dirname(dir));
    fs.symlinkSync(external, dir, "dir");
    const target = fs.statSync(file, { bigint: true });
    const read = fs.readFileSync;
    let replaced = false;
    fs.readFileSync = (name, ...args) => {
      const bytes = read(name, ...args);
      const opened = typeof name === "number" ? fs.fstatSync(name, { bigint: true }) : null;
      if (opened?.dev === target.dev && opened.ino === target.ino) {
        fs.unlinkSync(dir);
        writeAt(file, RENDERED);
        replaced = true;
      }
      return bytes;
    };
    try {
      assert.deepEqual(await launch(root), { block: false });
      assert.equal(replaced, true);
    } finally {
      fs.readFileSync = read;
    }
  })));

for (const part of ["file", "root"]) {
  test(`a selected render ${part} resolution error refuses before launch`, () =>
    withProject(async (root) => {
      dl(root);
      const file = path.join(root, PROJECT_AGENTS_SUBPATH, "quality.agent.md");
      writeAt(file, RENDERED);
      const realpath = fs.realpathSync.native;
      let starts = 0;
      let resolvingSelected = false;
      fs.realpathSync.native = (name, ...args) => {
        if (name === file) resolvingSelected = true;
        if (part === "file" ? name === file : resolvingSelected && name === root) {
          throw Object.assign(new Error("fixture resolution error"), { code: "EACCES" });
        }
        return realpath(name, ...args);
      };
      try {
        const result = await launch(root, undefined, "subagent", offeredTools, { startChild: () => { starts++; } });
        assert.equal(result.block, true);
        assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md \(unreadable\)/);
        assert.match(result.reason, /provision-worktree\.mjs/);
        assert.equal(starts, 0);
      } finally {
        fs.realpathSync.native = realpath;
      }
    }));
}

test("direct launches reject a raw sibling with a partial closing line", () =>
  withProject(async (root) => {
    dl(root);
    const dir = path.join(root, PROJECT_AGENTS_SUBPATH);
    const sibling = path.join(dir, "quality.agent.md");
    writeAt(path.join(dir, "developer.agent.md"), RENDERED.replace("name: quality", "name: developer"));
    let starts = 0;
    const runtime = { startChild: () => { starts++; } };
    writeAt(sibling, RAW.replace("---\nbody\n", "---partial"));
    for (const agentScope of [undefined, "user"]) {
      const result = await launch(root, { agent: "developer", agentScope }, "subagent", offeredTools, runtime);
      assert.equal(result.block, true);
      assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md \(search, execute\)/);
    }
    assert.equal(starts, 0);
    writeAt(sibling, "---\nname: quality\ntools: read\n---\n");
    assert.deepEqual(await launch(root, { agent: "developer" }, "subagent", offeredTools, runtime), { block: false });
    assert.equal(starts, 1);
  }));

test("other packaged files and custom project agents are not checked for launch availability", () =>
  withProject(async (root) => {
    dl(root);
    writeAt(path.join(root, ".pi", "agents", "quality.agent.md"), RENDERED);
    for (const agent of ["developer", "custom"]) {
      writeAt(path.join(root, ".pi", "agents", `${agent}.agent.md`), RENDERED.replace("ls, bash", "unknown"));
    }
    assert.deepEqual(await launch(root), { block: false });
    assert.deepEqual(await launch(root, { agent: "custom", model: "test/missing" }), { block: false });
  }));

test("fresh workflows ignore unrelated raw packaged files but still check the selected file", () =>
  withProject(async (root) => {
    dl(root);
    const dir = path.join(root, PROJECT_AGENTS_SUBPATH);
    const developer = path.join(dir, "developer.agent.md");
    const quality = path.join(dir, "quality.agent.md");
    const valid = RENDERED.replace("name: quality", "name: developer");
    writeAt(quality, RAW);
    writeAt(developer, valid);
    writeAt(path.join(dir, "custom.agent.md"), RAW);
    let starts = 0;
    const runtime = { getAvailable: () => standardCatalogue, startChild: () => { starts++; } };
    const workflow = (agent) => launch(root, { ...workflowLaunch.input, agent }, "subagent_launch", offeredTools, runtime);
    const direct = await launch(root, { agent: "developer" }, "subagent", offeredTools, runtime);
    assert.match(direct.reason, /^agent_set_not_rendered:.*quality\.agent\.md.*search/);
    assert.match((await workflow("quality")).reason, /^agent_set_not_rendered:.*quality\.agent\.md.*search/);
    assert.equal(starts, 0);
    assert.deepEqual(await workflow("custom"), { block: false });
    assert.deepEqual(await workflow("developer"), { block: false });

    writeAt(developer, valid.replace("ls, bash", "unknown"));
    assert.match((await workflow("developer")).reason, /^unsupported_child_tools:.*developer\.agent\.md.*unknown/);
    writeAt(developer, valid.replace("\n---\n", '\nmodel: "test/missing"\n---\n'));
    assert.match((await workflow("developer")).reason, /^model_not_enabled:.*test\/missing/);
    assert.equal(starts, 2);
    assert.deepEqual(await launch(root, { ...workflowLaunch.input, agent: "quality", resume: "run-1" }, "subagent_launch", offeredTools, runtime), { block: false });
    assert.equal(starts, 3);
  }));

for (const toolName of ["subagent", "subagent_launch"]) {
  for (const [label, content] of [
    ["empty file", ""],
    ["unfinished header", "---\nname: quality\ntools: read\nmodel: test/missing\n"],
    ["partial closing line", "---\nname: quality\ntools: read\n---partial"],
  ]) {
    test(`${toolName}: ${label} refuses the existing selected render before launch`, () =>
      withProject(async (root) => {
        dl(root);
        const file = path.join(root, PROJECT_AGENTS_SUBPATH, "quality.agent.md");
        let starts = 0;
        const input = { ...(toolName === "subagent_launch" ? workflowLaunch.input : {}), agent: "quality" };
        const invoke = () => launch(root, input, toolName, offeredTools, {
          getAvailable: () => assert.fail("inheritance and incomplete renders must not read the catalogue"),
          startChild: () => { starts++; },
        });
        writeAt(file, content);
        const result = await invoke();
        assert.equal(result.block, true);
        assert.match(result.reason, /^agent_set_not_rendered:.*quality\.agent\.md \(unreadable\)/);
        assert.match(result.reason, /provision-worktree\.mjs/);
        assert.equal(starts, 0);

        for (const complete of ["---\nname: quality\ntools: read\n---\nbody\n", "---\r\n---\r\nbody\r\n"]) {
          writeAt(file, complete);
          assert.deepEqual(await invoke(), { block: false });
        }
        fs.rmSync(file);
        assert.deepEqual(await invoke(), { block: false });
        assert.equal(starts, 3);
      }));
  }
}

test("a consumer root with its own raw agents is never blocked", () =>
  withProject(async (root) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "some-consumer" }));
    writeAt(path.join(root, ".pi", "agents", "developer.agent.md"), "---\nname: developer\ntools: read, search, execute\n---\nbody\n");
    writeAt(path.join(root, ".pi", "agents", "my-consumer-agent.agent.md"), RAW);
    for (const toolName of ["subagent", "subagent_launch"]) {
      assert.deepEqual(await launch(root, { agent: "developer" }, toolName), { block: false });
      assert.deepEqual(await launch(root, { agent: "my-consumer-agent" }, toolName), { block: false });
    }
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

test("direct null cwd placeholders fall back to the explicit cwd or the session cwd", () =>
  withProject(async (root) => {
    dl(root);
    const file = path.join(root, ".pi", "agents", "quality.agent.md");
    writeAt(file, RENDERED.replace("ls, bash", "unknown"));
    const decoy = path.join(root, "null");
    dl(decoy);
    writeAt(path.join(decoy, ".pi", "agents", "quality.agent.md"), RENDERED);
    for (const input of [
      { agent: "quality", cwd: "null" },
      { agent: "quality", cwd: "null", options: { cwd: "null" } },
      { agent: "quality", cwd: root, options: { cwd: "null" } },
    ]) {
      assert.match((await launch(root, input)).reason, /^unsupported_child_tools:/);
    }
    assert.deepEqual(await launch(root, { agent: "null", cwd: "null", model: "test/missing" }), { block: false });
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
    const selected = { name: "quality", only: true, check: () => assert.fail("no selected file to check") };
    for (const selection of [undefined, selected]) {
      assert.equal(checkAgentSetRendered(root, src, selection), null);
    }
    const asDir = path.join(root, ".pi", "agents", "quality.agent.md");
    fs.mkdirSync(asDir, { recursive: true });
    for (const selection of [undefined, selected]) {
      const res = checkAgentSetRendered(root, src, selection);
      assert.match(res, /^agent_set_not_rendered/);
      assert.ok(res.includes(`${asDir} (unreadable)`));
    }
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
