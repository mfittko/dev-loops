#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mjs";
import { parseIssueNumber, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseArgs } from "node:util";
import {
  detectIssueRefinementArtifact,
  REFINEMENT_SOURCE,
  renderPrChecklistSections,
} from "@dev-loops/core/loop/issue-refinement-artifact";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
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
const parseError = buildParseError(USAGE);
export function parseDetectIssueRefinementArtifactCliArgs(argv) {
  const options = {
    help: false,
    repo: undefined,
    issue: undefined,
    input: undefined,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      issue: { type: "string" },
      input: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "issue") {
      options.issue = parseIssueNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "input") {
      options.input = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  const hasInput = typeof options.input === "string" && options.input.length > 0;
  const hasRemote = typeof options.repo === "string" && options.repo.length > 0 && Number.isInteger(options.issue);
  if (hasInput === hasRemote) {
    throw parseError("Provide exactly one of --input <path> or --repo <owner/name> --issue <number>");
  }
  return options;
}
export async function fetchIssueBody(
  { repo, issue },
  { env = process.env, ghCommand = "gh", runChild: childRunner = runChild } = {},
) {
  const result = await childRunner(
    ghCommand,
    ["issue", "view", String(issue), "--repo", repo, "--json", "body"],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout, { label: "gh issue view" });
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid gh issue view payload: missing body");
  }
  return typeof payload.body === "string" ? payload.body : "";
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
export async function runCli(
  argv = process.argv.slice(2),
  { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh" } = {},
) {
  let options;
  try {
    options = parseDetectIssueRefinementArtifactCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    return 1;
  }
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const result = await detectIssueRefinementArtifactFromOptions(options, { env, ghCommand });
    return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  const code = await runCli();
  if (code !== 0) {
    process.exitCode = code;
  }
}
