#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseArgs } from "node:util";
import { parseTranscriptFile } from "../lib/audit-pi-session.mjs";
import { isDirectCliRun } from "../lib/direct-run.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

const USAGE = "Usage: audit.mjs --root <dir> --from <iso> --to <iso>\n"
  + "Offline token, tool-call and denial totals per role and per PR over the Claude Code subagent transcripts under <root>/<session>/subagents/ whose first record is in [from, to).\n"
  + "Symlinked directories and files are not followed.\n"
  + "Output (stdout, JSON): { ok, roles: [{ role, agents, tokens, toolCalls, denials }], prs: [{ pr: \"<n>\" | \"unattributed\", agents, tokens, toolCalls, denials }] }\n\n"
  + JQ_OUTPUT_USAGE;

class ArgError extends Error {}

function parseWindowTime(value, name) {
  // A zone-less or non-ISO string would parse as local time or through an engine-specific fallback.
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  const ms = typeof value === "string" && iso.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new ArgError(`--${name} is missing or not a parsable ISO timestamp`);
  return ms;
}

// readdirSync order is file-system dependent; sorting makes the winner of a duplicate agent ID deterministic.
const readSorted = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

// Every agent-*.jsonl and agent-*.meta.json below <root>/*/subagents/, workflow subdirectories included.
function collectAgentFiles(root) {
  const transcripts = new Map();
  const sidecars = new Map();
  const walk = (dir) => {
    for (const entry of readSorted(dir)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name)) transcripts.set(entry.name.slice(6, -6), full);
      else if (entry.isFile() && /^agent-.+\.meta\.json$/.test(entry.name)) {
        try {
          const { agentType, parentAgentId } = JSON.parse(fs.readFileSync(full, "utf8"));
          sidecars.set(entry.name.slice(6, -10), { agentType, parentAgentId });
        } catch {
          // an unparsable sidecar counts as a missing one
        }
      }
    }
  };
  for (const session of readSorted(root)) {
    const subagents = path.join(root, session.name, "subagents");
    if (session.isDirectory() && fs.lstatSync(subagents, { throwIfNoEntry: false })?.isDirectory()) walk(subagents);
  }
  return { transcripts, sidecars };
}

async function readLines(file, onLine) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (onLine(line) === false) break;
  }
  rl.close();
  stream.destroy();
}

async function firstRecordTime(file) {
  let time = NaN;
  await readLines(file, (line) => {
    try {
      time = Date.parse(JSON.parse(line).timestamp);
    } catch {
      // first line is not a record: time stays NaN and the transcript is outside every window
    }
    return false;
  });
  return time;
}

// The first `--pr <n>` in a Bash tool call of the lane; prompts and tool results do not count.
async function lanePr(file) {
  let pr = null;
  await readLines(file, (line) => {
    if (!line.includes("--pr")) return true;
    try {
      const content = JSON.parse(line).message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        const match = block?.type === "tool_use" && block.name === "Bash"
          ? /--pr[\s=]+(\d+)/.exec(String(block.input?.command ?? ""))
          : null;
        if (match) {
          pr = match[1];
          return false;
        }
      }
    } catch {
      // malformed line
    }
    return true;
  });
  return pr;
}

export async function auditEfficiency({ root, from, to }) {
  const fromMs = parseWindowTime(from, "from");
  const toMs = parseWindowTime(to, "to");
  if (typeof root !== "string" || !root) throw new ArgError("--root is required");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new ArgError(`--root is not a directory: ${root}`);

  const { transcripts, sidecars } = collectAgentFiles(root);
  const prByRoot = new Map();
  const rootPr = async (id) => {
    if (!prByRoot.has(id)) prByRoot.set(id, transcripts.has(id) ? await lanePr(transcripts.get(id)) : null);
    return prByRoot.get(id);
  };
  const roles = new Map();
  const prs = new Map();
  const add = (rows, key, totals) => {
    const row = rows.get(key) ?? { agents: 0, tokens: 0, toolCalls: 0, denials: 0 };
    for (const field of Object.keys(row)) row[field] += totals[field];
    rows.set(key, row);
  };

  for (const [id, file] of [...transcripts].sort()) {
    const started = await firstRecordTime(file);
    if (!(started >= fromMs && started < toMs)) continue;
    const parsed = await parseTranscriptFile(file);
    const totals = {
      agents: 1,
      tokens: parsed.turns.reduce((sum, turn) => sum + (turn.usage.totalTokens ?? 0), 0),
      toolCalls: parsed.turns.reduce((sum, turn) => sum + (turn.toolCalls?.length ?? 0), 0),
      denials: parsed.deniedToolUseIds.size,
    };
    const agentType = sidecars.get(id)?.agentType;
    add(roles, typeof agentType === "string" && agentType ? agentType.replace(/^dev-loops:/, "") : "subagent", totals);

    // Follow parentAgentId to the root lane; a missing sidecar on the way or a cycle is unattributed.
    let rootId = id;
    const seen = new Set();
    while (sidecars.get(rootId)?.parentAgentId && !seen.has(rootId)) {
      seen.add(rootId);
      rootId = sidecars.get(rootId).parentAgentId;
      if (!sidecars.has(rootId)) {
        rootId = null;
        break;
      }
    }
    const pr = rootId === null || seen.has(rootId) ? null : await rootPr(rootId);
    add(prs, pr ?? "unattributed", totals);
  }

  const rows = (map, name) => [...map].map(([key, row]) => ({ [name]: key, ...row })).sort((a, b) => b.tokens - a.tokens);
  return { ok: true, roles: rows(roles, "role"), prs: rows(prs, "pr") };
}

async function main() {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        options: { root: { type: "string" }, from: { type: "string" }, to: { type: "string" }, help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
      }));
    } catch (error) {
      if (error instanceof TypeError) throw new ArgError(error.message);
      throw error;
    }
    if (values.help) {
      process.stdout.write(`${USAGE}\n`);
      return;
    }
    process.exitCode = emitResult(await auditEfficiency(values), { jq: values.jq, silent: values.silent, fields: values.fields });
  } catch (error) {
    if (!(error instanceof ArgError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) await main();
