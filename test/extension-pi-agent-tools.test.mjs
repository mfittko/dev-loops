import { afterAll, test } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdtemp as mkdtempUntracked, mkdir, writeFile, readFile, readdir, symlink, lstat, access, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  TOOL_NAME_MAP_PI,
  mapAgentToolsForPi,
  renderPiAgent,
  syncPackagedAgents,
  syncProjectAgentsDir,
} from "../extension/sync-packaged-agents.ts";
import extension from "../extension/index.ts";
import { NATIVE_PI_CHILD_MARKER, NATIVE_PI_PARENT_SESSION_MARKER } from "@dev-loops/core/loop/run-context";
import { parseFrontmatter } from "./imported-assets-helpers.mjs";

// Every temp dir this suite creates is removed once the suite ends, pass or fail.
const tempDirs = [];
async function mkdtemp(prefix) {
  const dir = await mkdtempUntracked(prefix);
  tempDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

// #1583 — the harness-neutral tool names that Pi must NOT see in a rendered
// ~/.agents/*.agent.md (they have no Pi builtin equivalent and cause the
// "requested unavailable child tools" failure).
const FORBIDDEN_UNDER_PI = ["search", "execute", "agent", "todo"];

// Hand-authored Pi builtin/tool allowlist — INDEPENDENT of TOOL_NAME_MAP_PI's
// values. The contract assertions below check rendered tools against THIS set, not
// against the map's own output, so a mapped value that is not a real Pi builtin
// (e.g. a bad `review_loop` mapping) is caught rather than passing tautologically.
// These are the Pi-accepted tool names reachable from the canonical agent
// `tools:` vocabulary (builtins + the extension-registered `subagent` and the
// `review_loop` tool declared in this repo's skill `allowed-tools`).
const VALID_PI_TOOLS = new Set(["read", "bash", "grep", "find", "ls", "edit", "write", "subagent", "review_loop"]);

test("TOOL_NAME_MAP_PI mirrors the Claude map's vocabulary to Pi builtins", () => {
  assert.equal(TOOL_NAME_MAP_PI.read, "read");
  assert.deepEqual(TOOL_NAME_MAP_PI.search, ["grep", "find", "ls"]);
  assert.equal(TOOL_NAME_MAP_PI.execute, "bash");
  assert.equal(TOOL_NAME_MAP_PI.bash, "bash");
  assert.equal(TOOL_NAME_MAP_PI.edit, "edit");
  assert.equal(TOOL_NAME_MAP_PI.write, "write");
  assert.equal(TOOL_NAME_MAP_PI.agent, "subagent");
  assert.equal(TOOL_NAME_MAP_PI.subagent, "subagent");
  assert.equal(TOOL_NAME_MAP_PI.todo, null); // dropped — no Pi todo builtin
  assert.equal(TOOL_NAME_MAP_PI.review_loop, "review_loop");
});

test("every TOOL_NAME_MAP_PI value is a valid Pi tool (non-tautological check)", () => {
  // The map's non-null values must all be real Pi-accepted tool names. This is
  // independent of the map itself (VALID_PI_TOOLS is hand-authored), so a bad
  // mapping cannot pass by construction.
  for (const [name, mapped] of Object.entries(TOOL_NAME_MAP_PI)) {
    if (mapped == null) continue; // dropped entries (todo) are intentionally null
    for (const tool of [mapped].flat()) {
      assert.ok(VALID_PI_TOOLS.has(tool), `TOOL_NAME_MAP_PI.${name} -> "${tool}" is not a valid Pi tool`);
    }
  }
});

test("mapAgentToolsForPi dedupes and drops todo, preserving first-seen order", () => {
  // dev-loop agent vocabulary: read, search, execute, bash, agent, todo, subagent
  assert.deepEqual(
    mapAgentToolsForPi(["read", "search", "execute", "bash", "agent", "todo", "subagent"]),
    ["read", "grep", "find", "ls", "bash", "subagent"],
  );
  // developer/docs/fixer/quality/refiner vocabulary: read, search, execute, bash, edit, write
  assert.deepEqual(
    mapAgentToolsForPi(["read", "search", "execute", "bash", "edit", "write"]),
    ["read", "grep", "find", "ls", "bash", "edit", "write"],
  );
  assert.deepEqual(mapAgentToolsForPi(["todo"]), []);
  assert.deepEqual(mapAgentToolsForPi([]), []);
});

test("mapAgentToolsForPi silently drops an unknown tool name (defensive — documented gap)", () => {
  // An unknown harness-neutral name not present in the map is dropped (lookup
  // returns undefined). This is the documented best-effort contract; the
  // canonical-agents completeness test below guards the real set.
  assert.deepEqual(mapAgentToolsForPi(["read", "mystery-tool", "bash"]), ["read", "bash"]);
});

test("renderPiAgent rewrites the tools: line and preserves the body verbatim", () => {
  const raw = `---
name: "dev-loop"
tools: read, search, execute, bash, agent, todo, subagent
maxSubagentDepth: 3
---

You are the dev-loop entrypoint.

<!-- pi-only -->
pi-only prose stays in the body
<!-- /pi-only -->
`;
  const rendered = renderPiAgent(raw);

  // tools line is remapped (deduped, todo dropped)
  const toolsLine = rendered.match(/^tools:\s*(.*)$/m)[1];
  assert.deepEqual(toolsLine.split(/,\s*/), ["read", "grep", "find", "ls", "bash", "subagent"]);
  // forbidden names are absent from the whole rendered doc
  for (const forbidden of FORBIDDEN_UNDER_PI) {
    assert.equal(new RegExp(`\\b${forbidden}\\b`).test(rendered), false, `rendered doc must not leak forbidden tool name: ${forbidden}`);
  }
  // body is preserved verbatim (pi-only blocks are NOT stripped — Pi consumes them)
  assert.ok(rendered.includes("You are the dev-loop entrypoint."));
  assert.ok(rendered.includes("<!-- pi-only -->"));
  assert.ok(rendered.includes("pi-only prose stays in the body"));
  assert.ok(rendered.includes("<!-- /pi-only -->"));
  // other frontmatter fields are preserved
  assert.match(rendered, /name: "dev-loop"/);
  assert.match(rendered, /maxSubagentDepth: 3/);
});

test("renderPiAgent passes review_loop through unchanged", () => {
  const raw = `---
name: "x"
tools: read, review_loop
---

body
`;
  const rendered = renderPiAgent(raw);
  assert.deepEqual(rendered.match(/^tools:\s*(.*)$/m)[1].split(/,\s*/), ["read", "review_loop"]);
  assert.ok(rendered.includes("review_loop"));
});

test("renderPiAgent removes the tools: line when all tools drop (no forbidden-name leak)", () => {
  // A source whose tools: line maps entirely to dropped entries (e.g. only `todo`)
  // must NOT return raw — that would leave the forbidden name in the rendered
  // allowlist and re-trigger the exact failure this PR fixes (#1583).
  const raw = `---
name: "x"
tools: todo
---

body
`;
  const rendered = renderPiAgent(raw);
  // No tools: line in the rendered output
  assert.equal(/^tools:/m.test(rendered), false, "tools: line must be removed when all tools drop");
  // The forbidden name must not appear anywhere in the rendered doc
  assert.equal(rendered.includes("todo"), false, "rendered doc must not leak the dropped tool name");
  // Body and other frontmatter are preserved
  assert.match(rendered, /name: "x"/);
  assert.ok(rendered.includes("body"));
});

test("renderPiAgent returns a frontmatter-less source unchanged (defensive)", () => {
  // The existing extension-command-contract test syncs a bare "developer\n" file.
  const bare = "developer\n";
  assert.equal(renderPiAgent(bare), bare);
});

test("renderPiAgent returns a frontmatter source with no tools: line unchanged (defensive)", () => {
  const raw = `---
name: "x"
---

body
`;
  assert.equal(renderPiAgent(raw), raw);
});

test("syncPackagedAgents renders only Pi-valid tool names from the canonical agents", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-agent-tools-"));
  const sourceRoot = path.join(tempDir, "source");
  const targetRoot = path.join(tempDir, "target");

  await mkdir(sourceRoot, { recursive: true });
  // Representative of the two real canonical tool vocabularies.
  await writeFile(
    path.join(sourceRoot, "dev-loop.agent.md"),
    `---
name: "dev-loop"
tools: read, search, execute, bash, agent, todo, subagent
---

dev-loop body
`,
  );
  await writeFile(
    path.join(sourceRoot, "developer.agent.md"),
    `---
name: "developer"
tools: read, search, execute, bash, edit, write
---

developer body
`,
  );
  // Non-agent file must be ignored.
  await writeFile(path.join(sourceRoot, "ignore.txt"), "ignore\n");

  await syncPackagedAgents({ sourceRoot, targetRoot });

  const rendered = await readdir(targetRoot);
  assert.deepEqual(rendered.sort(), ["dev-loop.agent.md", "developer.agent.md"]);

  for (const file of rendered) {
    const content = await readFile(path.join(targetRoot, file), "utf8");
    const toolsLine = content.match(/^tools:\s*(.*)$/m);
    assert.ok(toolsLine, `${file} must have a rendered tools: line`);
    const tools = toolsLine[1].split(/[\s,]+/).filter(Boolean);
    for (const tool of tools) {
      assert.ok(
        VALID_PI_TOOLS.has(tool),
        `${file} rendered tool must be a valid Pi builtin: ${tool}`,
      );
      assert.equal(
        FORBIDDEN_UNDER_PI.includes(tool),
        false,
        `${file} must not list a forbidden tool under Pi: ${tool}`,
      );
    }
  }
});

