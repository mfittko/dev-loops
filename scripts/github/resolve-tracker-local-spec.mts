#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { resolveTrackerAdapter } from "@dev-loops/core/tracker";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE,runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
interface ResolveOptions extends OutputOptions {
  help: boolean;
  repo?: string;
  issue?: number;
  issueUrl?: string;
}
const USAGE = `Usage: resolve-tracker-local-spec.mjs (--repo <owner/name> --issue <number> | --issue-url <github-issue-url>)
Resolve the canonical tracker-backed local spec bundle from one GitHub issue reference.
This helper is intentionally bounded to the GitHub-backed tracker path and does not
create or read docs/phases/phase-<n>.md.
Allowed inputs:
  --repo <owner/name>      Repository slug (must be paired with --issue)
  --issue <number>         Issue number (must be paired with --repo)
  --issue-url <url>        Full GitHub issue URL (alternative to --repo/--issue)
Success output (stdout, JSON):
  {
    "ok": true,
    "repo": "owner/name",
    "issue": 85,
    "issueUrl": "https://github.com/owner/repo/issues/85",
    "state": "OPEN"|"CLOSED",
    "title": "...",
    "body": "...",
    "canonicalSpecSource": "tracker_issue",
    "localImplementationMode": "tracker_backed",
    "localPhaseDocAllowed": false,
    "stateSync": "tracker_issue_is_canonical"
  }
Error output (stderr, JSON):
  Argument/usage errors:
    ${JQ_OUTPUT_ERROR_ENVELOPE}
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => Object.assign(new Error(message), { usage: USAGE });
export function parseGitHubIssueUrl(value: string) {
  let parsedUrl;
  try {
    parsedUrl = new URL(value);
  } catch {
    throw parseError("--issue-url must be a valid GitHub issue URL");
  }
  if (!/^https?:$/i.test(parsedUrl.protocol) || parsedUrl.hostname.toLowerCase() !== "github.com") {
    throw parseError("--issue-url must be a valid GitHub issue URL");
  }
  const [owner, name, issueMarker, issueNumber, ...rest] = parsedUrl.pathname.split("/").filter(Boolean);
  if (rest.length > 0 || issueMarker !== "issues") {
    throw parseError("--issue-url must be a valid GitHub issue URL");
  }
  const repo = `${owner ?? ""}/${name ?? ""}`;
  try {
    parseRepoSlug(repo, { errorMessage: "--issue-url must be a valid GitHub issue URL" });
  } catch (error) {
    throw parseError("--issue-url must be a valid GitHub issue URL");
  }
  if (!/^\d+$/.test(issueNumber ?? "") || Number(issueNumber) === 0) {
    throw parseError("--issue-url must be a valid GitHub issue URL");
  }
  return {
    repo,
    issue: Number(issueNumber),
  };
}
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  "issue-url": { type: "string" },
};

export function parseResolveTrackerLocalSpecCliArgs(argv: readonly string[]): ResolveOptions {
  const { repo, issue, issueUrl, help, ...rest } =
    parseCommandArgs<Partial<Omit<ResolveOptions, "issue">> & { issue?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: ResolveOptions = { help: false, repo: undefined, issue: undefined, issueUrl: undefined, ...rest };
  if (help) return { ...options, help };
  options.repo = repo?.trim();
  if (issue !== undefined) options.issue = parseIssueNumber(issue, parseError);
  options.issueUrl = issueUrl?.trim();
  const usingIssueUrl = typeof options.issueUrl === "string";
  const usingRepoIssue = options.repo !== undefined || options.issue !== undefined;
  if (usingIssueUrl && usingRepoIssue) {
    throw parseError("Use either --issue-url <url> or --repo <owner/name> with --issue <number>, but not both");
  }
  if (!usingIssueUrl && (options.repo === undefined || options.issue === undefined)) {
    throw parseError("Tracker spec resolution requires either --issue-url <url> or both --repo <owner/name> and --issue <number>");
  }
  if (usingIssueUrl) {
    return { ...options, ...parseGitHubIssueUrl(options.issueUrl!) };
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
function readIssuePayload(issue: Partial<Record<"id" | "title" | "body" | "url" | "state", unknown>> | null | undefined) {
  if (!issue || typeof issue !== "object") {
    throw new Error("Invalid tracker issue payload: expected object");
  }
  const number = issue.id;
  const title = issue.title;
  const body = issue.body;
  const url = issue.url;
  const state = issue.state;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) {
    throw new Error("Invalid tracker issue payload: missing positive issue number");
  }
  if (typeof title !== "string") {
    throw new Error("Invalid tracker issue payload: missing title");
  }
  if (typeof url !== "string" || url.length === 0) {
    throw new Error("Invalid tracker issue payload: missing issue URL");
  }
  if (typeof state !== "string" || state.length === 0) {
    throw new Error("Invalid tracker issue payload: missing state");
  }
  return {
    number,
    title,
    body: typeof body === "string" ? body : "",
    url,
    // Uppercase for output back-compat: the tracker adapter normalizes issue
    // state to lowercase (provider-agnostic), but this tool's documented
    // output (and its callers) expect gh's original OPEN/CLOSED casing.
    state: state.toUpperCase(),
  };
}
export async function resolveTrackerLocalSpec(
  { repo, issue }: { repo: string; issue: number },
  { env = process.env, ghCommand = "gh", tracker = resolveTrackerAdapter({}, { env, ghCommand }) }: { env?: NodeJS.ProcessEnv; ghCommand?: string; tracker?: ReturnType<typeof resolveTrackerAdapter> } = {},
) {
  const { owner, name } = parseRepoSlug(repo);
  const canonicalRepo = `${owner}/${name}`;
  const issuePayload = await tracker.getIssue({ repo: canonicalRepo, id: issue });
  const resolvedIssue = readIssuePayload(issuePayload);
  return {
    ok: true,
    repo: canonicalRepo,
    issue: resolvedIssue.number,
    issueUrl: resolvedIssue.url,
    state: resolvedIssue.state,
    title: resolvedIssue.title,
    body: resolvedIssue.body,
    canonicalSpecSource: "tracker_issue",
    localImplementationMode: "tracker_backed",
    localPhaseDocAllowed: false,
    stateSync: "tracker_issue_is_canonical",
  };
}
async function resolveFromConfig(options: ResolveOptions, { env, ghCommand }: CommandContext) {
  // Best-effort config load so `tracker.provider` (default "github") is
  // honored; a broken/missing config falls back to the built-in github
  // provider, matching this tool's pre-#1408 behavior exactly.
  const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
  const tracker = resolveTrackerAdapter(errors.length === 0 ? config : {}, { env, ghCommand });
  return resolveTrackerLocalSpec(
    // `!`: the parser requires --repo and --issue, or the issue URL that gives both.
    { repo: options.repo!, issue: options.issue! },
    { env, ghCommand, tracker },
  );
}
const SHELL: CommandShell<ResolveOptions, unknown> = {
  usage: `${USAGE}\n`,
  parse: parseResolveTrackerLocalSpecCliArgs,
  operate: resolveFromConfig,
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
