#!/usr/bin/env node
/**
 * Read-only: print the prior heads of one gate on one PR, so the gate coordinator derives PREV and PRIORS
 * from the closed-round ledgers instead of from dispatch arguments (GATE-EXEC-GATE-COORDINATOR).
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { OUT_OF_BAND_WRITE } from "../github/_gate-artifact-seal.mts";
import { GATE_NAMES } from "../github/_gate-names.mts";
import { readClosedPriorRoundLogs } from "../github/_gate-rounds.mts";
import { resolveGateArtifactTmpRoot } from "./_repo-root-resolver.mts";

const USAGE = `Usage: dev-loops gate prior-heads --repo <owner/name> --pr <n> --gate <gate> --head-sha <sha> [--tmp-root <path>]
Print the heads of the closed rounds (clean or findings_present ledgers) of this gate on this PR, other than --head-sha, oldest first.
A head with no closed ledger (an unreviewed fix head, a blocked round) is never listed. The gate's first round prints an empty list.
Read-only: no GitHub call.
  --tmp-root <path>  Ledger root (default: the main-anchored tmp root)
Output (stdout, JSON): { "ok": true, "priorHeads": ["<full sha>", ...] }
A sealed ledger that fails its seal refuses (stderr, JSON, exit 1) with ok: false and a recovery.
Argument error (stderr, text, exit 1): the error message and this usage, with no JSON envelope
  -h, --help         Print this usage
${JQ_OUTPUT_USAGE}`.trim();
interface Options extends OutputOptions {
  repo: string;
  pr: string;
  gate: string;
  headSha: string;
  tmpRoot?: string;
}

function parseCliArgs(argv: string[]): Options {
  const parseError = buildParseError(USAGE);
  const { values } = parseArgs({ args: argv, options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "head-sha": { type: "string" }, "tmp-root": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true });
  const { help, repo = "", pr = "", gate = "", "head-sha": headSha = "", "tmp-root": tmpRoot, jq, silent, fields } = values;
  const options = { help, repo, pr, gate, headSha, tmpRoot, jq, silent, fields };
  if (help) return options;
  for (const key of ["repo", "pr", "gate", "head-sha"] as const) if (!values[key]) throw parseError(`--${key} is required`);
  if (!/^[1-9]\d*$/u.test(pr)) throw parseError("--pr must be a positive integer");
  if (!/^[^/\\\s]+\/[^/\\\s]+$/u.test(repo) || repo.split("/").some((s) => s === "." || s === "..")) throw parseError("--repo must be <owner/name>");
  if (!GATE_NAMES.includes(gate)) throw parseError("--gate must be draft_gate, pre_approval_gate or review");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(headSha)) throw parseError("--head-sha must be a full 40 or 64 hex character sha");
  return options;
}

// The refused branch of a result; a type, so the recovery scan does not read it as a refusal site.
type Refused = false;
type Result = { ok: true; priorHeads: string[] } | { ok: Refused; refused: true; reason: string; error: string; recovery: string };

async function priorHeads(options: Options, cwd: string): Promise<Result> {
  const tmpRoot = path.resolve(cwd, options.tmpRoot ?? resolveGateArtifactTmpRoot(cwd));
  let logs;
  try {
    logs = await readClosedPriorRoundLogs({ repo: options.repo, pr: Number(options.pr), gate: options.gate, headSha: options.headSha, tmpRoot }, { repoRoot: cwd });
  } catch (error: any) {
    if (error?.code !== OUT_OF_BAND_WRITE) throw error;
    return { ok: false, refused: true, reason: OUT_OF_BAND_WRITE, error: error.message, recovery: `stop: hand back to the operator (${OUT_OF_BAND_WRITE})` };
  }
  // A head may have several rounds: keep its last, so the latest closed round is the last entry.
  const heads = new Map<string, true>();
  for (const { headSha } of logs) { const key = String(headSha).trim().toLowerCase(); heads.delete(key); heads.set(key, true); }
  return { ok: true, priorHeads: [...heads.keys()] };
}

// Every error prints the usage after its envelope.
const formatWithUsage = (error: unknown) => `${formatCliError(error)}\n${USAGE}`;

type Seams = { cwd?: string };
const SHELL: CommandShell<Options, Result, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCliArgs,
  operate: (options, { cwd = process.cwd() }) => priorHeads(options, cwd),
  formatArgumentError: formatWithUsage,
  formatError: formatWithUsage,
  strictPaths: false,
  // A refusal is its own stderr line, unfiltered.
  render: (result) => (result.ok ? undefined : `${JSON.stringify(result)}\n`),
  outputToStderr: (result) => !result.ok,
  exitCode: (result, _options, code) => (result.ok ? code : 1),
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
