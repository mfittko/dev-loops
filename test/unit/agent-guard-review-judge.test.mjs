import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { withTempDir } from "../_helpers.mjs";

const GUARD = path.resolve(import.meta.dirname, "../../.claude/hooks/pre-tool-use-agent-guard.mjs");
const ID = "j1790000000000-abcdef12";
const POINTER = `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${ID}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;

const spawnGuard = (cwd, payload) => {
  const r = spawnSync("node", [GUARD], { cwd, encoding: "utf8", env: { ...process.env, DEVLOOPS_AGENT_OVERRIDES: undefined }, input: JSON.stringify(payload) });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : { permissionDecision: "allow" };
};
const runGuard = (cwd, agentType, prompt) => spawnGuard(cwd, { agent_type: agentType, cwd, tool_input: { subagent_type: "dev-loops:judge", prompt } });

async function checkout(dir, gate) {
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  const index = path.join(dir, "tmp", "work-order-executions");
  await mkdir(index, { recursive: true });
  await writeFile(path.join(index, `${ID}.json`), JSON.stringify({ executionIdentity: ID, workOrderRef: `judge:o/r#7:${gate}:abc123:${ID}`, workOrderDigest: "d" }));
}

test("#3199: dev-loop may dispatch the indexed review-gate judge pointer, with trailing whitespace", async () => {
  await withTempDir(async (dir) => {
    await checkout(dir, "review");
    assert.equal(runGuard(dir, "dev-loops:dev-loop", POINTER).permissionDecision, "allow");
    assert.equal(runGuard(dir, "dev-loops:dev-loop", `${POINTER}\n`).permissionDecision, "allow");
  });
});

test("#3199: dev-loop judge dispatch resolving to a lifecycle gate stays denied with a diagnostic", async () => {
  await withTempDir(async (dir) => {
    await checkout(dir, "draft_gate");
    const d = runGuard(dir, "dev-loops:dev-loop", POINTER);
    assert.equal(d.permissionDecision, "deny");
    assert.match(d.permissionDecisionReason, /^GATE_COORDINATOR_REQUIRED.*resolved to gate draft_gate/);
  });
});

