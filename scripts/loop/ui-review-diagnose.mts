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
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { requireTokenValue, parsePositiveInteger } from "../_cli-primitives.mts";
import { detectRepoSlug, normalizeRepoSlug } from "@dev-loops/core/github/repo-slug";
import { diagnoseFailures } from "@dev-loops/core/loop/ui-review-diagnose";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mts";

/** The `loop info` script is a same-dir sibling (both live in scripts/loop/). */
export const LOOP_INFO_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "info.mts");

/** Bound a prior-stage result read, matching the PR diff fetch's maxBuffer. */
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

/** Read + parse a prior-stage result JSON, bounded. Returns null ONLY for a
 * genuinely OMITTED path (`file === undefined`); a SUPPLIED path that can't be
 * stat/read/parsed FAILS CLOSED (throws `parseError`). A supplied-but-unreadable
 * path silently nulled would let a stage proceed on an incomplete ledger. */
export function readResultJson(file, parseError) {
  if (file === undefined) return null;
  let size;
  try {
    size = statSync(file).size;
  } catch (err) {
    throw parseError(`cannot read ${file}: ${(err.message ?? err).toString()}`);
  }
  if (size > MAX_RESULT_BYTES) throw parseError(`${file} is too large (${size} bytes > ${MAX_RESULT_BYTES} cap)`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Reuse PR state from `loop info --pr --json` rather than re-fetching ad hoc. */
export function loadLoopInfo(pr, repo, cwd) {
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

const parseError = buildParseError(USAGE);

export function parseUiReviewDiagnoseCliArgs(argv) {
  const options = { help: false, pr: undefined, driveResult: undefined, repo: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      pr: { type: "string" },
      "drive-result": { type: "string" },
      repo: { type: "string" },
      out: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "pr") {
      options.pr = parsePositiveInteger(requireTokenValue(token, parseError), "--pr", parseError);
      continue;
    }
    if (token.name === "drive-result") {
      options.driveResult = requireTokenValue(token, parseError, { flagPattern: /^-/u });
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "out") { options.out = requireTokenValue(token, parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.pr === undefined) throw parseError("Missing required --pr");
  if (!options.driveResult) throw parseError("Missing required --drive-result");
  return options;
}

/** Shape the loop-info JSON into the emitted `pr` envelope. Surfaces the reviewed
 * head SHA (`headRefOid` -> `headSha`): Stage 4's inline poster needs a commit_id
 * and must detect the head advancing between diagnose and post. */
export function normalizePrInfo(info, pr) {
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
export function driveIncompleteReason(drive) {
  if (!(Array.isArray(drive?.steps) && drive.steps.length > 0)) {
    return (typeof drive?.stopReason === "string" && drive.stopReason) || "the drive ran 0 steps";
  }
  // Light profile: any cell the matrix expected but the drive did not capture makes the result unclean.
  const missing = Array.isArray(drive?.coverage?.missing) ? drive.coverage.missing : [];
  if (missing.length === 0) return null;
  const cell = (c) => `${c.state} ${c.viewport?.width}x${c.viewport?.height}${c.locale ? ` ${c.locale}` : ""}`;
  const listed = missing.slice(0, 5).map(cell).join(", ");
  return `light profile captured ${drive.coverage.captured?.length ?? 0} of ${drive.coverage.expected?.length ?? missing.length} expected cell(s); ${missing.length} missing (${listed}${missing.length > 5 ? ", ..." : ""})`;
}

function loadPrInfo(pr, repo, cwd) {
  return normalizePrInfo(loadLoopInfo(pr, repo, cwd), pr);
}

/** Fetch the PR's unified diff. A bounded read: the diff is the head-vs-base
 * patch the anchor mapping needs; no ad-hoc file/hunk API stitching. */
function loadPrDiff(pr, repo, cwd) {
  return ghSync(["pr", "diff", String(pr), "--repo", repo], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const options = parseUiReviewDiagnoseCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }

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
  const result = { ok: counts.total === 0 && driveIncomplete === null, pr, findings, counts, states, driveIncomplete };
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr, ok: result.ok, out: options.out });
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
