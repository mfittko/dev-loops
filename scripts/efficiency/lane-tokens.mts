#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { canonicalRepositoryRoot, piSessionDirectoryPrefix } from "../lib/audit-pi-session.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { auditEfficiency } from "../lib/efficiency-audit.mts";

const USAGE = "Usage: lane-tokens.mjs (--start | --pr <n>)\n"
  + "Prints one line about PR lane tokens from the Claude Code and Pi subagent transcripts of the main checkout.\n"
  + "  --start   middle half of the per-PR totals of transcripts started 1 to 15 days ago\n"
  + "  --pr <n>  tokens of PR <n> in the last 15 days (a Pi part is a lower bound)";

const DAY_MS = 24 * 3600 * 1000;
const millions = (tokens) => `${(tokens / 1e6).toFixed(2)}M`;

// PR rows of both harness roots; a root that does not exist is skipped.
async function prRows(fromDaysAgo, toDaysAgo) {
  const now = Date.now();
  const window = { from: new Date(now - fromDaysAgo * DAY_MS).toISOString(), to: new Date(now - toDaysAgo * DAY_MS).toISOString() };
  const repo = canonicalRepositoryRoot(process.cwd());
  const roots = [
    ["claude", path.join(os.homedir(), ".claude", "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"))],
    ["pi", path.join(os.homedir(), ".pi", "agent", "sessions", piSessionDirectoryPrefix(repo))],
  ];
  const rows = [];
  for (const [harness, root] of roots) {
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
    const { prs } = await auditEfficiency({ root, ...window });
    rows.push(...prs.filter((row) => row.pr !== "unattributed").map((row) => ({ ...row, harness })));
  }
  return rows;
}

async function startLine() {
  const totals = new Map();
  for (const row of await prRows(15, 1)) totals.set(row.pr, (totals.get(row.pr) ?? 0) + row.tokens);
  const sorted = [...totals.values()].sort((a, b) => a - b);
  if (sorted.length < 3) return `Recent PR lanes: too few PR lanes with transcripts started 1 to 15 days ago (${sorted.length})`;
  const rank = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return `Recent PR lanes: ${millions(rank(0.25))} to ${millions(rank(0.75))} tokens (middle half of ${sorted.length} PR lanes, transcripts started 1 to 15 days ago)`;
}

async function prLine(pr) {
  const rows = (await prRows(15, 0)).filter((row) => row.pr === pr);
  if (rows.length === 0) return `Lane PR ${pr} so far: no data`;
  const lowerBound = rows.some((row) => row.harness === "pi") ? " (Pi part is a lower bound)" : "";
  const costs = rows.filter((row) => row.harness === "pi" && row.cost !== null);
  const dollars = costs.length ? `; Pi reported $${costs.reduce((sum, row) => sum + row.cost, 0).toFixed(2)}` : "";
  return `Lane PR ${pr} so far: ${millions(rows.reduce((sum, row) => sum + row.tokens, 0))} tokens${lowerBound}${dollars}`;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { start: { type: "boolean" }, pr: { type: "string" }, help: { type: "boolean", short: "h" } } }));
    if (!values.help) {
      if (Boolean(values.start) === (values.pr !== undefined)) throw new TypeError("give exactly one of --start and --pr <n>");
      if (values.pr !== undefined && !/^[1-9]\d*$/.test(values.pr)) throw new TypeError("--pr must be a positive integer");
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 1;
    return;
  }
  const text = values.help ? USAGE : values.start ? await startLine() : await prLine(values.pr);
  process.stdout.write(`${text}\n`);
}

if (isDirectCliRun(import.meta.url)) await main();