test("syncPackagedAgents renders the real canonical agents/ set with only Pi builtins", async () => {
  // Exercise the real committed agents/*.agent.md through the sync seam so the
  // contract guards future agent additions against introducing non-Pi tool names.
  const canonicalSource = new URL("../agents/", import.meta.url);
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-agent-canonical-"));

  await syncPackagedAgents({ sourceRoot: fileURLToPath(canonicalSource), targetRoot });

  const files = (await readdir(targetRoot)).filter((f) => f.endsWith(".agent.md"));
  assert.ok(files.length >= 7, `expected the canonical agent set, got ${files.length}`);

  for (const file of files) {
    const content = await readFile(path.join(targetRoot, file), "utf8");
    const toolsLine = content.match(/^tools:\s*(.*)$/m);
    assert.ok(toolsLine, `${file} must have a rendered tools: line`);
    const tools = toolsLine[1].split(/[\s,]+/).filter(Boolean);
    assert.ok(tools.length > 0, `${file} must render at least one Pi builtin tool`);
    for (const tool of tools) {
      assert.ok(
        VALID_PI_TOOLS.has(tool),
        `${file} rendered tool must be a valid Pi builtin: ${tool}`,
      );
      assert.equal(
        FORBIDDEN_UNDER_PI.includes(tool),
        false,
        `${file} must not list a forbidden tool under Pi: ${tool}`,
      );
    }
    // The rendered tools line must stay a pi-safe comma-token scalar (#1111).
    assert.match(toolsLine[0], /^tools:\s*[a-z][\w-]*(,\s*[a-z][\w-]*)*$/);
  }
});

