/** Token, tool-call, denial and cost totals over the subagent transcripts of a root. */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { parseTranscriptFile } from "./audit-pi-session.mts";

export class ArgError extends Error {}

export interface AuditTotals {
  agents: number;
  tokens: number;
  toolCalls: number;
  denials: number;
  cost: number | null;
}

interface Agent {
  file: string;
  // The sidecar is unchecked JSON.
  meta: { agentType?: unknown; parentAgentId?: string } | null;
  session?: string;
  id?: string;
}

function parseWindowTime(value: unknown, name: string) {
  // A zone-less or non-ISO string would parse as local time or through an engine-specific fallback.
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  const ms = typeof value === "string" && iso.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw new ArgError(`--${name} is missing or not a parsable ISO timestamp`);
  return ms;
}

// readdirSync order is file-system dependent; sorting makes the winner of a duplicate agent ID deterministic.
const readSorted = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

// Every agent-*.jsonl below <root>/*/subagents/, workflow subdirectories included, with its own sibling agent-*.meta.json.
// Each transcript keeps its path; byKey scopes the parent lookup to one session (the first sorted file wins a duplicate ID there).
function collectAgentFiles(root: string) {
  const agents: Agent[] = [];
  const byKey = new Map<string, Agent>();
  for (const session of readSorted(root)) {
    const subagents = path.join(root, session.name, "subagents");
    if (!session.isDirectory() || !fs.lstatSync(subagents, { throwIfNoEntry: false })?.isDirectory()) continue;
    const walk = (dir: string) => {
      for (const entry of readSorted(dir)) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name)) {
          const agent: Agent = { id: entry.name.slice(6, -6), session: session.name, file: full, meta: null };
          try {
            const { agentType, parentAgentId } = JSON.parse(fs.readFileSync(full.replace(/\.jsonl$/, ".meta.json"), "utf8"));
            agent.meta = { agentType, parentAgentId };
          } catch {
            // a missing or unparsable sidecar counts as a missing one
          }
          agents.push(agent);
          const key = `${session.name}/${agent.id}`;
          if (!byKey.has(key)) byKey.set(key, agent);
        }
      }
    };
    walk(subagents);
  }
  return { agents, byKey };
}

// Pi runs: the role comes from the file name; a run records no parent, so each run is its own lane.
function collectPiFiles(root: string): Agent[] {
  const dir = path.join(root, "subagent-artifacts");
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readSorted(dir).flatMap((entry) => {
    const match = entry.isFile() && /^[^_]+_(.+?)(?:_\d+)?_transcript\.jsonl$/.exec(entry.name);
    return match ? [{ file: path.join(dir, entry.name), meta: { agentType: match[1] } }] : [];
  });
}

async function readLines(file: string, onLine: (line: string) => boolean) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (onLine(line) === false) break;
  }
  rl.close();
  stream.destroy();
}

async function firstRecordTime(file: string) {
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

// The first `--pr <n>` in a Bash (Claude Code) or bash (Pi) tool call of the lane; prompts and tool results do not count.
async function lanePr(file: string) {
  let pr: string | null = null;
  await readLines(file, (line) => {
    if (!line.includes("--pr")) return true;
    try {
      const content = JSON.parse(line).message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        const command = block?.type === "tool_use" && block.name === "Bash" ? block.input?.command
          : block?.type === "toolCall" && block.name === "bash" ? block.arguments?.command
          : undefined;
        const match = /--pr[\s=]+(\d+)/.exec(String(command ?? ""));
        if (match) {
          pr = match[1]!;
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

export async function auditEfficiency({ root, from, to }: { root?: string; from?: string; to?: string }) {
  const fromMs = parseWindowTime(from, "from");
  const toMs = parseWindowTime(to, "to");
  if (typeof root !== "string" || !root) throw new ArgError("--root is required");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new ArgError(`--root is not a directory: ${root}`);

  const { agents, byKey } = collectAgentFiles(root);
  const prByRoot = new Map<string, string | null>();
  const rootPr = async (agent: Agent) => {
    if (!prByRoot.has(agent.file)) prByRoot.set(agent.file, await lanePr(agent.file));
    return prByRoot.get(agent.file);
  };
  const roles = new Map<string, AuditTotals>();
  const prs = new Map<string, AuditTotals>();
  const addCost = (sum: number | null, cost: number | null) => (cost === null ? sum : (sum ?? 0) + cost);
  const add = (rows: Map<string, AuditTotals>, key: string, totals: AuditTotals) => {
    const row = rows.get(key) ?? { agents: 0, tokens: 0, toolCalls: 0, denials: 0, cost: null };
    for (const field of ["agents", "tokens", "toolCalls", "denials"] as const) row[field] += totals[field];
    row.cost = addCost(row.cost, totals.cost);
    rows.set(key, row);
  };

  for (const agent of [...agents, ...collectPiFiles(root)]) {
    const started = await firstRecordTime(agent.file);
    if (!(started >= fromMs && started < toMs)) continue;
    const parsed = await parseTranscriptFile(agent.file);
    const totals = {
      agents: 1,
      tokens: parsed.turns.reduce((sum: number, turn: any) => sum + (turn.usage.totalTokens ?? 0), 0),
      toolCalls: parsed.turns.reduce((sum: number, turn: any) => sum + (turn.toolCalls?.length ?? 0), 0),
      denials: parsed.deniedToolUseIds.size,
      cost: parsed.turns.reduce((sum: number | null, turn: any) => addCost(sum, turn.usage.cost ?? null), null),
    };
    const agentType = agent.meta?.agentType;
    add(roles, typeof agentType === "string" && agentType ? agentType.replace(/^dev-loops:/, "") : "subagent", totals);

    // Follow parentAgentId within the session to the root lane; a missing sidecar or parent on the way or a cycle is unattributed.
    let lane: Agent | null | undefined = agent;
    const seen = new Set<Agent>();
    while (lane?.meta?.parentAgentId && !seen.has(lane)) {
      seen.add(lane);
      lane = byKey.get(`${agent.session}/${lane.meta.parentAgentId}`);
      if (!lane?.meta) {
        lane = null;
        break;
      }
    }
    const pr = lane === null || seen.has(lane!) ? null : await rootPr(lane!);
    add(prs, pr ?? "unattributed", totals);
  }

  // TypeScript widens a computed key to string; the cast restores the key name.
  const rows = <K extends string>(map: Map<string, AuditTotals>, name: K) => [...map].map(([key, row]) => ({ [name]: key, ...row }) as AuditTotals & Record<K, string>).sort((a, b) => b.tokens - a.tokens);
  return { ok: true, roles: rows(roles, "role"), prs: rows(prs, "pr") };
}
