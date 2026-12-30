#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun, parseJsonText } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger, runChild } from "../_cli-primitives.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { addSubIssue, readSubIssues, reorderSubIssue } from "@dev-loops/core/github/issue-ops";
import { COMMAND_OPTIONS, JQ_OUTPUT_ERROR_ENVELOPE, JQ_OUTPUT_USAGE,runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
type SubIssueCommand = "list" | "add" | "reorder" | "verify";
interface SubIssueOptions extends OutputOptions {
  help: boolean;
  command?: SubIssueCommand;
  repo?: string;
  issue?: number;
  child?: number;
  order?: number[];
  expected?: number[];
  ordered?: boolean;
}
interface VerifyRequest {
  repo: string;
  issue: number;
  expected: number[];
  ordered?: boolean;
}
interface SubIssue {
  id: number;
  number: number;
  title: string;
  state: "open" | "closed";
}
type GhIo = { env?: NodeJS.ProcessEnv; ghCommand?: string };
type ParsedSubIssues = Partial<Omit<SubIssueOptions, "issue" | "child" | "order" | "expected">> & { issue?: string; child?: string; order?: string; expected?: string };
const USAGE = `Usage: manage-sub-issues.mjs <command> --repo <owner/name> --issue <number> [options]
Deterministic helper for reading, linking, ordering, and verifying GitHub sub-issue trees.
Commands:
  list    List sub-issues of a parent issue
  add     Add a child issue as a sub-issue of a parent
  reorder Set the execution order of sub-issues
  verify  Verify the sub-issue tree state matches expectations
Common required options:
  --repo <owner/name>      Repository slug (e.g. owner/repo)
  --issue <number>         Parent issue number
add options:
  --child <number>         Child issue number to add as sub-issue
reorder options:
  --order <n1,n2,...>      Comma-separated issue numbers in the desired execution order (highest priority first)
verify options:
  --expected <n1,n2,...>   Comma-separated expected sub-issue numbers
  --ordered                Also verify that order matches exactly (optional)
Success output (stdout, JSON):
  list:
    { "ok": true, "repo": "owner/name", "issue": N, "command": "list",
      "subIssues": [{ "number": M, "title": "...", "state": "open"|"closed", "id": ID }, ...] }
  add:
    { "ok": true, "repo": "owner/name", "issue": N, "command": "add", "child": M }
  reorder:
    { "ok": true, "repo": "owner/name", "issue": N, "command": "reorder", "order": [n1, n2, ...] }
  verify:
    { "ok": true, "repo": "owner/name", "issue": N, "command": "verify",
      "verified": true|false, "expected": [...], "actual": [...],
      "missing": [...], "unexpected": [...] }
    When --ordered is set and sets match but order differs, also includes "orderMismatch": true
Error output (stderr, JSON):
  Argument/usage errors:
    ${JQ_OUTPUT_ERROR_ENVELOPE}
  gh/runtime failures:
    { "ok": false, "error": "...", "recovery"?: "..." }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);
function parseIssueList(value: string) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw parseError("Issue list must be a non-empty comma-separated list of positive integers");
  }
  const parts = value.split(",").map((s) => s.trim());
  if (parts.some((p) => !/^\d+$/.test(p) || Number(p) === 0)) {
    throw parseError("Issue list must contain only positive integers");
  }
  const numbers = parts.map(Number);
  const seen = new Set();
  for (const n of numbers) {
    if (seen.has(n)) {
      throw parseError(`Duplicate issue number in list: ${n}`);
    }
    seen.add(n);
  }
  return numbers;
}
const VALID_COMMANDS: readonly SubIssueCommand[] = ["list", "add", "reorder", "verify"];
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  issue: { type: "string" },
  child: { type: "string" },
  order: { type: "string" },
  expected: { type: "string" },
  ordered: { type: "boolean", inline: "ignore" },
};
export function parseManageSubIssuesCliArgs(argv: readonly string[]): SubIssueOptions {
  const args = [...argv];
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
    return { help: true };
  }
  const word = args.shift();
  const command = VALID_COMMANDS.find((known) => known === word);
  if (command === undefined) {
    throw parseError(`Unknown command: ${word}. Valid commands: ${VALID_COMMANDS.join(", ")}`);
  }
  const { repo, issue, child, order, expected, ...rest } = parseCommandArgs<ParsedSubIssues>(args, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: SubIssueOptions = { command, repo: undefined, issue: undefined, child: undefined, order: undefined, expected: undefined, ordered: false, ...rest, help: rest.help ?? false };
  if (options.help) return options;
  options.repo = repo?.trim();
  if (issue !== undefined) options.issue = parsePositiveInteger(issue, "Issue number", parseError);
  if (child !== undefined) options.child = parsePositiveInteger(child, "Issue number", parseError);
  if (order !== undefined) options.order = parseIssueList(order);
  if (expected !== undefined) options.expected = parseIssueList(expected);
  if (options.repo === undefined || options.issue === undefined) {
    throw parseError("Both --repo <owner/name> and --issue <number> are required");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (command === "list") {
    if (options.child !== undefined) {
      throw parseError("The list command does not accept --child");
    }
    if (options.order !== undefined) {
      throw parseError("The list command does not accept --order");
    }
    if (options.expected !== undefined) {
      throw parseError("The list command does not accept --expected");
    }
    if (options.ordered) {
      throw parseError("The list command does not accept --ordered");
    }
  }
  if (command === "add") {
    if (options.child === undefined) {
      throw parseError("The add command requires --child <number>");
    }
    if (options.order !== undefined) {
      throw parseError("The add command does not accept --order");
    }
    if (options.expected !== undefined) {
      throw parseError("The add command does not accept --expected");
    }
    if (options.ordered) {
      throw parseError("The add command does not accept --ordered");
    }
  }
  if (command === "reorder") {
    if (options.order === undefined) {
      throw parseError("The reorder command requires --order <n1,n2,...>");
    }
    if (options.child !== undefined) {
      throw parseError("The reorder command does not accept --child");
    }
    if (options.expected !== undefined) {
      throw parseError("The reorder command does not accept --expected");
    }
    if (options.ordered) {
      throw parseError("The reorder command does not accept --ordered");
    }
  }
  if (command === "verify") {
    if (options.expected === undefined) {
      throw parseError("The verify command requires --expected <n1,n2,...>");
    }
    if (options.child !== undefined) {
      throw parseError("The verify command does not accept --child");
    }
    if (options.order !== undefined) {
      throw parseError("The verify command does not accept --order");
    }
  }
  return options;
}
function normalizeSubIssue(raw: unknown): SubIssue | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const { id, number, title, state: rawState } = raw as Partial<Record<keyof SubIssue, unknown>>;
  const state = typeof rawState === "string" ? rawState.toLowerCase() : null;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    return null;
  }
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) {
    return null;
  }
  if (state !== "open" && state !== "closed") {
    return null;
  }
  return { id, number, title: typeof title === "string" ? title : "", state };
}

async function listSubIssues(repo: string, issue: number, { env }: GhIo) {
  const payload = await readSubIssues({ repo, issue }, { env });
  if (!Array.isArray(payload)) {
    throw new Error("Invalid sub-issues payload: expected an array");
  }
  return payload.map(normalizeSubIssue).filter((entry) => entry !== null);
}
// The database id that the sub-issue writes take. gh-wire has no read that gives it, so this stays on `gh`.
async function getIssueId(repo: string, issueNumber: number, { env, ghCommand }: Required<GhIo>) {
  const path = `repos/${repo}/issues/${issueNumber}`;
  const result = await runChild(ghCommand, ["api", path], env, undefined, { timeoutMs: 30_000 });
  if (result.code !== 0) {
    throw new Error(`gh api command failed for ${path}: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
  // cast: the shape of the answer is checked on the next line.
  const id = (parseJsonText(result.stdout) as { id?: unknown } | null)?.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw new Error(`Could not resolve id for issue #${issueNumber}`);
  }
  return id;
}
export async function runList({ repo, issue }: { repo: string; issue: number }, { env = process.env }: GhIo = {}) {
  const subIssues = await listSubIssues(repo, issue, { env });
  return {
    ok: true,
    repo,
    issue,
    command: "list",
    subIssues: subIssues.map(({ number, title, state, id }) => ({ number, title, state, id })),
  };
}
export async function runAdd({ repo, issue, child }: { repo: string; issue: number; child: number }, { env = process.env, ghCommand = "gh" }: GhIo = {}) {
  const childId = await getIssueId(repo, child, { env, ghCommand });
  await addSubIssue({ repo, issue, subIssueId: childId }, { env });
  return {
    ok: true,
    repo,
    issue,
    command: "add",
    child,
  };
}
export async function runReorder({ repo, issue, order }: { repo: string; issue: number; order: number[] }, { env = process.env }: GhIo = {}) {
  const subIssues = await listSubIssues(repo, issue, { env });
  const idByNumber = new Map(subIssues.map((si) => [si.number, si.id]));
  for (const n of order) {
    if (!idByNumber.has(n)) {
      throw new Error(`Issue #${n} is not a sub-issue of #${issue}`);
    }
  }
  // GitHub's priority endpoint rejects after_id=0 (the "no predecessor" cursor)
  // with an HTTP 500. To place the first requested item at the head, move it
  // before the current head instead — or skip the call entirely if it's
  // already there.
  // `!`: every ordered number is a sub-issue, so the list holds a head and each id.
  const ids = order.map((n) => idByNumber.get(n)!);
  for (const [index, subIssueId] of ids.entries()) {
    if (index > 0) {
      await reorderSubIssue({ repo, issue, subIssueId, afterId: ids[index - 1]! }, { env });
    } else if (subIssueId !== subIssues[0]!.id) {
      // Already at the head means no call.
      await reorderSubIssue({ repo, issue, subIssueId, beforeId: subIssues[0]!.id }, { env });
    }
  }
  return {
    ok: true,
    repo,
    issue,
    command: "reorder",
    order,
  };
}
export function computeVerifyResult({ repo, issue, expected, ordered, subIssues }: VerifyRequest & { subIssues: { number: number }[] }) {
  const actualNumbers = subIssues.map((si) => si.number);
  const expectedCounts = new Map<number, number>();
  const actualCounts = new Map<number, number>();
  for (const number of expected) {
    expectedCounts.set(number, (expectedCounts.get(number) ?? 0) + 1);
  }
  for (const number of actualNumbers) {
    actualCounts.set(number, (actualCounts.get(number) ?? 0) + 1);
  }
  const allNumbers = new Set([...expectedCounts.keys(), ...actualCounts.keys()]);
  const missing: number[] = [];
  const unexpected: number[] = [];
  for (const number of allNumbers) {
    const expectedCount = expectedCounts.get(number) ?? 0;
    const actualCount = actualCounts.get(number) ?? 0;
    if (actualCount < expectedCount) {
      missing.push(...Array(expectedCount - actualCount).fill(number));
    }
    if (actualCount > expectedCount) {
      unexpected.push(...Array(actualCount - expectedCount).fill(number));
    }
  }
  if (missing.length > 0 || unexpected.length > 0) {
    return {
      ok: true,
      repo,
      issue,
      command: "verify",
      verified: false,
      expected,
      actual: actualNumbers,
      missing,
      unexpected,
    };
  }
  if (ordered) {
    const orderMismatch = !expected.every((number, index) => actualNumbers[index] === number);
    if (orderMismatch) {
      return {
        ok: true,
        repo,
        issue,
        command: "verify",
        verified: false,
        expected,
        actual: actualNumbers,
        missing: [],
        unexpected: [],
        orderMismatch: true,
      };
    }
  }
  return {
    ok: true,
    repo,
    issue,
    command: "verify",
    verified: true,
    expected,
    actual: actualNumbers,
    missing: [],
    unexpected: [],
  };
}
export async function runVerify(
  { repo, issue, expected, ordered }: VerifyRequest,
  { env = process.env }: GhIo = {},
) {
  const subIssues = await listSubIssues(repo, issue, { env });
  return computeVerifyResult({ repo, issue, expected, ordered, subIssues });
}
function runSubIssueCommand({ command, repo, issue, child, order, expected, ordered }: SubIssueOptions, { env, ghCommand }: CommandContext) {
  // `!`: the parser requires --repo, --issue and the option of each command.
  const target = { repo: repo!, issue: issue! };
  if (command === "list") return runList(target, { env, ghCommand });
  if (command === "add") return runAdd({ ...target, child: child! }, { env, ghCommand });
  if (command === "reorder") return runReorder({ ...target, order: order! }, { env, ghCommand });
  return runVerify({ ...target, expected: expected!, ordered }, { env, ghCommand });
}
const SHELL: CommandShell<SubIssueOptions, unknown> = {
  usage: `${USAGE}\n`,
  parse: parseManageSubIssuesCliArgs,
  operate: runSubIssueCommand,
  formatError: formatCliError,
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