test("syncPackagedAgents preserves every mappable source tool in the canonical set (completeness)", async () => {
  // Guard against a future canonical agent introducing a harness-neutral tool name
  // MISSING from TOOL_NAME_MAP_PI: such a name would be silently dropped with no
  // validity-test failure. This asserts every source `tools:` name either survives
  // in the rendered output (mapped) or is the explicitly-dropped `todo`.
  const canonicalSource = new URL("../agents/", import.meta.url);
  const targetRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-agent-completeness-"));
  await syncPackagedAgents({ sourceRoot: fileURLToPath(canonicalSource), targetRoot });

  const files = (await readdir(targetRoot)).filter((f) => f.endsWith(".agent.md"));
  for (const file of files) {
    const source = await readFile(fileURLToPath(new URL(`../agents/${file}`, import.meta.url)), "utf8");
    const rendered = await readFile(path.join(targetRoot, file), "utf8");
    const sourceTools = (source.match(/^tools:\s*(.*)$/m)?.[1] ?? "").split(/[\s,]+/).filter(Boolean);
    const renderedTools = (rendered.match(/^tools:\s*(.*)$/m)?.[1] ?? "").split(/[\s,]+/).filter(Boolean);
    for (const srcTool of sourceTools) {
      if (srcTool === "todo") continue; // explicitly dropped — no Pi todo builtin
      const mapped = TOOL_NAME_MAP_PI[srcTool];
      assert.ok(mapped != null, `agents/${file} declares "${srcTool}" which is MISSING from TOOL_NAME_MAP_PI — would be silently dropped`);
      for (const tool of [mapped].flat()) assert.ok(renderedTools.includes(tool), `agents/${file} source tool "${srcTool}" -> "${tool}" did not survive in the rendered output`);
    }
  }
});

// #2854: Pi dispatches source frontmatter under a strict allowlist; execute is
// unavailable. Claude parity is proven by the generator contract (#1086).
test("#2854 dev-loop source keeps bash, drops execute and retains #1604 agent/todo and edit/write guards", async () => {
  const raw = await readFile(fileURLToPath(new URL("../agents/dev-loop.agent.md", import.meta.url)), "utf8");
  const toolsLine = raw.match(/^tools:\s*(.*)$/m);
  assert.ok(toolsLine, "dev-loop.agent.md must declare a tools: line");
  const tools = toolsLine[1].split(/[\s,]+/).filter(Boolean);
  assert.equal(tools.includes("agent"), false, "dev-loop source must not declare redundant `agent` (subagent covers it)");
  assert.equal(tools.includes("todo"), false, "dev-loop source must not declare `todo` (no Pi builtin)");
  assert.ok(tools.includes("edit"), "dev-loop source must declare `edit` (conductor mutates under Pi)");
  assert.ok(tools.includes("write"), "dev-loop source must declare `write` (conductor mutates under Pi)");
  assert.ok(tools.includes("search"), "dev-loop source keeps neutral `search`");
  assert.ok(tools.includes("bash"), "dev-loop source keeps `bash` (Claude maps to Bash)");
  assert.equal(tools.includes("execute"), false, "dev-loop source must not request unavailable `execute` (#2854)");
  assert.ok(tools.includes("subagent"), "dev-loop source keeps `subagent`");
});

