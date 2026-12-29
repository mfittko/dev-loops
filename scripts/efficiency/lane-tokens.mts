#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { canonicalRepositoryRoot, piSessionDirectoryPrefix } from "../lib/audit-pi-session.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { auditEfficiency } from "../lib/efficiency-audit.mts";
import { formatCliError } from "../lib/format-cli-error.mts";
import { COMMAND_OPTIONS, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = "Usage: lane-tokens.mjs (--start | --pr <n>)\n"
  + "Prints one line about PR lane tokens from the Claude Code and Pi subagent transcripts of the main checkout.\n"
  + "  --start   middle half of the per-PR totals of transcripts started 1 to 15 days ago\n"
  + "  --pr <n>  tokens of PR <n> in the last 15 days (a Pi part is a lower bound)";

const DAY_MS = 24 * 3600 * 1000;
const millions = (tokens: number) => `${(tokens / 1e6).toFixed(2)}M`;

type PrRow = Awaited<ReturnType<typeof auditEfficiency>>["prs"][number] & { harness: string };

// PR rows of both harness roots; a root that does not exist is skipped.
async function prRows(fromDaysAgo: number, toDaysAgo: number) {
  const now = Date.now();
  const window = { from: new Date(now - fromDaysAgo * DAY_MS).toISOString(), to: new Date(now - toDaysAgo * DAY_MS).toISOString() };
  const repo = canonicalRepositoryRoot(process.cwd());
  const roots: [string, string][] = [
    ["claude", path.join(os.homedir(), ".claude", "projects", repo.replace(/[^a-zA-Z0-9]/g, "-"))],
    ["pi", path.join(os.homedir(), ".pi", "agent", "sessions", piSessionDirectoryPrefix(repo))],
  ];
  const rows: PrRow[] = [];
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
  const rank = (p: number) => sorted[Math.ceil(p * sorted.length) - 1]!;
  return `Recent PR lanes: ${millions(rank(0.25))} to ${millions(rank(0.75))} tokens (middle half of ${sorted.length} PR lanes, transcripts started 1 to 15 days ago)`;
}

async function prLine(pr: string) {
  const rows = (await prRows(15, 0)).filter((row) => row.pr === pr);
  if (rows.length === 0) return `Lane PR ${pr} so far: no data`;
  const lowerBound = rows.some((row) => row.harness === "pi") ? " (Pi part is a lower bound)" : "";
  const costs = rows.filter((row) => row.harness === "pi" && row.cost !== null);
  const dollars = costs.length ? `; Pi reported $${costs.reduce((sum, row) => sum + (row.cost ?? 0), 0).toFixed(2)}` : "";
  return `Lane PR ${pr} so far: ${millions(rows.reduce((sum, row) => sum + row.tokens, 0))} tokens${lowerBound}${dollars}`;
}

interface Args extends OutputOptions {
  start?: boolean;
  pr?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  help: COMMAND_OPTIONS.help,
  start: { type: "boolean", inline: "refuse" },
  pr: { type: "string" },
};

// The parser and the option rules throw only Error.
const usageError = (error: unknown) => `${(error as Error).message}\n${USAGE}`;

function parse(argv: string[]) {
  const options = parseCommandArgs<Args>(argv, OPTIONS, null);
  if (options.help) return options;
  const { start, pr } = options;
  if (Boolean(start) === (pr !== undefined)) throw new Error("give exactly one of --start and --pr <n>");
  if (pr !== undefined && !/^[1-9]\d*$/.test(pr)) throw new Error("--pr must be a positive integer");
  return options;
}

async function operate({ start, pr }: Args) {
  return { line: start ? await startLine() : await prLine(pr!) };
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse,
  operate,
  render: ({ line }) => `${line}\n`,
  formatArgumentError: usageError,
  formatError: formatCliError,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
