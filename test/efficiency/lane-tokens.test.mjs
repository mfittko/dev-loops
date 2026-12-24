import assert from "node:assert/strict";
import { afterAll, describe, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../scripts/efficiency/lane-tokens.mjs", import.meta.url));
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const RECENT = ago(2 * DAY);

const tempDirs = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// A temp HOME and a temp main checkout; the script derives both roots from them.
function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lane-tokens-")));
  tempDirs.push(base);
  const home = path.join(base, "home");
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  return {
    home,
    repo,
    claudeRoot: path.join(home, ".claude", "projects", repo.replace(/[^a-zA-Z0-9]/g, "-")),
    piRoot: path.join(home, ".pi", "agent", "sessions", `--${repo.slice(1).split("/").join("-")}--`),
  };
}

function run({ home, repo }, args, cwd = repo) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd, env: { ...process.env, HOME: home } });
}

function line(env, args, cwd) {
  const result = run(env, args, cwd);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

const write = (file, records) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
};

function claudeAgent({ claudeRoot }, id, { pr, tokens, at = RECENT }) {
  write(path.join(claudeRoot, "session-1", "subagents", `agent-${id}.jsonl`), [{
    type: "assistant",
    timestamp: at,
    message: {
      id,
      role: "assistant",
      model: "m",
      stop_reason: "end_turn",
      usage: { input_tokens: tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: pr ? [{ type: "tool_use", id: `${id}-t`, name: "Bash", input: { command: `loop gate --pr ${pr}` } }] : [],
    },
  }]);
  fs.writeFileSync(path.join(claudeRoot, "session-1", "subagents", `agent-${id}.meta.json`), JSON.stringify({ agentType: "dev-loop" }));
}

function piRun({ piRoot }, runId, { pr, tokens, cost }) {
  const usage = { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, ...(cost === undefined ? {} : { cost: { total: cost } }) };
  write(path.join(piRoot, "subagent-artifacts", `${runId}_dev-loop_transcript.jsonl`), [{
    recordType: "message",
    timestamp: RECENT,
    role: "assistant",
    message: { role: "assistant", usage, content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: `loop gate --pr ${pr}` } }] },
  }]);
}

describe("lane-tokens --start", () => {
  it("prints the nearest-rank middle half of the PR lanes started 1 to 15 days ago", () => {
    const env = setup();
    for (const [index, tokens] of [500_000, 1_000_000, 2_000_000, 3_000_000, 4_000_000].entries()) {
      claudeAgent(env, `lane${index}`, { pr: index + 1, tokens });
    }
    claudeAgent(env, "tooNew", { pr: 90, tokens: 9_000_000, at: ago(HOUR) });
    claudeAgent(env, "tooOld", { pr: 91, tokens: 9_000_000, at: ago(16 * DAY) });
    claudeAgent(env, "noPr", { tokens: 9_000_000 });
    assert.equal(line(env, ["--start"]), "Recent PR lanes: 1.00M to 3.00M tokens (middle half of 5 PR lanes, transcripts started 1 to 15 days ago)\n");
  });

  it("prints the too-few line with the count below 3 PR lanes", () => {
    const env = setup();
    claudeAgent(env, "a", { pr: 1, tokens: 1 });
    claudeAgent(env, "b", { pr: 2, tokens: 1 });
    assert.equal(line(env, ["--start"]), "Recent PR lanes: too few PR lanes with transcripts started 1 to 15 days ago (2)\n");
  });

  it("sums one PR over both roots into one lane", () => {
    const env = setup();
    for (const pr of [1, 2, 3]) claudeAgent(env, `c${pr}`, { pr, tokens: 1_000_000 });
    piRun(env, "r1", { pr: 3, tokens: 1_000_000 });
    assert.equal(line(env, ["--start"]), "Recent PR lanes: 1.00M to 2.00M tokens (middle half of 3 PR lanes, transcripts started 1 to 15 days ago)\n");
  });
});

describe("lane-tokens --pr", () => {
  it("sums both roots, marks the Pi part and prints the Pi cost", () => {
    const env = setup();
    claudeAgent(env, "a", { pr: 123, tokens: 1_000_000, at: ago(HOUR) });
    claudeAgent(env, "other", { pr: 124, tokens: 5_000_000 });
    piRun(env, "r1", { pr: 123, tokens: 230_000, cost: 0.51 });
    assert.equal(line(env, ["--pr", "123"]), "Lane PR 123 so far: 1.23M tokens (Pi part is a lower bound); Pi reported $0.51\n");
  });

  it("prints no marker and no dollar amount for a Claude Code only lane", () => {
    const env = setup();
    claudeAgent(env, "a", { pr: 123, tokens: 1_000_000 });
    piRun(env, "r1", { pr: 124, tokens: 230_000, cost: 0.51 });
    assert.equal(line(env, ["--pr", "123"]), "Lane PR 123 so far: 1.00M tokens\n");
  });

  it("prints the marker without a dollar amount when the Pi run reported no cost", () => {
    const env = setup();
    piRun(env, "r1", { pr: 123, tokens: 230_000 });
    assert.equal(line(env, ["--pr", "123"]), "Lane PR 123 so far: 0.23M tokens (Pi part is a lower bound)\n");
  });

  it("reads the main checkout's transcripts from a tmp/worktrees checkout", () => {
    const env = setup();
    claudeAgent(env, "a", { pr: 123, tokens: 1_000_000 });
    const worktree = path.join(env.repo, "tmp", "worktrees", "w");
    write(path.join(worktree, ".git"), []);
    assert.equal(line(env, ["--pr", "123"], worktree), "Lane PR 123 so far: 1.00M tokens\n");
  });

  it("prints the no-data line for no roots, an empty root and an unknown PR", () => {
    const env = setup();
    const noData = "Lane PR 7 so far: no data\n";
    assert.equal(line(env, ["--pr", "7"]), noData);
    fs.mkdirSync(env.claudeRoot, { recursive: true });
    assert.equal(line(env, ["--pr", "7"]), noData);
    claudeAgent(env, "a", { pr: 8, tokens: 1 });
    assert.equal(line(env, ["--pr", "7"]), noData);
  });
});

describe("lane-tokens arguments", () => {
  const cases = [
    ["no mode", []],
    ["both modes", ["--start", "--pr", "1"]],
    ["a zero --pr", ["--pr", "0"]],
    ["a non-integer --pr", ["--pr", "1.5"]],
    ["a non-numeric --pr", ["--pr", "abc"]],
    ["a --pr without value", ["--pr"]],
    ["an unknown flag", ["--start", "--bogus"]],
    ["a positional argument", ["--start", "extra"]],
  ];
  for (const [title, args] of cases) {
    it(`exits 1 with the usage on stderr for ${title}`, () => {
      const result = run(setup(), args);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Usage: lane-tokens\.mjs/);
    });
  }

  it("prints the usage on stdout with exit 0 for --help", () => {
    const result = run(setup(), ["--help"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage: lane-tokens\.mjs/);
    assert.equal(result.stderr, "");
  });
});
