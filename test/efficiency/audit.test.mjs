import assert from "node:assert/strict";
import { afterAll, describe, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/efficiency/audit.mjs", import.meta.url));
const FROM = "2026-11-23T00:00:00Z";
const TO = "2026-11-24T00:00:00Z";
const INSIDE = "2026-11-23T12:00:00Z";

const tempDirs = [];
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "efficiency-audit-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function run(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null };
}

function assistant(timestamp, id, { input = 0, output = 0, toolUses = [] } = {}) {
  return {
    type: "assistant",
    timestamp,
    requestId: `req-${id}`,
    message: {
      id,
      role: "assistant",
      model: "m",
      stop_reason: "end_turn",
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: toolUses.map((tool, index) => ({ type: "tool_use", id: `${id}-t${index}`, name: tool.name, input: tool.input ?? {} })),
    },
  };
}

// Writes <root>/<session>/subagents/[subdir/]agent-<id>.jsonl plus its sidecar.
function writeAgent(root, id, { records, meta, subdir = "", session = "session-1" }) {
  const dir = path.join(root, session, "subagents", subdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  if (meta) fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta));
}

const bash = (command) => ({ name: "Bash", input: { command } });
const roleRow = (out, role) => out.json.roles.find((row) => row.role === role);
const prRow = (out, pr) => out.json.prs.find((row) => row.pr === pr);

describe("efficiency audit selection (AC2)", () => {
  it("counts only subagent transcripts whose first record is in [from, to)", () => {
    const root = tempRoot();
    const one = { input: 1 };
    writeAgent(root, "before", { records: [assistant("2026-11-22T23:59:59Z", "m1", one)] });
    writeAgent(root, "inside", { records: [assistant(INSIDE, "m2", one)] });
    writeAgent(root, "nested", { records: [assistant(INSIDE, "m3", one)], subdir: "workflows/w1" });
    writeAgent(root, "atTo", { records: [assistant(TO, "m4", one)] });
    fs.writeFileSync(path.join(root, "session-1.jsonl"), `${JSON.stringify(assistant(INSIDE, "m5", one))}\n`);

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.equal(out.status, 0);
    assert.deepEqual(out.json.roles, [{ role: "subagent", agents: 2, tokens: 2, toolCalls: 0, denials: 0, cost: null }]);
  });

  it("does not follow a symlinked subagents directory and skips a subagents file", () => {
    const root = tempRoot();
    const elsewhere = tempRoot();
    fs.writeFileSync(path.join(elsewhere, "agent-linked.jsonl"), `${JSON.stringify(assistant(INSIDE, "m1", { input: 1 }))}\n`);
    fs.mkdirSync(path.join(root, "session-link"));
    fs.symlinkSync(elsewhere, path.join(root, "session-link", "subagents"));
    fs.mkdirSync(path.join(root, "session-file"));
    fs.writeFileSync(path.join(root, "session-file", "subagents"), "not a directory");

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.equal(out.status, 0);
    assert.deepEqual(out.json.roles, []);
  });
});

describe("efficiency audit roles (AC3)", () => {
  it("merges prefixed and plain agent types and sums every field", () => {
    const root = tempRoot();
    writeAgent(root, "a", {
      meta: { agentType: "dev-loops:review" },
      records: [
        assistant(INSIDE, "m1", { input: 10, output: 5, toolUses: [bash("ls"), bash("pwd")] }),
        { type: "user", toolDenialKind: "classifier", message: { content: [{ type: "tool_result", tool_use_id: "m1-t1" }] } },
      ],
    });
    writeAgent(root, "b", { meta: { agentType: "review" }, records: [assistant(INSIDE, "m2", { input: 100, toolUses: [bash("ls")] })] });

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.deepEqual(out.json.roles, [{ role: "review", agents: 2, tokens: 115, toolCalls: 3, denials: 1, cost: null }]);
  });
});

describe("efficiency audit Pi layout", () => {
  it("takes the role from the file name, the PR from the run's own bash toolCall and sums the reported cost", () => {
    const root = tempRoot();
    const dir = path.join(root, "subagent-artifacts");
    fs.mkdirSync(dir);
    const turn = (command, total) => ({
      version: 1,
      recordType: "message",
      timestamp: INSIDE,
      role: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: command, name: "bash", arguments: { command } }],
        usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost: { total } },
      },
    });
    const writeRun = (name, records) => fs.writeFileSync(path.join(dir, name), records.map((r) => `${JSON.stringify(r)}\n`).join(""));
    const prompt = { timestamp: INSIDE, role: "user", message: { role: "user", content: [{ type: "text", text: "use --pr 1" }] } };
    writeRun("11111111-aaaa_dev-loop_transcript.jsonl", [prompt, turn("loop gate --pr 42", 0.25), turn("loop gate --pr 43", 0.5)]);
    writeRun("22222222-bbbb_scout_0_transcript.jsonl", [prompt, turn("ls", 0.125)]);
    writeRun("11111111-aaaa_dev-loop_output.md", [turn("loop gate --pr 9", 1)]);

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(roleRow(out, "dev-loop"), { role: "dev-loop", agents: 1, tokens: 230, toolCalls: 2, denials: 0, cost: 0.75 });
    assert.deepEqual(roleRow(out, "scout"), { role: "scout", agents: 1, tokens: 115, toolCalls: 1, denials: 0, cost: 0.125 });
    assert.deepEqual(prRow(out, "42"), { pr: "42", agents: 1, tokens: 230, toolCalls: 2, denials: 0, cost: 0.75 });
    assert.equal(prRow(out, "unattributed").tokens, 115);
    assert.equal(out.json.prs.length, 2);
  });
});

