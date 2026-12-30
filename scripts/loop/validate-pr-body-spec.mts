#!/usr/bin/env node
/**
 * Validate that a PR body carries the invariants required to serve as the
 * lightweight spec-of-record: Objective/why, in-scope, explicit
 * non-goals, testable Acceptance criteria, Definition of done, and Open
 * questions/risks.
 *
 * Thin CLI wrapper (parallel to detect-issue-refinement-artifact.mjs): fetches
 * the PR body via `gh pr view <n> --json body` and runs the shared pure
 * validator `validatePrBodySpec` (reuses issue-refinement-artifact markdown
 * logic — no parallel validator). Fails closed (non-zero + per-section reason)
 * when any invariant is missing.
 */
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger, parsePrNumber, runChild } from "../_cli-primitives.mts";
import { loadInputPayload } from "./detect-issue-refinement-artifact.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { validatePrBodySpec } from "@dev-loops/core/loop/issue-refinement-artifact";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage:
  validate-pr-body-spec.mjs --repo <owner/name> --pr <number> [--expected-issue <n>]
  validate-pr-body-spec.mjs --input <path> [--expected-issue <n>]
Validate that a PR body carries the lightweight spec-of-record invariants
(Objective/why, In scope, Explicit non-goals, testable Acceptance criteria,
Definition of done, Open questions/risks, and — unless --no-issue is given —
a GitHub closing-keyword issue reference such as \`Closes #123\`, or a
\`Refs #123 [slice: <id>]\` slice line, which counts as the issue reference).
Required (exactly one):
  --repo <owner/name> --pr <number>   Fetch the PR body via gh and validate it
  --input <path>                      Path to a JSON file with { "body": "..." }
                                      (optional "repo" and "pr" fields are echoed
                                      back in the result when present)
Optional:
  --expected-issue <n>                Positive integer; the referenced closing
                                      or Refs slice issue(s) must include this number, else
                                      "closes_wrong_issue". Mutually exclusive
                                      with --no-issue.
  --no-issue                          Explicit issue-less mode (#1210): the PR
                                      is the sole artifact, so a closing-issue
                                      reference is FORBIDDEN rather than
                                      required — one present fails closed under
                                      "unexpected_closing_issue_reference".
                                      Mutually exclusive with --expected-issue.
Success output (stdout, JSON):
  {
    "ok": true | false,
    "checker": "validate-pr-body-spec",
    "repo": "owner/name" | null,
    "pr": 123 | null,
    "errors": [ { "code": "missing_...", "message": "..." } ],
    "sections": [...],
    "acItems": [...],
    "dodItems": [...],
    "closesIssues": [...]
  }
Exit: 0 when every invariant is present; 1 (fail closed) when any is missing.
Error output (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  repo?: string;
  pr?: number;
  input?: string;
  expectedIssue?: number;
  noIssue?: boolean;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  input: { type: "string" },
  "expected-issue": { type: "string" },
  "no-issue": { type: "boolean", inline: "ignore" },
};

export function parseValidatePrBodySpecCliArgs(argv: readonly string[]): Options {
  const args = parseCommandArgs<OutputOptions & { repo?: string; pr?: string; input?: string; expectedIssue?: string; noIssue?: boolean }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: Options = { help: false, noIssue: false, ...args, repo: args.repo?.trim(), input: args.input?.trim(), pr: undefined, expectedIssue: undefined };
  if (options.help) return options;
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  if (args.expectedIssue !== undefined) options.expectedIssue = parsePositiveInteger(args.expectedIssue, "--expected-issue", parseError);
  if (options.noIssue && Number.isInteger(options.expectedIssue)) {
    throw parseError("--no-issue is mutually exclusive with --expected-issue; provide exactly one issue-linkage mode");
  }
  const hasInput = typeof options.input === "string" && options.input.length > 0;
  const hasAnyRemote = (typeof options.repo === "string" && options.repo.length > 0) || Number.isInteger(options.pr);
  const hasRemotePair = typeof options.repo === "string" && options.repo.length > 0 && Number.isInteger(options.pr);
  // --input and the remote mode are mutually exclusive input sources: a stray
  // --repo/--pr alongside --input must fail closed, not be silently ignored.
  if (hasInput && hasAnyRemote) {
    throw parseError("--input is mutually exclusive with --repo/--pr; provide exactly one input mode");
  }
  if (hasInput === hasRemotePair) {
    throw parseError("Provide exactly one of --input <path> or --repo <owner/name> --pr <number>");
  }
  return options;
}

async function fetchPrBody({ repo, pr }: { repo: string; pr: number }, { env = process.env, ghCommand = "gh" } = {}) {
  const result = await runChild(
    ghCommand,
    ["pr", "view", String(pr), "--repo", repo, "--json", "body"],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout, { label: "gh pr view" });
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid gh pr view payload: missing body");
  }
  return typeof payload.body === "string" ? payload.body : "";
}

export async function validatePrBodySpecFromOptions(options: Options, { env = process.env, ghCommand = "gh" } = {}) {
  if (typeof options.input === "string" && options.input.length > 0) {
    const payload = await loadInputPayload(options.input);
    const body = typeof payload.body === "string" ? payload.body : "";
    const repo = typeof payload.repo === "string" ? payload.repo : options.repo ?? null;
    const pr = Number.isInteger(payload.pr) ? payload.pr : options.pr ?? null;
    return { ...validatePrBodySpec({ body, expectedIssue: options.expectedIssue ?? null, issueLess: options.noIssue }), repo, pr };
  }
  parseRepoSlug(options.repo);
  // casts: the parser requires both without --input.
  const body = await fetchPrBody({ repo: options.repo as string, pr: options.pr as number }, { env, ghCommand });
  return {
    ...validatePrBodySpec({ body, expectedIssue: options.expectedIssue ?? null, issueLess: options.noIssue }),
    repo: options.repo,
    pr: options.pr,
  };
}

// Fail closed: a body that misses an invariant has result.ok=false, which exits 1.
const SHELL: CommandShell<Options, Awaited<ReturnType<typeof validatePrBodySpecFromOptions>>> = {
  usage: `${USAGE}\n`,
  parse: parseValidatePrBodySpecCliArgs,
  operate: (options, { env, ghCommand }) => validatePrBodySpecFromOptions(options, { env, ghCommand }),
  formatError: (error) => formatCliError(error),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
