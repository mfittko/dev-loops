#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadDevLoopConfig, resolveBaseBranch } from "@dev-loops/core/config";
import { extractIssueFromBranchSlug } from "@dev-loops/core/github/closing-ref-guard";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseIssueNumber } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";
import { PRE_PR_REVIEW_DISPOSITIONS, PRE_PR_REVIEW_VERDICTS, PRE_PR_SELF_CHECK_MISSING, readSelfCheckFile, writePrePrReviewRecord } from "./_pre-pr-review-record.mjs";
import { requiredSelfCheckIds } from "./_self-check-items.mjs";
import { PRE_PR_STALE_SURFACE_UNADDRESSED, readSkipsFile, requireStaleSurfaceAddressed, scanPrePrStaleSurface } from "./_pre-pr-stale-surface.mjs";
import { gitEnvNoDirOverrides, resolveRepoRoot } from "./_repo-root-resolver.mjs";

const USAGE = `Usage: record-pre-pr-review.mjs --verdict <${PRE_PR_REVIEW_VERDICTS.join("|")}> --disposition <${PRE_PR_REVIEW_DISPOSITIONS.join("|")}> --self-check-file <file> [--rationale-file <file>] [sweep flags]
       record-pre-pr-review.mjs --scan [sweep flags]
Sanctioned writer of the pre-PR review record (PRE-PR-BEFORE-FIRST-PUSH). Run it after the
pre-PR review and its fixes are committed. It reads the head from git (no head argument) and
writes <main-tmp-root>/pre-pr-review/<head>.json. \`pr create\` refuses with
pre_pr_review_missing when no valid record covers the branch head.
Before writing, it rescans base...HEAD (PRE-PR-STALE-SURFACE-SWEEP) and refuses with
pre_pr_stale_surface_unaddressed while a hit is neither fixed nor skipped with a reason.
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
  --skips-file <path>  JSON array of { "site": "<file>|<file>:<line>|<file>:<a>-<b>", "reason": "<non-empty>" }
Self-check (record mode, PRE-PR-DEVELOPER-SELF-CHECK):
  --self-check-file <path>  Required. JSON array of { "id", "status": "done"|"na", "evidence": "<non-empty>" }
                       covering every constraint id of the developer brief selfCheck: one "angle:<name>" per
                       draft_gate angle resolved for the base...HEAD changed paths (the first 8 recommended angles, in
                       recommendation order), plus each developer-checklist id of the selected angles (at most 19 with the shipped defaults;
                       P2, CS1 and CS2 are the finalStep ids, a fixed list in code), in config order. The angle ids
                       come from base...HEAD at record time and can differ from the brief: rerun the brief with --paths set to the
                       actual changed paths first. The evidence states what was done while writing (test names, synced files).
                       Any violation refuses with pre_pr_self_check_missing; PRE-PR-DEVELOPER-SELF-CHECK lists every cause.
                       The entries are stored in the record.
Output (stdout, JSON): { "ok": true, "head", "verdict", "disposition", "file" }
Scan output (stdout, JSON): { "ok", "head", "base", "staleSurfaceHits", "staleSurfaceTruncated", "truncatedNeedles" }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = buildParseError(USAGE);

async function defaultBase(cwd) {
  let config = null;
  try { ({ config } = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(cwd) })); } catch { config = null; }
  return `origin/${resolveBaseBranch(config, { cwd })}`;
}

// A detached HEAD (`symbolic-ref -q` exits 1) means no branch, so no issue slug. Any other git failure rethrows so the guard never fails open.
function currentBranch(cwd) {
  try { return execFileSync("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides(), timeout: 30_000 }).trim(); } catch (error) { if (error?.status === 1) return null; throw error; }
}

const refuse = (message, recovery) => Object.assign(parseError(message), { recovery });

const gitHead = (cwd) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: gitEnvNoDirOverrides(), timeout: 30_000 }).trim();

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), readIssueBody, resolveHead = gitHead } = {}) {
  try {
    const { values } = parseArgs({ args: argv, options: { help: { type: "boolean", short: "h" }, verdict: { type: "string" }, disposition: { type: "string" }, scan: { type: "boolean" }, "no-linked-issue": { type: "boolean" }, base: { type: "string" }, "body-file": { type: "string" }, issue: { type: "string" }, "skips-file": { type: "string" }, "self-check-file": { type: "string" }, "rationale-file": { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS }, strict: true });
    if (values.help) { stdout.write(`${USAGE}\n`); return 0; }
    if (values.scan && (values.verdict || values.disposition)) throw parseError("--scan cannot be combined with --verdict or --disposition");
    if (!values.scan && (!values.verdict || !values.disposition)) throw parseError("pre-pr-review requires --verdict and --disposition (or --scan)");
    if (!values.scan && !PRE_PR_REVIEW_VERDICTS.includes(values.verdict)) throw parseError(`--verdict must be one of ${PRE_PR_REVIEW_VERDICTS.join(", ")}`);
    if (!values.scan && !PRE_PR_REVIEW_DISPOSITIONS.includes(values.disposition)) throw parseError(`--disposition must be one of ${PRE_PR_REVIEW_DISPOSITIONS.join(", ")}`);
    const issue = values.issue === undefined ? undefined : String(parseIssueNumber(values.issue, parseError));
    if (Boolean(values["body-file"]) !== Boolean(values.issue)) throw parseError("--body-file and --issue come as a pair");
    if (values["no-linked-issue"] && values.issue) throw parseError("--no-linked-issue cannot be combined with --body-file or --issue");
    if (!values.scan && !values.issue && !values["no-linked-issue"]) throw parseError("record mode requires --body-file with --issue, or --no-linked-issue when the PR body is the spec");
    const branchIssue = values["no-linked-issue"] ? extractIssueFromBranchSlug(currentBranch(cwd)) : null;
    if (branchIssue) throw refuse(`--no-linked-issue is refused on an issue-${branchIssue} branch: the stale-surface sweep compares the PR body with the issue only when --body-file is given (PRE-PR-STALE-SURFACE-SWEEP)`, `rerun with --body-file <pr-body-file> --issue ${branchIssue} instead of --no-linked-issue`);
    let rationale;
    if (!values.scan && values.disposition === "rationale_recorded") {
      const flag = values["rationale-file"];
      if (!flag) throw refuse("--disposition rationale_recorded requires --rationale-file <path> with the reason for each declined finding", "write the reason for each declined finding to a file and rerun with --rationale-file <file>");
      try { rationale = readFileSync(flag, "utf8").trim(); } catch (error) { throw refuse(`cannot read --rationale-file ${flag}: ${error.message}`, "rerun with --rationale-file <file> naming a readable file that holds the rationale"); }
      if (!rationale) throw refuse(`--rationale-file ${flag} is empty`, "write the reason for each declined finding to the file and rerun with --rationale-file <file>");
    }
    const output = { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr };
    const base = values.base ?? await defaultBase(cwd);
    const head = resolveHead(cwd); // one read: the scan, the self-check and the record all name this head
    const scan = await scanPrePrStaleSurface({ cwd, base, head, bodyFile: values["body-file"], issue, ...(readIssueBody ? { readIssueBody } : {}) });
    if (values.scan) return emitResult(scan, output);
    requireStaleSurfaceAddressed(scan, readSkipsFile(values["skips-file"]));
    const selfCheck = readSelfCheckFile(values["self-check-file"], await requiredSelfCheckIds(resolveRepoRoot(cwd), base, head));
    const { record, file } = writePrePrReviewRecord({ cwd, verdict: values.verdict, disposition: values.disposition, selfCheck, rationale, expectedHead: head });
    return emitResult({ ok: true, head: record.head, verdict: record.verdict, disposition: record.disposition, file }, output);
  } catch (error) {
    const envelope = JSON.parse(formatCliError(error));
    if (error?.code === PRE_PR_STALE_SURFACE_UNADDRESSED || error?.code === PRE_PR_SELF_CHECK_MISSING) envelope.code = error.code;
    stderr.write(`${JSON.stringify(envelope)}\n`);
    return 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  runCli().then((code) => { process.exitCode = code; });
}