describe("efficiency audit PR attribution (AC4)", () => {
  it("follows parentAgentId to the root lane and takes its first Bash --pr", () => {
    const root = tempRoot();
    writeAgent(root, "root", {
      meta: { agentType: "dev-loop" },
      records: [
        assistant(INSIDE, "r1", { input: 1, toolUses: [bash("echo hello")] }),
        // A tool result that prints --pr 1 must be ignored.
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1-t0", content: "run with --pr 1" }] } },
        assistant(INSIDE, "r2", { input: 1, toolUses: [bash("loop gate --pr 42"), bash("loop gate --pr 43")] }),
      ],
    });
    writeAgent(root, "child", { meta: { agentType: "developer", parentAgentId: "root" }, records: [assistant(INSIDE, "c1", { input: 10 })] });
    writeAgent(root, "grandchild", { meta: { agentType: "review", parentAgentId: "child" }, records: [assistant(INSIDE, "g1", { input: 100 })] });
    writeAgent(root, "lane2", { meta: { agentType: "dev-loop" }, records: [assistant(INSIDE, "l1", { input: 1000, toolUses: [bash("ls")] })] });
    writeAgent(root, "orphan", { meta: { agentType: "fixer", parentAgentId: "missing" }, records: [assistant(INSIDE, "o1", { input: 10000 })] });

    // Cyclic sidecars must terminate the walk and land in unattributed.
    writeAgent(root, "cycA", { meta: { agentType: "fixer", parentAgentId: "cycB" }, records: [assistant(INSIDE, "y1", { input: 100000 })] });
    writeAgent(root, "cycB", { meta: { agentType: "fixer", parentAgentId: "cycA" }, records: [assistant(INSIDE, "y2", { input: 1000000 })] });

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.equal(prRow(out, "42").tokens, 2 + 10 + 100);
    assert.equal(prRow(out, "42").agents, 3);
    assert.equal(prRow(out, "unattributed").tokens, 1000 + 10000 + 100000 + 1000000);
    assert.equal(out.json.prs.length, 2);
  });
});

describe("efficiency audit duplicate agent IDs", () => {
  it("keeps every transcript, its own sidecar and its own session's parent chain", () => {
    const root = tempRoot();
    // session-a: an out-of-window "dup" must not hide the in-window "dup" of session-b.
    writeAgent(root, "dup", { session: "session-a", meta: { agentType: "fixer" }, records: [assistant("2026-11-22T00:00:00Z", "a1", { input: 1 })] });
    writeAgent(root, "dup", { session: "session-b", meta: { agentType: "review" }, records: [assistant(INSIDE, "b1", { input: 10 })] });
    writeAgent(root, "dup", { session: "session-b", subdir: "workflows/w1", meta: { agentType: "developer" }, records: [assistant(INSIDE, "b2", { input: 100 })] });
    // Each session has its own "lane" root; the child must resolve to the lane of its own session.
    writeAgent(root, "lane", { session: "session-c", meta: { agentType: "dev-loop" }, records: [assistant(INSIDE, "c1", { input: 1000, toolUses: [bash("x --pr 7")] })] });
    writeAgent(root, "lane", { session: "session-d", meta: { agentType: "dev-loop" }, records: [assistant(INSIDE, "d1", { input: 10000, toolUses: [bash("x --pr 8")] })] });
    writeAgent(root, "kid", { session: "session-d", meta: { agentType: "fixer", parentAgentId: "lane" }, records: [assistant(INSIDE, "k1", { input: 100000 })] });

    const out = run(["--root", root, "--from", FROM, "--to", TO]);
    assert.equal(roleRow(out, "review").tokens, 10);
    assert.equal(roleRow(out, "developer").tokens, 100);
    assert.equal(roleRow(out, "fixer").tokens, 100000);
    assert.equal(prRow(out, "7").tokens, 1000);
    assert.equal(prRow(out, "8").tokens, 10000 + 100000);
  });
});

describe("efficiency audit argument errors (AC5)", () => {
  const cases = [
    ["a missing --root", ["--from", FROM, "--to", TO], "--root"],
    ["a --root that is not a directory", ["--root", fileURLToPath(import.meta.url), "--from", FROM, "--to", TO], "--root"],
    ["an unknown flag", ["--root", os.tmpdir(), "--from", FROM, "--to", TO, "--bogus"], "--bogus"],
    ["a missing --from", ["--root", os.tmpdir(), "--to", TO], "--from"],
    ["an unparsable --to", ["--root", os.tmpdir(), "--from", FROM, "--to", "not-a-date"], "--to"],
    ["a zone-less --from", ["--root", os.tmpdir(), "--from", "2026-11-23T21:17", "--to", TO], "--from"],
    ["a non-ISO --to", ["--root", os.tmpdir(), "--from", FROM, "--to", "Nov 23 2026"], "--to"],
  ];
  for (const [title, args, name] of cases) {
    it(`exits non-zero and names the argument for ${title}`, () => {
      const out = run(args);
      assert.notEqual(out.status, 0);
      assert.equal(out.stdout, "");
      assert.ok(out.stderr.split("\n")[0].includes(name));
    });
  }
});
