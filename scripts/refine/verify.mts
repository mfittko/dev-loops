#!/usr/bin/env node
import { buildParseError } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";

import { ACTION_SHELL, REFINE_OPTIONS, isDirectCliRun, loadTreeFromInput, loadTreeOnline, type RefineOptions, type Tree } from "./_refine-helpers.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { runProseLinkageDetector } from "./prose-linkage-detector.mts";
import { runScopeBoundaryCrossChecker } from "./scope-boundary-cross-checker.mts";
import { runRefinementCompletenessChecker } from "./refinement-completeness-checker.mts";
import { runTreeIntegrityValidator } from "./tree-integrity-validator.mts";
import { JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  dev-loops refine verify --issue <number> [--repo <owner/name>] [--json]
  dev-loops refine verify --input <path> [--json]
Run epic-tree refinement verification with four checkers:
  1) prose-linkage-detector
  2) scope-boundary-cross-checker
  3) refinement-completeness-checker
  4) tree-integrity-validator

Required (exactly one mode):
  --issue <number>          Online mode: fetch tree via GitHub sub-issues API (use --repo or git remote)
  --input <path>            Offline mode: validate local tree JSON snapshot

Optional:
  --repo <owner/name>       Repository slug for online mode
  --json                    Machine-readable JSON output (default: human-readable summary)
  --help                    Show this help

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the default text output is unaffected.)`.trim();

const OPTIONS: Record<string, OptionSpec> = { ...REFINE_OPTIONS, issue: { type: "string" }, repo: { type: "string" }, input: { type: "string" } };

interface Args extends RefineOptions {
  issue?: number;
  repo?: string;
  input?: string;
}

export function parseRefineVerifyCliArgs(argv: string[]): Args {
  const parseError = buildParseError(USAGE);
  const { issue, ...rest } = parseCommandArgs<Omit<Args, "issue"> & { issue?: string }>(argv, OPTIONS, parseError, { positionalLabel: null });
  if (rest.help) return rest;
  const options: Args = issue === undefined ? rest : { ...rest, issue: parsePositiveInteger(issue, "Issue number", parseError) };

  const hasIssueMode = options.issue !== undefined;
  const hasInputMode = typeof options.input === "string";
  if (hasIssueMode === hasInputMode) {
    throw parseError("Specify exactly one of --issue <number> or --input <path>");
  }

  if (options.repo !== undefined && !hasIssueMode) {
    throw parseError("--repo is only valid with --issue mode");
  }

  if (typeof options.repo === "string") {
    try { parseRepoSlug(options.repo, { errorMessage: "--repo must match <owner/name>" }); } catch (err) { throw parseError((err as Error).message); }
  }

  return options;
}

function runAllCheckers(tree: Tree) {
  const checks = [
    runProseLinkageDetector(tree),
    runScopeBoundaryCrossChecker(tree),
    runRefinementCompletenessChecker(tree),
    runTreeIntegrityValidator(tree),
  ];

  const errors = checks.flatMap((check) => check.errors.map((error) => ({ checker: check.checker, ...error })));

  return {
    ok: checks.every((check) => check.ok),
    checks,
    errors,
  };
}

function renderHumanOutput(result: Result, options: Args) {
  if (options.json) return undefined;
  const lines = [
    `refine verify: ${result.ok ? "PASS" : "FAIL"}`,
    `mode: ${result.mode}`,
    `root issue: #${result.rootIssue}`,
  ];
  if (result.repo) {
    lines.push(`repo: ${result.repo}`);
  }
  for (const check of result.checkers) {
    lines.push(`${check.checker}: ${check.ok ? "PASS" : "FAIL"}`);
    for (const error of check.errors) {
      const issuePart = Number.isInteger(error.issue) ? ` (#${error.issue})` : "";
      lines.push(`  - [${error.code}]${issuePart} ${error.message}`);
    }
  }
  if (result.errors.length === 0) {
    lines.push("No checker errors.");
  }
  return `${lines.join("\n")}\n`;
}

async function operate(options: Args, { cwd = process.cwd(), ghCommand, env }: CommandContext & Seams) {
  const parseError = buildParseError(USAGE);
  let resolvedRepo: string | null | undefined = options.repo;
  if (options.issue !== undefined && typeof resolvedRepo !== "string") {
    try {
      resolvedRepo = detectRepoSlug(cwd);
    if (!resolvedRepo) {
      throw parseError("Unable to detect repository slug. Pass --repo <owner/name>.");
    }
    } catch (err) {
      throw parseError((err as Error).message);
    }
  }

  const tree = options.input
    ? await loadTreeFromInput(options.input)
    // The parser requires --issue without --input.
    : await loadTreeOnline({ issue: options.issue!, repo: resolvedRepo ?? undefined, cwd, ghCommand, env });


  const result = runAllCheckers(tree);

  return {
    ok: result.ok,
    mode: tree.mode,
    repo: tree.repo,
    rootIssue: tree.rootIssueNumber,
    checkers: result.checks,
    errors: result.errors,
  };
}

type Result = Awaited<ReturnType<typeof operate>>;

interface Seams {
  cwd?: string;
}

const SHELL: CommandShell<Args, Result, Seams> = {
  ...ACTION_SHELL,
  usage: `${USAGE}\n`,
  parse: parseRefineVerifyCliArgs,
  operate,
  render: renderHumanOutput,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