test("#1604 dev-loop source renders to a Pi-valid conductor toolset (read, bash, edit, write, subagent)", () => {
  const raw = `---
name: "dev-loop"
tools: read, search, execute, bash, edit, write, subagent
---

body
`;
  const rendered = renderPiAgent(raw);
  const toolsLine = rendered.match(/^tools:\s*(.*)$/m)[1];
  assert.deepEqual(toolsLine.split(/,\s*/), ["read", "grep", "find", "ls", "bash", "edit", "write", "subagent"]);
  for (const forbidden of FORBIDDEN_UNDER_PI) {
    assert.equal(new RegExp(`\\b${forbidden}\\b`).test(rendered), false, `rendered dev-loop must not leak ${forbidden}`);
  }
});

test("#2854 role-agent sources keep search/bash without execute (no Claude regression — #1086)", async () => {
  // Pi dispatches source frontmatter verbatim under a strict allowlist, so an
  // unavailable execute token fails launch. Raw-source `search` stays rejected
  // under Pi; .pi/agents is rendered at provision time (#2865) and the preflight refuses raw tokens.
  // Retain search and bash: the Claude generator maps them to Grep/Glob and Bash.
  // agent-tools-contract.test.mjs proves that generated capability parity.
  const roleAgents = ["fixer", "developer", "docs", "quality", "refiner", "review"];
  for (const name of roleAgents) {
    const raw = await readFile(fileURLToPath(new URL(`../agents/${name}.agent.md`, import.meta.url)), "utf8");
    const tools = (raw.match(/^tools:\s*(.*)$/m)?.[1] ?? "").split(/[\s,]+/).filter(Boolean);
    assert.ok(tools.includes("search"), `agents/${name}.agent.md must keep neutral \`search\` (Claude maps to Grep+Glob)`);
    assert.ok(tools.includes("bash"), `agents/${name}.agent.md must keep \`bash\` (Claude maps to Bash)`);
    assert.equal(tools.includes("execute"), false, `agents/${name}.agent.md must not request unavailable \`execute\` (#2854)`);
    assert.equal(tools.includes("agent"), false, `role agent ${name} must not declare \`agent\``);
    assert.equal(tools.includes("todo"), false, `role agent ${name} must not declare \`todo\``);
  }
});

// The review agent declares neutral `search` like every other role: Claude maps it to Grep+Glob,
// and .pi/agents is rendered at provision time so Pi sees only builtins.
test("review agent source declares search without execute and renders to Pi builtins only", async () => {
  const raw = await readFile(fileURLToPath(new URL("../agents/review.agent.md", import.meta.url)), "utf8");
  const tools = (raw.match(/^tools:\s*(.*)$/m)?.[1] ?? "").split(/[\s,]+/).filter(Boolean);
  assert.ok(tools.includes("search"), "review agent must declare neutral `search`");
  assert.equal(tools.includes("execute"), false, "review agent must not declare `execute`");
  const rendered = renderPiAgent(raw).match(/^tools:\s*(.*)$/m)[1];
  assert.deepEqual(rendered.split(/,\s*/), ["read", "grep", "find", "ls", "bash", "edit", "write"]);
});

// Project-local sync replaces source symlinks without mutating neutral templates.

test("#1606 syncPackagedAgents replaces a .pi/agents symlink with a real dir of Pi-valid copies (source untouched)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-project-symlink-"));
  const sourceRoot = path.join(tempDir, "source");
  const targetRoot = path.join(tempDir, "global-agents");
  const projectRoot = path.join(tempDir, "project");
  const projectAgentsDir = path.join(projectRoot, ".pi", "agents");

  await mkdir(sourceRoot, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await mkdir(path.join(projectRoot, ".pi"), { recursive: true });
  const neutralSource = `---
name: "fixer"
tools: read, search, execute, bash, edit, write
---

fixer body
`;
  await writeFile(path.join(sourceRoot, "fixer.agent.md"), neutralSource);
  await symlink(path.resolve(tempDir, "source"), projectAgentsDir, "dir");

  await syncPackagedAgents({ sourceRoot, targetRoot, projectRoot });

  const stat = await lstat(projectAgentsDir);
  assert.equal(stat.isSymbolicLink(), false, ".pi/agents must no longer be a symlink after sync");
  assert.ok(stat.isDirectory(), ".pi/agents must be a real directory after sync");

  const rendered = await readFile(path.join(projectAgentsDir, "fixer.agent.md"), "utf8");
  const toolsLine = rendered.match(/^tools:\s*(.*)$/m);
  assert.ok(toolsLine, "rendered fixer must have a tools: line");
  const tools = toolsLine[1].split(/[\s,]+/).filter(Boolean);
  assert.deepEqual(tools, ["read", "grep", "find", "ls", "bash", "edit", "write"]);
  for (const forbidden of FORBIDDEN_UNDER_PI) {
    assert.equal(
      new RegExp(`\\b${forbidden}\\b`).test(rendered),
      false,
      `project-local fixer must not leak forbidden tool name: ${forbidden}`,
    );
  }

  const sourceAfter = await readFile(path.join(sourceRoot, "fixer.agent.md"), "utf8");
  assert.equal(sourceAfter, neutralSource, "neutral source must remain untouched (no write-through)");
  assert.ok(sourceAfter.includes("search"), "source must keep neutral `search`");
  assert.ok(sourceAfter.includes("execute"), "source must keep neutral `execute`");
});