const rooted = (root, id) => `Run \`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${id}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
const REVIEW_ID = "r1790000000000-abcdef12-u3";

test("a rooted pointer: a gate-coordinator review dispatch is allowed for a safe root and denied for an unsafe one", async () => {
  await withTempDir(async (dir) => {
    const review = (root) => spawnGuard(dir, { agent_type: "gate-coordinator", cwd: dir, tool_input: { subagent_type: "review", prompt: rooted(root, REVIEW_ID) } });
    assert.equal(review(dir).permissionDecision, "allow");
    const d = review(`${dir}/a b`);
    assert.equal(d.permissionDecision, "deny");
    assert.match(d.permissionDecisionReason, /^GATE_DISPATCH_NOT_VERBATIM/);
  });
});

test("a pointer with a relative root or a root with a .. segment is not a sanctioned pointer", async () => {
  await withTempDir(async (dir) => {
    const review = (root) => spawnGuard(dir, { agent_type: "gate-coordinator", cwd: dir, tool_input: { subagent_type: "review", prompt: rooted(root, REVIEW_ID) } });
    for (const root of ["tmp/x", `${dir}/../x`]) {
      const d = review(root);
      assert.equal(d.permissionDecision, "deny", root);
      assert.match(d.permissionDecisionReason, /^GATE_DISPATCH_NOT_VERBATIM/);
    }
  });
});

test("a rooted judge pointer resolves its ref through the index under the root, never the session's checkouts", async () => {
  await withTempDir(async (sessionDir) => {
    await withTempDir(async (rootDir) => {
      await checkout(sessionDir, "review");
      assert.equal(runGuard(sessionDir, "dev-loops:dev-loop", rooted(rootDir, ID)).permissionDecision, "deny", "the root holds no entry");
      await checkout(rootDir, "review");
      assert.equal(runGuard(sessionDir, "dev-loops:dev-loop", rooted(rootDir, ID)).permissionDecision, "allow");
    });
  });
});

test("the main session may not dispatch a review short pointer through the Agent|Task matcher", async () => {
  // The hook never reads `tool_name`, so the Task path is real only through the matcher registration.
  for (const file of [".claude/hooks/hooks.json", ".claude/settings.json"]) {
    const { hooks } = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../..", file), "utf8"));
    const entry = hooks.PreToolUse.find((e) => e.matcher === "Agent|Task");
    assert.ok(entry, file);
    assert.match(entry.hooks[0].command, /pre-tool-use-agent-guard\.mjs/, file);
  }
  const reviewPointer = "Run `dev-loops-run scripts/github/pull-work-order.mjs r1790000000000-abcdef12-u3`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.";
  await withTempDir(async (dir) => {
    for (const toolName of ["Agent", "Task"]) {
      const d = spawnGuard(dir, { tool_name: toolName, cwd: dir, tool_input: { subagent_type: "dev-loops:review", prompt: reviewPointer } });
      assert.equal(d.permissionDecision, "deny", toolName);
      assert.match(d.permissionDecisionReason, /^GATE_COORDINATOR_REQUIRED/, toolName);
      assert.ok(d.permissionDecisionReason.includes("`loop startup --pr <n> --review`"), toolName);
    }
  });
});

test("#3645: a main-session fixer dispatch needs an emitted fixer pointer", async () => {
  const fixerPointer = "Run `dev-loops-run scripts/github/pull-work-order.mjs f1790000000000-abcdef12`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.";
  await withTempDir(async (dir) => {
    const dispatch = (agentType, subagentType, prompt) => spawnGuard(dir, { agent_type: agentType, cwd: dir, tool_input: { subagent_type: subagentType, prompt } });
    for (const type of ["fixer", "dev-loops:fixer"]) {
      const d = dispatch(undefined, type, "Address the five review threads.");
      assert.equal(d.permissionDecision, "deny", type);
      assert.match(d.permissionDecisionReason, /^MAIN_AGENT_FIXER_VIA_COORDINATOR/, type);
      assert.ok(d.permissionDecisionReason.includes("emit-coordinator-work-order.mjs --entry fresh"), type);
      assert.ok(d.permissionDecisionReason.includes("`dev-loop` coordinator"), type);
      assert.equal(dispatch(undefined, type, fixerPointer).permissionDecision, "allow", type);
      const wrongRole = dispatch(undefined, type, fixerPointer.replace("f1790000000000", "d1790000000000"));
      assert.equal(wrongRole.permissionDecision, "deny", type);
      assert.match(wrongRole.permissionDecisionReason, /^MAIN_AGENT_FIXER_VIA_COORDINATOR/, type);
    }
    const marker = dispatch(undefined, "fixer", "Address the threads.").permissionDecisionReason.split("\n").at(-1);
    assert.match(marker, /^policy-hook: MAIN_AGENT_FIXER_VIA_COORDINATOR; compliant form: run `dev-loops-run scripts\/loop\/emit-coordinator-work-order\.mjs --entry fresh .* --pr <n>` and dispatch its printed `dispatchPayload` unchanged to the `dev-loop` coordinator/);
    assert.equal(dispatch("dev-loop", "fixer", fixerPointer).permissionDecision, "allow");
    const prose = dispatch("dev-loop", "fixer", "Address the threads.");
    assert.equal(prose.permissionDecision, "deny");
    assert.match(prose.permissionDecisionReason, /^GATE_DISPATCH_NOT_VERBATIM/);
    assert.equal(dispatch(undefined, "Explore", "look around").permissionDecision, "allow");
    for (const type of ["otherplugin:fixer", "acme:fixer"]) {
      assert.equal(dispatch(undefined, type, "Address the threads.").permissionDecision, "allow", type);
    }
  });
});
