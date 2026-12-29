#!/usr/bin/env node
/**
 * CLI wrapper for the ui_review diagnose + anchor stage (Stage 3).
 *
 * Reads the drive stage's captured-failures result, reuses PR state from
 * `loop info --pr` (never a re-fetch), fetches the PR's unified diff, and maps
 * each failure to a diff-line anchor or an explicit non-anchorable flag via the
 * pure core (packages/core/src/loop/ui-review-diagnose.mts). Emits a ranked
 * findings list for the poster stage on the shared --jq/--silent emit path.
 *
 * Thin adapter: the diff fetch and the loop-info read are the only IO. All
 * parsing/mapping/ranking decisions live in core.
 */
import { execFileSync } from "node:child_process";
import { ghSync } from "@dev-loops/core/github/gh-call-log";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { diagnoseFailures } from "@dev-loops/core/loop/ui-review-diagnose";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

/** The `loop info` script is a same-dir sibling (both live in scripts/loop/). */
export const LOOP_INFO_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "info.mts");

/** Bound a prior-stage result read, matching the PR diff fetch's maxBuffer. */
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

/** Read + parse a prior-stage result JSON, bounded. Returns null ONLY for a
 * genuinely OMITTED path (`file === undefined`); a SUPPLIED path that can't be
 * stat/read/parsed FAILS CLOSED (throws `parseError`). A supplied-but-unreadable
 * path silently nulled would let a stage proceed on an incomplete ledger. */