test("#1606 syncPackagedAgents refreshes a real (non-symlink) .pi/agents dir in place", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-project-realdir-"));
  const sourceRoot = path.join(tempDir, "source");
  const targetRoot = path.join(tempDir, "global-agents");
  const projectRoot = path.join(tempDir, "project");
  const projectAgentsDir = path.join(projectRoot, ".pi", "agents");

  await mkdir(sourceRoot, { recursive: true });
  await mkdir(projectAgentsDir, { recursive: true });
  await writeFile(
    path.join(sourceRoot, "fixer.agent.md"),
    `---
name: "fixer"
tools: read, search, execute, bash, edit, write
---

fixer body
`,
  );
  await writeFile(
    path.join(projectAgentsDir, "fixer.agent.md"),
    `---
name: "fixer"
tools: read, search, execute
---

stale
`,
  );

  await syncPackagedAgents({ sourceRoot, targetRoot, projectRoot });

  const rendered = await readFile(path.join(projectAgentsDir, "fixer.agent.md"), "utf8");
  const tools = rendered.match(/^tools:\s*(.*)$/m)[1].split(/[\s,]+/).filter(Boolean);
  assert.deepEqual(tools, ["read", "grep", "find", "ls", "bash", "edit", "write"]);
  for (const forbidden of FORBIDDEN_UNDER_PI) {
    assert.equal(rendered.includes(forbidden), false, `refreshed fixer must not leak ${forbidden}`);
  }
});

test("#1606 syncPackagedAgents is a no-op for project-local when .pi/agents is absent (consumer repos unaffected)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-project-absent-"));
  const sourceRoot = path.join(tempDir, "source");
  const targetRoot = path.join(tempDir, "global-agents");
  const projectRoot = path.join(tempDir, "project");

  await mkdir(sourceRoot, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await writeFile(
    path.join(sourceRoot, "fixer.agent.md"),
    `---
name: "fixer"
tools: read, search, execute, bash, edit, write
---

fixer body
`,
  );

  await syncPackagedAgents({ sourceRoot, targetRoot, projectRoot });

  await access(path.join(targetRoot, "fixer.agent.md"));
  await assert.rejects(
    lstat(path.join(projectRoot, ".pi", "agents")),
    "project-local .pi/agents must not be created when absent",
  );
});

test("#1607 Copilot: a write failure leaves the .pi/agents symlink intact (atomic swap, no unlink-before-prepare)", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-project-robustness-"));
  const projectRoot = path.join(tempDir, "project");
  const projectAgentsDir = path.join(projectRoot, ".pi", "agents");
  await mkdir(path.join(projectRoot, ".pi"), { recursive: true });
  const sourceRoot = path.join(tempDir, "source-file");
  await writeFile(sourceRoot, "not a directory\n");
  await symlink(path.join(tempDir, "dummy"), projectAgentsDir, "dir");

  assert.throws(() => syncProjectAgentsDir(projectRoot, sourceRoot));

  const stat = await lstat(projectAgentsDir);
  assert.equal(stat.isSymbolicLink(), true, ".pi/agents symlink must remain after a write failure");
  const piDir = path.join(projectRoot, ".pi");
  const leftovers = (await readdir(piDir)).filter((f) => f.startsWith(".pi-agents.tmp-"));
  assert.deepEqual(leftovers, [], "no temp directory must leak after a write failure");
});

test("project-agent sync tolerates the symlink disappearing before replacement", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-pi-project-race-"));
  const sourceRoot = path.join(tempDir, "source");
  const projectRoot = path.join(tempDir, "project");
  const agentsDir = path.join(projectRoot, ".pi", "agents");
  await mkdir(sourceRoot, { recursive: true });
  await mkdir(path.dirname(agentsDir), { recursive: true });
  await writeFile(path.join(sourceRoot, "fixer.agent.md"), "fixer\n");
  await symlink(sourceRoot, agentsDir, "dir");
  const lstatSync = fs.lstatSync;
  fs.lstatSync = (target) => {
    const stat = lstatSync(target);
    if (target === agentsDir) fs.unlinkSync(target);
    return stat;
  };
  try { syncProjectAgentsDir(projectRoot, sourceRoot); }
  finally { fs.lstatSync = lstatSync; }
  assert.equal((await lstat(agentsDir)).isDirectory(), true);
});

