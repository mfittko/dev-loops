#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import {
  parseMainWorktreePath,
  parseAllWorktreePaths,
  classifyWorktreeIsolation,
  detectSubagentAvailability,
} from "@dev-loops/core/loop/worktree-guard";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { WORKTREE_LIST_FAILED, WORKTREE_REFUSALS } from "./_worktree-refusals.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, ONE_DASH_OUTPUT_OPTIONS, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
const DEVLOOPS_PREFLIGHT_BYPASS_VAR = "DEVLOOPS_PREFLIGHT_BYPASS";
const USAGE = `Usage:
  pre-flight-gate.mjs [--expected-branch <name>] [--check-subagents]
Gate local implementation mutations before planning or editing.
Required environment:
  (none)
Optional:
  --expected-branch <name>   Expected current branch (for branch identity check).
  --check-subagents        Check subagent availability (advisory; fails-open).
Success output (stdout, JSON):
  { "ok": true, "checks": { "worktree": true, "branch": "matched",
    "subagents": "available" } }
Violation output (stderr, JSON, exit 1):
  { "ok": false, "error": "<error_code>", "checks": { ... },
    "guidance": "<actionable instruction for the agent>" }
Bypass:
  DEVLOOPS_PREFLIGHT_BYPASS=1   Skip all checks (for development/testing only).

${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  expectedBranch?: string;
  checkSubagents?: boolean;
}

interface Seams {
  cwd?: string;
  gitCommand?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  ...ONE_DASH_OUTPUT_OPTIONS,
  "expected-branch": { type: "string" },
  "check-subagents": { type: "boolean", inline: "ignore" },
};
export function parsePreFlightGateCliArgs(argv: readonly string[]): Options {
  return { help: false, expectedBranch: undefined, checkSubagents: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
}
interface Checkout {
  cwd: string;
  env: NodeJS.ProcessEnv;
  gitCommand?: string;
}

function checkWorktreeIsolation({ cwd, env, gitCommand = "git" }: Checkout) {
  let worktreeListOutput;
  try {
    worktreeListOutput = execFileSync(gitCommand, ["worktree", "list"], {
      cwd,
      env: gitEnvNoDirOverrides(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return {
      ok: false,
      error: "worktree_list_failed",
      guidance: WORKTREE_LIST_FAILED.preFlight,
    };
  }
  const mainWorktreePath = parseMainWorktreePath(worktreeListOutput);
  const allPaths = parseAllWorktreePaths(worktreeListOutput);
  const decision = classifyWorktreeIsolation({ cwd, mainWorktreePath, allWorktreePaths: allPaths });
  if (decision.ok) {
    return { ok: true, mainWorktreePath: mainWorktreePath ?? undefined };
  }
  // Shared decision, site-local guidance keyed on the classifier's `detail`.
  // tmp/worktrees stays the default and recommended location; an outside
  // checkout is admitted only when the real core-isolation invariant holds.
  const ensure = renderCliText("node <dev-loops-package-root>/cli/index.mjs loop ensure-worktree --repo-root <main> --issue <n>", { env });
  return {
    ok: false,
    error: decision.error,
    guidance: WORKTREE_REFUSALS[decision.detail as keyof typeof WORKTREE_REFUSALS]?.preFlight({ mainPath: mainWorktreePath, ensure }),
    mainWorktreePath: mainWorktreePath ?? undefined,
  };
}
function checkBranchIdentity({ cwd, env, expectedBranch, gitCommand = "git" }: Checkout & { expectedBranch?: string }) {
  if (!expectedBranch) {
    return { ok: true, status: "skipped" };
  }
  let currentBranch;
  try {
    currentBranch = execFileSync(gitCommand, ["branch", "--show-current"], {
      cwd,
      env: gitEnvNoDirOverrides(env),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return {
      ok: false,
      status: "error",
      error: "branch_check_failed",
      guidance: "Could not determine current branch. Verify the repository is a valid git working directory.",
    };
  }
  if (currentBranch !== expectedBranch) {
    return {
      ok: false,
      status: "mismatch",
      error: "branch_mismatch",
      guidance: `Expected branch "${expectedBranch}" but current branch is "${currentBranch}". Switch to the working branch and re-run.`,
    };
  }
  return { ok: true, status: "matched", branch: currentBranch };
}
function checkSubagentAvailability({ env, checkSubagents }: { env: NodeJS.ProcessEnv; checkSubagents?: boolean }) {
  if (!checkSubagents) {
    return { ok: true, status: "skipped" };
  }
  const available = detectSubagentAvailability({ env });
  return { ok: true, status: available ? "available" : "unavailable" };
}
async function operate(options: Options, { env: effectiveEnv, cwd: effectiveCwd = process.cwd(), gitCommand = "git" }: CommandContext & Seams) {
  if ((effectiveEnv[DEVLOOPS_PREFLIGHT_BYPASS_VAR] ?? "").trim() === "1") {
    return {
      ok: true,
      checks: { worktree: true, branch: "skipped", subagents: "skipped" },
      summary: "pre-flight gate bypassed via DEVLOOPS_PREFLIGHT_BYPASS=1",
    };
  }
  const checks = { worktree: false, branch: "skipped", subagents: "skipped" };
  const errors: { check: string; error: string | undefined; guidance: string | undefined }[] = [];
  const worktreeResult = checkWorktreeIsolation({ cwd: effectiveCwd, env: effectiveEnv, gitCommand });
  checks.worktree = worktreeResult.ok;
  if (!worktreeResult.ok) {
    errors.push({
      check: "worktree",
      error: worktreeResult.error,
      guidance: worktreeResult.guidance,
    });
  }
  const branchResult = checkBranchIdentity({
    cwd: effectiveCwd,
    env: effectiveEnv,
    expectedBranch: options.expectedBranch,
    gitCommand,
  });
  checks.branch = branchResult.status;
  if (!branchResult.ok) {
    errors.push({
      check: "branch",
      error: branchResult.error,
      guidance: branchResult.guidance,
    });
  }
  const subagentResult = checkSubagentAvailability({
    env: effectiveEnv,
    checkSubagents: options.checkSubagents,
  });
  checks.subagents = subagentResult.status;
  if (errors.length > 0) {
    return {
      ok: false,
      error: errors[0].error,
      checks,
      guidance: errors.map((e) => e.guidance).join("\n\n"),
      errors,
    };
  }
  return {
    ok: true,
    checks,
    summary: "all checks passed",
  };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parsePreFlightGateCliArgs,
  operate,
  outputToStderr: (result) => !result.ok,
  formatError: (error) => formatCliError(error),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