export function readResultJson(file: string | undefined, parseError: (message: string) => Error) {
  if (file === undefined) return null;
  let size;
  try {
    size = statSync(file).size;
  } catch (err) {
    throw parseError(`cannot read ${file}: ${((err as Error).message ?? err).toString()}`);
  }
  if (size > MAX_RESULT_BYTES) throw parseError(`${file} is too large (${size} bytes > ${MAX_RESULT_BYTES} cap)`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Reuse PR state from `loop info --pr --json` rather than re-fetching ad hoc. */
export function loadLoopInfo(pr: number, repo: string, cwd: string) {
  const raw = execFileSync(process.execPath, [LOOP_INFO_SCRIPT, "--pr", String(pr), "--repo", repo, "--json"], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(raw);
}

const USAGE = `Usage:
  ui-review-diagnose.mjs --pr <number> --drive-result <path> [--repo <slug>] [--out <p>]
Map each Stage-2 captured failure (exception + stack/server-log context) to a source
line, then to a PR diff line, producing the {path,line,side:RIGHT} anchors the poster
stage needs (Stage 3 of the ui_review route).
Required:
  --pr <n>            PR number (reused via loop info; scopes the diff fetch).
  --drive-result <p>  Path to the drive stage's JSON result (its failures + captures).
Optional:
  --repo <slug>       Repository slug (auto-detected from the git remote when omitted).
  --out <p>           Also write the result JSON to <p> (pass it to the next stage; no shell redirect).
  -h, --help          Show this help.
Output (stdout, JSON):
  { "ok": bool, "pr": {number,headRefName,headSha,baseRefName,state},
    "findings": [ { severity, kind, message, exception:{type,message}, source:{file,line}|null,
                    anchor:{path,line,side}|null, anchorable, nonAnchorableReason, evidence } ],
    "counts": { total, anchorable, nonAnchorable },
    "states": [ { flow, step, screenshotPath, snapshotSkipReason? } ],  (snapshotSkipReason only when the snapshot is missing)
    "driveIncomplete": string|null }  (set, with ok:false, when the drive ran 0 steps or a light-profile coverage cell is missing)

${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, pr: { type: "string" }, "drive-result": { type: "string" }, repo: { type: "string" }, out: { type: "string" } };

/** `pr` and `driveResult` are set unless `help` is. */
interface Args extends OutputOptions {
  pr: number;
  driveResult: string;
  repo?: string;
  out?: string;
}

interface LoopInfo {
  pr?: { number?: number; headRefName?: string; headRefOid?: string; baseRefName?: string; state?: string };
}

interface Cell {
  state?: string;
  viewport?: { width?: number; height?: number };
  locale?: string;
}

interface DriveSummary {
  steps?: unknown;
  stopReason?: unknown;
  coverage?: { captured?: unknown[]; expected?: unknown[]; missing?: Cell[] };
}

export function parseUiReviewDiagnoseCliArgs(argv: string[]): Args {
  const options = parseCommandArgs<Args>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  if (options.pr !== undefined) options.pr = parsePositiveInteger(String(options.pr), "--pr", parseError);
  if (options.pr === undefined) throw parseError("Missing required --pr");
  if (!options.driveResult) throw parseError("Missing required --drive-result");
  return options;
}

/** Shape the loop-info JSON into the emitted `pr` envelope. Surfaces the reviewed
 * head SHA (`headRefOid` -> `headSha`): Stage 4's inline poster needs a commit_id
 * and must detect the head advancing between diagnose and post. */
export function normalizePrInfo(info: LoopInfo | null | undefined, pr: number) {
  const p = info?.pr ?? {};
  return {
    number: p.number ?? pr,
    headRefName: p.headRefName ?? null,
    headSha: p.headRefOid ?? null,
    baseRefName: p.baseRefName ?? null,
    state: p.state ?? null,
  };
}

/** A drive that ran no steps never exercised the UI, so its result is not a clean review. */
export function driveIncompleteReason(drive: DriveSummary | null | undefined) {
  if (!(Array.isArray(drive?.steps) && drive.steps.length > 0)) {
    return (typeof drive?.stopReason === "string" && drive.stopReason) || "the drive ran 0 steps";
  }
  // Light profile: any cell the matrix expected but the drive did not capture makes the result unclean.
  const missing = Array.isArray(drive?.coverage?.missing) ? drive.coverage.missing : [];
  if (missing.length === 0) return null;
  const cell = (c: Cell) =>`${c.state} ${c.viewport?.width}x${c.viewport?.height}${c.locale ? ` ${c.locale}` : ""}`;
  const listed = missing.slice(0, 5).map(cell).join(", ");
  return `light profile captured ${drive.coverage?.captured?.length ?? 0} of ${drive.coverage?.expected?.length ?? missing.length} expected cell(s); ${missing.length} missing (${listed}${missing.length > 5 ? ", ..." : ""})`;
}

function loadPrInfo(pr: number, repo: string, cwd: string) {
  return normalizePrInfo(loadLoopInfo(pr, repo, cwd), pr);
}

/** Fetch the PR's unified diff. A bounded read: the diff is the head-vs-base
 * patch the anchor mapping needs; no ad-hoc file/hunk API stitching. */
function loadPrDiff(pr: number, repo: string, cwd: string) {
  return String(ghSync(["pr", "diff", String(pr), "--repo", repo], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  }));
}

async function operate(options: Args) {
  const cwd = process.cwd();
  const rawRepo = options.repo || detectRepoSlug(cwd);
  if (!rawRepo) throw parseError("Repo auto-detection failed. Set origin remote or use --repo.");
  const repo = normalizeRepoSlug(rawRepo, { errorMessage: "--repo must match <owner/name>" });

  const drive = readResultJson(options.driveResult, parseError);
  const pr = loadPrInfo(options.pr, repo, cwd);
  const diffOutput = loadPrDiff(options.pr, repo, cwd);

  const { findings, counts, states } = diagnoseFailures({
    failures: Array.isArray(drive.failures) ? drive.failures : [],
    captures: Array.isArray(drive.captures) ? drive.captures : [],
    diffOutput,
  });

  // ok reflects a clean review: no findings and a drive that ran.
  const driveIncomplete = driveIncompleteReason(drive);
  return { ok: counts.total === 0 && driveIncomplete === null, pr, findings, counts, states, driveIncomplete };
}

const SHELL: CommandShell<Args, Awaited<ReturnType<typeof operate>>> = {
  usage: `${USAGE}\n`,
  parse: parseUiReviewDiagnoseCliArgs,
  operate,
  formatError: formatCliError,
  strictPaths: false,
  outFile: (options) => options.out,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
