#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveBaseBranch } from "../lib/git-delta.mts";
import { extractIssueFromBranchSlug } from "@dev-loops/core/github/closing-ref-guard";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { PRE_PR_REVIEW_DISPOSITIONS, PRE_PR_REVIEW_VERDICTS, writePrePrReviewRecord } from "./_pre-pr-review-record.mts";
import { scanPrePrStaleSurface } from "./_pre-pr-stale-surface.mts";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mts";

const USAGE = `Usage: record-pre-pr-review.mjs --verdict <${PRE_PR_REVIEW_VERDICTS.join("|")}> --disposition <${PRE_PR_REVIEW_DISPOSITIONS.join("|")}> [--rationale-file <file>] [sweep flags]
       record-pre-pr-review.mjs --scan [sweep flags]
Sanctioned writer of the pre-PR review record (PRE-PR-BEFORE-FIRST-PUSH). Run it after the
pre-PR review and its fixes are committed. It reads the head from git (no head argument) and
writes <main-tmp-root>/pre-pr-review/<head>.json. \`pr create\` refuses with
pre_pr_review_missing when no valid record covers the branch head.
Before writing, it rescans base...HEAD (PRE-PR-STALE-SURFACE-SWEEP). A stale-surface hit is
advisory and never blocks the record; a git error or an empty range refuses.
Required:
  --verdict <v>        Reviewer verdict: ${PRE_PR_REVIEW_VERDICTS.join(" | ")}
  --disposition <d>    Act-list disposition: ${PRE_PR_REVIEW_DISPOSITIONS.join(" | ")}
  --rationale-file <path>  Required with rationale_recorded in record mode: a file with the reason for each declined
                       finding. The trimmed text is stored in the record as "rationale" (not integrity-bound).
Sweep flags:
  --scan               Print the sweep result and write nothing (paste it into the reviewer brief)
  --base <ref>         Base ref of base...HEAD (default: origin/<configured base branch>)
  --body-file <path>   PR body file to compare with the linked issue (pair with --issue)
  --issue <n>          Linked issue number (pair with --body-file)
  --no-linked-issue    The PR body is the spec (exclusive with --body-file and --issue). Refused on an
                       issue-<n> branch: the sweep needs --body-file and --issue there.
                       Record mode requires --body-file with --issue, or --no-linked-issue.
Output (stdout, JSON): { "ok": true, "head", "verdict", "disposition", "file" }
Scan output (stdout, JSON): { "ok", "head", "base", "staleSurfaceHits", "staleSurfaceTruncated", "truncatedNeedles" }
A broken settings file exits 1.
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

async function defaultBase(cwd: string) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(cwd) });
  return `origin/${resolveBaseBranch(config, { cwd })}`;
}

// A detached HEAD (`symbolic-ref -q` exits 1) means no branch, so no issue slug. Any other git failure rethrows so the guard never fails open.
function currentBranch(cwd: string) {
  // cast: execFileSync throws an Error with the exit status.
  try { return execFileSync("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides(), timeout: 30_000 }).trim(); } catch (error) { if ((error as { status?: number }).status === 1) return null; throw error; }
}

const refuse = (message: string, recovery: string) => Object.assign(parseError(message), { recovery });

const gitHead = (cwd: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides(), timeout: 30_000 }).trim();

interface Options extends OutputOptions {
  verdict?: string;
  disposition?: string;
  scan?: boolean;
  noLinkedIssue?: boolean;
  base?: string;
  bodyFile?: string;
  issue?: string;
  rationaleFile?: string;
}

interface Seams {
  cwd?: string;
  readIssueBody?: Parameters<typeof scanPrePrStaleSurface>[0]["readIssueBody"];
  resolveHead?: (cwd: string) => string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  verdict: { type: "string" },
  disposition: { type: "string" },
  scan: { type: "boolean", inline: "refuse" },
  "no-linked-issue": { type: "boolean", inline: "refuse" },
  base: { type: "string" },
  "body-file": { type: "string" },
  issue: { type: "string" },
  "rationale-file": { type: "string" },
};

// The rules between the options. A null ParseError keeps the parser errors without a usage hint.
function parse(argv: string[]) {
  const values = parseCommandArgs<Options>(argv, OPTIONS, null, { positionalLabel: null });
  if (values.help) return values;
  if (values.scan && (values.verdict || values.disposition)) throw parseError("--scan cannot be combined with --verdict or --disposition");
  if (!values.scan && (!values.verdict || !values.disposition)) throw parseError("pre-pr-review requires --verdict and --disposition (or --scan)");
  if (!values.scan && !PRE_PR_REVIEW_VERDICTS.includes(values.verdict!)) throw parseError(`--verdict must be one of ${PRE_PR_REVIEW_VERDICTS.join(", ")}`);
  if (!values.scan && !PRE_PR_REVIEW_DISPOSITIONS.includes(values.disposition!)) throw parseError(`--disposition must be one of ${PRE_PR_REVIEW_DISPOSITIONS.join(", ")}`);
  if (values.issue !== undefined) values.issue = String(parseIssueNumber(values.issue, parseError));
  if (Boolean(values.bodyFile) !== Boolean(values.issue)) throw parseError("--body-file and --issue come as a pair");
  if (values.noLinkedIssue && values.issue) throw parseError("--no-linked-issue cannot be combined with --body-file or --issue");
  if (!values.scan && !values.issue && !values.noLinkedIssue) throw parseError("record mode requires --body-file with --issue, or --no-linked-issue when the PR body is the spec");
  return values;
}

async function operate(values: Options, { cwd = process.cwd(), readIssueBody, resolveHead = gitHead }: Seams) {
  const branchIssue = values.noLinkedIssue ? extractIssueFromBranchSlug(currentBranch(cwd)) : null;
  if (branchIssue) throw refuse(`--no-linked-issue is refused on an issue-${branchIssue} branch: the stale-surface sweep compares the PR body with the issue only when --body-file is given (PRE-PR-STALE-SURFACE-SWEEP)`, `rerun with --body-file <pr-body-file> --issue ${branchIssue} instead of --no-linked-issue`);
  let rationale;
  if (!values.scan && values.disposition === "rationale_recorded") {
    const flag = values.rationaleFile;
    if (!flag) throw refuse("--disposition rationale_recorded requires --rationale-file <path> with the reason for each declined finding", "write the reason for each declined finding to a file and rerun with --rationale-file <file>");
    try { rationale = readFileSync(flag, "utf8").trim(); } catch (error) { throw refuse(`cannot read --rationale-file ${flag}: ${error instanceof Error ? error.message : String(error)}`, "rerun with --rationale-file <file> naming a readable file that holds the rationale"); }
    if (!rationale) throw refuse(`--rationale-file ${flag} is empty`, "write the reason for each declined finding to the file and rerun with --rationale-file <file>");
  }
  // The default is resolved with --base too: it loads the settings, so a broken file refuses before the write.
  const configured = await defaultBase(cwd);
  const base = values.base ?? configured;
  const head = resolveHead(cwd);
  const scan = await scanPrePrStaleSurface({ cwd, base, head, bodyFile: values.bodyFile, issue: values.issue, ...(readIssueBody ? { readIssueBody } : {}) });
  if (values.scan) return scan;
  const { record, file } = writePrePrReviewRecord({ cwd, verdict: values.verdict, disposition: values.disposition, rationale, expectedHead: head });
  return { ok: true, head: record.head, verdict: record.verdict, disposition: record.disposition, file };
}

const SHELL: CommandShell<Options, object, Seams> = { usage: `${USAGE}\n`, parse, operate, formatError: formatCliError, strictPaths: false };

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
