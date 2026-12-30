#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber } from "../_cli-primitives.mts";
import { fetchIssueBody } from "./_issue-refinement-reader.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  detectIssueRefinementArtifact,
  REFINEMENT_SOURCE,
  renderPrChecklistSections,
} from "@dev-loops/core/loop/issue-refinement-artifact";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";
const USAGE = `Usage:
  detect-issue-refinement-artifact.mjs --repo <owner/name> --issue <number>
  detect-issue-refinement-artifact.mjs --input <path>
Detect whether a GitHub issue carries the refinement floor: the
authoritative AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue) + an explicit
Non-goals section, or a complete linked refinement doc (#1951).
Required (exactly one):
  --repo <owner/name>   Repository slug (e.g. owner/name)
  --issue <number>      Issue number
  --input <path>        Path to a JSON file with { "repo", "issue", "body" }
Success output (stdout, JSON):
  {
    "ok": true,
    "repo": "owner/name",
    "issue": 532,
    "source": "issue-body-matrix" | "linked-doc" | "missing",
    "hasACs": true | false,
    "acItems": [...],
    "dodItems": [...],
    "linkedDoc": { "found": true, "path": "...", "reason": "..." },
    "finding": "missing_refinement_artifact" | "missing_ac_dod_matrix" | "malformed_ac_dod_matrix" | "missing_explicit_non_goals" | null,
    "reason": "..."
  }
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
${JQ_OUTPUT_USAGE}`.trim();
const OPTIONS = { ...COMMAND_OPTIONS, repo: { type: "string" }, issue: { type: "string" }, input: { type: "string" } };
export function parseDetectIssueRefinementArtifactCliArgs(argv) {
  const parseError = buildParseError(USAGE);
  const options = parseCommandArgs(argv, OPTIONS, parseError, { positionalLabel: null });
  if (options.help) return options;
  options.repo = options.repo?.trim();
  options.input = options.input?.trim();
  if (options.issue !== undefined) options.issue = parseIssueNumber(options.issue, parseError);
  const hasInput = typeof options.input === "string" && options.input.length > 0;
  const hasRemote = typeof options.repo === "string" && options.repo.length > 0 && Number.isInteger(options.issue);
  if (hasInput === hasRemote) {
    throw parseError("Provide exactly one of --input <path> or --repo <owner/name> --issue <number>");
  }
  return options;
}
/**
 * The PR body with its Acceptance criteria, Definition of done and Merge conditions line rendered from the issue matrix
 * (`pr create`, `edit-pr --body`, `edit-pr --body-file` and `edit-pr --sync-checklists`). An unreadable issue or a slice the matrix does not name throws, the latter
 * with `recovery`. An issue with no valid matrix leaves the body unchanged: the pre-PR scan reports that matrix hit.
 */
export async function renderPrBodyFromIssue({ prBody, repo, issue, recovery, strictMatrix = false }, fetchOptions) {
  let issueBody;
  try {
    issueBody = await fetchIssueBody({ repo, issue }, fetchOptions);
  } catch (error) {
    throw new Error(`cannot read issue ${issue} to render the Acceptance criteria and Definition of done sections: ${error.message}. Recovery: check \`gh auth status\` and the issue number, then rerun.`, { cause: error });
  }
  try {
    return renderPrChecklistSections({ prBody, issueBody, issue });
  } catch (error) {
    // `strictMatrix` (edit-pr --sync-checklists) has no pre-PR scan to report the matrix, so it refuses.
    if (error.code === "MALFORMED_MATRIX_SOURCE" && strictMatrix) throw new Error(`${error.message}. Recovery: fix the issue matrix with \`issue edit\`, then rerun the sync.`, { cause: error });
    if (error.code === "MALFORMED_MATRIX_SOURCE") return prBody;
    if (error.code === "SLICE_UNRESOLVED") throw new Error(`${error.message}. Recovery: ${recovery}`, { cause: error });
    throw error;
  }
}
export async function loadInputPayload(inputPath) {
  const text = await readFile(inputPath, "utf8");
  const payload = parseJsonText(text, { label: `input file ${inputPath}` });
  if (!payload || typeof payload !== "object") {
    throw new Error(`Input file ${inputPath} must be a JSON object`);
  }
  return payload;
}
// A linked doc counts only when it exists under the repo root (same resolver as the grill-state CLI).
export function repoLinkedDocResolver(cwd = process.cwd()) {
  const repoRoot = resolveRepoRoot(cwd);
  return (p) => existsSync(path.isAbsolute(p) ? p : path.resolve(repoRoot, p));
}
function toOutput(repo, issue, artifact) {
  return {
    ok: true,
    repo: repo ?? null,
    issue: issue ?? null,
    source: artifact.source,
    hasACs: artifact.hasACs,
    acItems: artifact.acItems,
    dodItems: artifact.dodItems,
    linkedDoc: artifact.linkedDoc,
    sections: artifact.sections,
    finding: artifact.finding,
    reason: artifact.reason,
    sources: REFINEMENT_SOURCE,
  };
}
export async function detectIssueRefinementArtifactFromOptions(options, { env = process.env, ghCommand = "gh" } = {}) {
  if (typeof options.input === "string" && options.input.length > 0) {
    const payload = await loadInputPayload(options.input);
    const body = typeof payload.body === "string" ? payload.body : "";
    const issue = Number.isInteger(payload.issue) ? payload.issue : options.issue ?? null;
    const repo = typeof payload.repo === "string" ? payload.repo : options.repo ?? null;
    const artifact = detectIssueRefinementArtifact({ body, resolveLinkedDoc: repoLinkedDocResolver() });
    return toOutput(repo, issue, artifact);
  }
  if (typeof options.repo === "string" && options.repo.length > 0 && Number.isInteger(options.issue)) {
    parseRepoSlug(options.repo);
    const body = await fetchIssueBody({ repo: options.repo, issue: options.issue }, { env, ghCommand });
    const artifact = detectIssueRefinementArtifact({ body, resolveLinkedDoc: repoLinkedDocResolver() });
    return toOutput(options.repo, options.issue, artifact);
  }
  throw new Error("detect-issue-refinement-artifact requires either --input <path> or --repo/--issue");
}
const SHELL = {
  usage: `${USAGE}\n`,
  parse: parseDetectIssueRefinementArtifactCliArgs,
  operate: (options, { env, ghCommand }) => detectIssueRefinementArtifactFromOptions(options, { env, ghCommand }),
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