// #2455: pi-subagents' shipped ceilings do not fit the mandated gate workflow. A dev-loop drive
// descends main session -> dev-loop -> fresh-context gate coordinator -> reviewers, so the
// top-level process needs `maxSubagentDepth` 3; below it the gate round cannot fan out and the
// launch is refused before the run starts. The per-agent run budget is frontmatter `timeoutMs`.
const DEV_LOOP_LAUNCH = { agent: "dev-loop", task: "1650" };
/** pi-subagents' per-child system-prompt tag: caller-local evidence that this session is a subagent child. */
const CHILD_AGENT_PROMPT = '<active_agent name="developer"/>';
const DEPTH_ENV_KEYS = [
  "HOME",
  "PI_CODING_AGENT_DIR",
  "PI_SUBAGENT_MAX_DEPTH",
  NATIVE_PI_CHILD_MARKER,
  NATIVE_PI_PARENT_SESSION_MARKER,
];

/** The extension's `tool_call` handler, as Pi registers it. */
function subagentToolCall() {
  const events = new Map();
  extension({ on: (e, h) => events.set(e, h), registerCommand() {}, exec: async () => ({ code: 0 }) });
  return events.get("tool_call");
}

/** Run `fn` with the Pi-runtime env keys cleared, then set from `overrides` (undefined keeps a key unset). */
async function withPiEnv(overrides, fn) {
  const saved = new Map(DEPTH_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of DEPTH_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) process.env[key] = value;
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const launchSubagent = (cwd, input = DEV_LOOP_LAUNCH, sessionId, systemPrompt) =>
  subagentToolCall()(
    { toolName: "subagent", input },
    {
      cwd,
      ...(sessionId === undefined ? {} : { sessionManager: { getSessionId: () => sessionId } }),
      ...(systemPrompt === undefined ? {} : { getSystemPrompt: () => systemPrompt }),
    },
  );

const depthConfigPath = (agentDir) => path.join(agentDir, "extensions", "subagent", "config.json");

async function writeSubagentConfig(agentDir, config) {
  const configPath = depthConfigPath(agentDir);
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, typeof config === "string" ? config : JSON.stringify(config));
  return configPath;
}

/**
 * A depth refusal carries its identity prefix and names the recovery for both knobs with the
 * environment in charge (set the env value, else unset it and set the config file), the config
 * path, 3, the ceiling and the restart.
 */
function assertDepthRefusal(res, configPath, ceiling) {
  assert.equal(res.block, true);
  assert.match(res.reason, /^subagent_depth_insufficient/);
  for (const needle of [
    "maxSubagentDepth",
    configPath,
    "set PI_SUBAGENT_MAX_DEPTH=3",
    "or unset PI_SUBAGENT_MAX_DEPTH",
    '"maxSubagentDepth": 3',
    "depth 3",
    `ceiling is ${ceiling}`,
    "no two-level fallback",
  ]) {
    assert.ok(res.reason.includes(needle), `refusal must name ${needle}: ${res.reason}`);
  }
  assert.match(res.reason, /restart pi/);
}

test("#2455 only the dev-loop and gate-coordinator agents declare a per-agent timeoutMs budget", async () => {
  const agentsDir = fileURLToPath(new URL("../agents/", import.meta.url));
  const budgets = {};
  for (const file of (await readdir(agentsDir)).filter((f) => f.endsWith(".agent.md")).sort()) {
    const meta = parseFrontmatter(await readFile(path.join(agentsDir, file), "utf8"));
    if (meta.timeoutMs !== undefined) budgets[file] = meta.timeoutMs;
  }
  assert.deepEqual(budgets, { "dev-loop.agent.md": "10800000", "gate-coordinator.agent.md": "4500000" });
});

test("#2455 renderPiAgent keeps both per-agent timeoutMs budgets", async () => {
  const agentsDir = fileURLToPath(new URL("../agents/", import.meta.url));
  for (const [file, value] of [
    ["dev-loop.agent.md", "10800000"],
    ["gate-coordinator.agent.md", "4500000"],
  ]) {
    const rendered = renderPiAgent(await readFile(path.join(agentsDir, file), "utf8"));
    assert.equal(parseFrontmatter(rendered).timeoutMs, value, `${file} loses its timeoutMs in the Pi render`);
  }
});

test("#2455 a dev-loop launch is refused at the default ceiling of 2, naming both knobs, 3 and the pi restart", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-home-"));
  await withPiEnv({ HOME: home }, async () => {
    assertDepthRefusal(await launchSubagent(home), depthConfigPath(path.join(home, ".pi", "agent")), 2);
  });
});

test("#2455 PI_SUBAGENT_MAX_DEPTH below 3 refuses a dev-loop launch", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-env-"));
  await withPiEnv({ HOME: home, PI_SUBAGENT_MAX_DEPTH: "2" }, async () => {
    assertDepthRefusal(await launchSubagent(home), depthConfigPath(path.join(home, ".pi", "agent")), 2);
  });
});

