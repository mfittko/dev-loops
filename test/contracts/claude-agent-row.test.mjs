import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

// #2890 slice 2: the subagentStatusLine script behind the dev-loops agent rows.
const pluginRoot = path.resolve(fileURLToPath(new URL("../../.claude/", import.meta.url)));
const script = path.join(pluginRoot, "bin", "dev-loops-agent-row");

const run = (input) => spawnSync("node", [script], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8", timeout: 10_000 });
const rows = (tasks) => {
  const result = run({ tasks });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
};
const content = (task) => rows([{ id: "a", ...task }])[0].content;

const task = (over = {}) => ({
  id: "t1",
  agentType: "dev-loops:fixer",
  description: "fixer PR 12 @abc1234",
  label: "fixer",
  model: "claude-opus-5",
  tokenCount: 50_000,
  contextWindowSize: 200_000,
  tokenSamples: [40_000, 48_000, 50_000],
  startTime: Date.now() - 3_900_000,
  status: "running",
  cwd: "/tmp",
  ...over,
});

test("one {id, content} line per row with PR, short SHA, model, context %, trend and runtime", () => {
  const out = rows([
    task(),
    task({ id: "t2", agentType: "dev-loops:dev-loop", description: "coordinator PR 7", tokenSamples: [60_000, 50_000], startTime: new Date(Date.now() - 3_900_000).toISOString() }),
  ]);
  assert.deepEqual(out, [
    { id: "t1", content: "dev-loops:fixer PR 12 @abc1234  claude-opus-5  ctx 25%  +2000  1h05m" },
    { id: "t2", content: "dev-loops:dev-loop PR 7  claude-opus-5  ctx 25%  -10000  1h05m" },
  ]);
});

test("runtime formats seconds and minutes, and a future start time shows none", () => {
  assert.match(content(task({ startTime: Date.now() - 5_000 })), / {2}(?:[5-9]|1[0-5])s$/);
  assert.match(content(task({ startTime: Date.now() - 312_000 })), / {2}5m(?:1[2-9]|2[0-2])s$/);
  assert.match(content(task({ startTime: Date.now() + 60_000 })), / {2}\+2000$/);
});

test("a null, 0, false or missing start time shows no runtime", () => {
  for (const startTime of [null, 0, false, undefined]) {
    assert.match(content(task({ startTime })), / {2}\+2000$/);
  }
});

test("ctx-high flags at and above 80 %, not below", () => {
  assert.match(content(task({ tokenCount: 160_000 })), / ctx 80% .* ctx-high$/);
  assert.match(content(task({ tokenCount: 190_000 })), / ctx 95% .* ctx-high$/);
  const below = content(task({ tokenCount: 159_999 }));
  assert.match(below, / ctx 79% /);
  assert.doesNotMatch(below, /ctx-high/);
});

test("idle flags a running task whose last 4 token samples are equal, and nothing less", () => {
  assert.match(content(task({ tokenSamples: [1, 9, 9, 9, 9] })), / idle$/);
  assert.doesNotMatch(content(task({ tokenSamples: [9, 9, 9] })), /idle/);
  assert.doesNotMatch(content(task({ tokenSamples: [8, 9, 9, 9] })), /idle/);
  assert.doesNotMatch(content(task({ tokenSamples: [9, 9, 9, 9], status: "completed" })), /idle/);
});

test("a missing model degrades to a row without it", () => {
  assert.equal(content(task({ model: undefined, startTime: undefined })), "dev-loops:fixer PR 12 @abc1234  ctx 25%  +2000");
});

test("a missing or zero contextWindowSize drops the context cell and its flag", () => {
  for (const contextWindowSize of [undefined, 0]) {
    assert.equal(content(task({ contextWindowSize, startTime: undefined })), "dev-loops:fixer PR 12 @abc1234  claude-opus-5  +2000");
  }
});

test("a description without a PR ref keeps a plain row with the description", () => {
  const plain = { startTime: undefined, tokenSamples: undefined };
  assert.equal(content(task({ ...plain, description: "coordinator work order" })), "dev-loops:fixer  coordinator work order  claude-opus-5  ctx 25%");
  assert.equal(content(task({ ...plain, description: undefined })), "dev-loops:fixer  fixer  claude-opus-5  ctx 25%");
  assert.equal(content({}), "agent");
});

test("control characters in task text never reach the terminal", () => {
  assert.equal(content({ agentType: "x\u001b[2J", description: "a\nb" }), "x [2J  a b");
});

test("malformed stdin prints no line and exits 0; a task without an id is skipped", () => {
  for (const input of ["", "not json", "null", "[]", "{\"tasks\":5}", "{\"tasks\":[null,{}]}"]) {
    const result = run(input);
    assert.equal(result.status, 0, `${input}: ${result.stderr}`);
    assert.equal(result.stdout, "", input);
  }
});

test("the plugin manifest sets settings.subagentStatusLine to the executable script", async () => {
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"));
  assert.deepEqual(manifest.settings?.subagentStatusLine, { type: "command", command: "\"${CLAUDE_PLUGIN_ROOT}/bin/dev-loops-agent-row\"" });
  accessSync(script, constants.X_OK);
});