// pi-subagents' normalizeNonNegativeInteger (src/shared/types.js in the installed pi-subagents bundle)
// maps "" and "  " to 0 (Number("") === 0, a non-negative integer), so a blank PI_SUBAGENT_MAX_DEPTH is
// a ceiling of 0 and never falls through to the config file; the hook mirrors that parse and refuses.
test("#2455 a blank PI_SUBAGENT_MAX_DEPTH is the ceiling 0 that normalizeNonNegativeInteger parses", async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-blank-"));
  const configPath = await writeSubagentConfig(agentDir, { maxSubagentDepth: 3 });
  for (const blank of ["", "   "]) {
    await withPiEnv({ HOME: agentDir, PI_CODING_AGENT_DIR: agentDir, PI_SUBAGENT_MAX_DEPTH: blank }, async () => {
      assertDepthRefusal(await launchSubagent(agentDir), configPath, 0);
    });
  }
});

test("#2455 the environment knob outranks the config file and ignores an unparseable value", async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-precedence-"));
  const env = { HOME: agentDir, PI_CODING_AGENT_DIR: agentDir };
  await writeSubagentConfig(agentDir, { maxSubagentDepth: 2 });
  await withPiEnv({ ...env, PI_SUBAGENT_MAX_DEPTH: "3" }, async () => {
    assert.deepEqual(await launchSubagent(agentDir), { block: false });
  });
  // The file allows 3, so a fallback that never read it would compute the default 2 and refuse.
  await writeSubagentConfig(agentDir, { maxSubagentDepth: 3 });
  await withPiEnv({ ...env, PI_SUBAGENT_MAX_DEPTH: "not-a-depth" }, async () => {
    assert.deepEqual(await launchSubagent(agentDir), { block: false }, "an unparseable env value falls back to the config file's 3");
  });
});

test("#2455 maxSubagentDepth 3 in the config under PI_CODING_AGENT_DIR lets a dev-loop launch proceed", async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-config-"));
  await writeSubagentConfig(agentDir, { maxSubagentDepth: 3 });
  await withPiEnv({ HOME: path.join(agentDir, "home"), PI_CODING_AGENT_DIR: agentDir }, async () => {
    assert.deepEqual(await launchSubagent(agentDir), { block: false });
  });
});

test("#2455 the config path follows PI_CODING_AGENT_DIR, including its tilde forms", async () => {
  for (const [configured, relativeConfig] of [
    ["~", path.join("extensions", "subagent", "config.json")],
    ["~/custom", path.join("custom", "extensions", "subagent", "config.json")],
    ["~\\win", path.join("win", "extensions", "subagent", "config.json")],
  ]) {
    // A fresh home per form, so only that form's expected config can allow the launch.
    const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-tilde-"));
    const configPath = path.join(home, relativeConfig);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ maxSubagentDepth: 3 }));
    await withPiEnv({ HOME: home, PI_CODING_AGENT_DIR: configured }, async () => {
      assert.deepEqual(await launchSubagent(home), { block: false }, `PI_CODING_AGENT_DIR=${configured} must resolve ${configPath}`);
    });
  }
});

test("#2455 PI_CODING_AGENT_DIR forms pi-subagents leaves literal stay literal", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-literal-"));
  // The env ceiling pins the refusal, so the hook reports the literal path without reading a
  // relative config file resolved against the test runner's working directory.
  for (const configured of ["~other/agent", path.join("dev-loops-literal-agent-dir", "agent")]) {
    await withPiEnv({ HOME: home, PI_CODING_AGENT_DIR: configured, PI_SUBAGENT_MAX_DEPTH: "2" }, async () => {
      assertDepthRefusal(await launchSubagent(home), depthConfigPath(configured), 2);
    });
  }
});

test("#2455 a malformed subagent config falls back to the ceiling of 2", async () => {
  const agentDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-malformed-"));
  const configPath = depthConfigPath(agentDir);
  for (const config of ["not json", { maxSubagentDepth: "many" }, { maxSubagentDepth: -1 }, [3]]) {
    await writeSubagentConfig(agentDir, config);
    await withPiEnv({ HOME: agentDir, PI_CODING_AGENT_DIR: agentDir }, async () => {
      assertDepthRefusal(await launchSubagent(agentDir), configPath, 2);
    });
  }
});

test("#2455 an unreadable subagent config (ENOENT, EISDIR, ELOOP, EACCES) falls back to the ceiling of 2", async () => {
  const unreadable = [];

  const missing = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-enoent-"));
  unreadable.push([missing, depthConfigPath(missing)]);

  const directory = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-eisdir-"));
  await mkdir(depthConfigPath(directory), { recursive: true });
  unreadable.push([directory, depthConfigPath(directory)]);

  const loop = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-eloop-"));
  await mkdir(path.dirname(depthConfigPath(loop)), { recursive: true });
  await symlink(depthConfigPath(loop), depthConfigPath(loop));
  unreadable.push([loop, depthConfigPath(loop)]);

  if (process.getuid?.() !== 0) {
    const denied = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-eacces-"));
    const configPath = await writeSubagentConfig(denied, { maxSubagentDepth: 3 });
    await chmod(configPath, 0o000);
    unreadable.push([denied, configPath]);
  }

  for (const [agentDir, configPath] of unreadable) {
    await withPiEnv({ HOME: agentDir, PI_CODING_AGENT_DIR: agentDir }, async () => {
      assertDepthRefusal(await launchSubagent(agentDir), configPath, 2);
    });
  }
});

// pi-subagents sets PI_SUBAGENT_CHILD in-process, so the flag is shared by every session in the
// process, and a nested child's parent-session marker names the intermediate session, not the
// top-level one. Only a child session is exempt, and the exemption needs caller-local evidence:
// the marker pair, a non-blank calling session id differing from the recorded parent, and the
// `active_agent` tag pi-subagents writes into the calling session's own system prompt.
test("#2455 a tagged native async child session is never depth-refused", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-child-"));
  const env = { HOME: home, [NATIVE_PI_CHILD_MARKER]: "1", [NATIVE_PI_PARENT_SESSION_MARKER]: "parent-1" };
  await withPiEnv(env, async () => {
    assert.deepEqual(await launchSubagent(home, DEV_LOOP_LAUNCH, "child-1", CHILD_AGENT_PROMPT), { block: false });
  });
});

test("#2455 one nested-child marker pair exempts only the tagged child, not an untagged top-level session", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-nested-"));
  const configPath = depthConfigPath(path.join(home, ".pi", "agent"));
  const env = {
    HOME: home,
    [NATIVE_PI_CHILD_MARKER]: "1",
    [NATIVE_PI_PARENT_SESSION_MARKER]: "A",
    PI_SUBAGENT_MAX_DEPTH: "2",
  };
  await withPiEnv(env, async () => {
    // The top-level session differs from the intermediate parent marker but carries no tag.
    assertDepthRefusal(await launchSubagent(home, DEV_LOOP_LAUNCH, "M", ""), configPath, 2);
    assert.deepEqual(await launchSubagent(home, DEV_LOOP_LAUNCH, "B", CHILD_AGENT_PROMPT), { block: false });
  });
});

test("#2455 the shared child marker alone never exempts a session from the depth preflight", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-not-child-"));
  const configPath = depthConfigPath(path.join(home, ".pi", "agent"));
  const childEnv = { HOME: home, [NATIVE_PI_CHILD_MARKER]: "1" };
  const pairEnv = { ...childEnv, [NATIVE_PI_PARENT_SESSION_MARKER]: "parent-1" };
  for (const [env, sessionId, systemPrompt] of [
    [childEnv, undefined], // lone child flag
    [childEnv, "child-1"], // child flag without a parent session
    [childEnv, "child-1", CHILD_AGENT_PROMPT], // tagged session without a parent session
    [pairEnv, "parent-1", CHILD_AGENT_PROMPT], // calling session is the recorded parent
    [pairEnv, undefined, CHILD_AGENT_PROMPT], // no calling session id
    [{ ...childEnv, [NATIVE_PI_PARENT_SESSION_MARKER]: "  " }, "child-1", CHILD_AGENT_PROMPT], // blank parent session
    [pairEnv, "child-1"], // differs from the recorded parent but carries no active_agent tag
    [pairEnv, "child-1", '<active_agent name=""/>'], // blank tag name is no child evidence
  ]) {
    await withPiEnv(env, async () => {
      assertDepthRefusal(await launchSubagent(home, DEV_LOOP_LAUNCH, sessionId, systemPrompt), configPath, 2);
    });
  }
});

test("#2455 the bare, namespaced or padded dev-loop agent name is still depth-refused", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-agent-name-"));
  await withPiEnv({ HOME: home }, async () => {
    for (const agent of ["dev-loop", "dev-loops:dev-loop", " dev-loop ", "dev-loops:dev-loop "]) {
      assertDepthRefusal(await launchSubagent(home, { agent, task: "x" }), depthConfigPath(path.join(home, ".pi", "agent")), 2);
    }
  });
});

test("#2455 the depth preflight never refuses another agent or another plugin's dev-loop", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dev-loops-depth-other-agent-"));
  await withPiEnv({ HOME: home }, async () => {
    for (const agent of ["another-plugin:dev-loop", "gate-coordinator", "quality", "review", "developer", "fixer", "dev-loops:gate-coordinator", " gate-coordinator "]) {
      assert.deepEqual(await launchSubagent(home, { agent, task: "x" }), { block: false }, `${agent} must not be depth-refused`);
    }
    assert.deepEqual(await launchSubagent(home, { task: "x" }), { block: false });
  });
});

test("renderPiAgent keeps a nested experimental map verbatim while rewriting tools", () => {
  const raw = `---
name: "x"
tools: read, search
experimental:
  cacheTtl: 1h
---

body
`;
  const rendered = renderPiAgent(raw);
  assert.match(rendered, /\nexperimental:\n  cacheTtl: 1h\n---\n/);
  assert.equal(rendered.match(/^tools:\s*(.*)$/m)[1], "read, grep, find, ls");
});
