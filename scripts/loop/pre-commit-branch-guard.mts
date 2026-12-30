#!/usr/bin/env node
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild } from "../_cli-primitives.mts";
import {
  isUnderWorktreePath, parseMainWorktreePath, isMainCheckout,
} from "@dev-loops/core/loop/worktree-guard";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, ONE_DASH_OUTPUT_OPTIONS, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

const USAGE = `Usage:
  pre-commit-branch-guard.mjs --expected-branch <name> [--require-worktree] [--block-main-checkout]

Verify the current git branch identity and/or worktree isolation before local commit steps.

${JQ_OUTPUT_USAGE}`;

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Options extends OutputOptions {
  expectedBranch?: string;
  requireWorktree?: boolean;
  blockMainCheckout?: boolean;
}

interface Seams {
  cwd?: string;
  gitCommand?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  ...ONE_DASH_OUTPUT_OPTIONS,
  "expected-branch": { type: "string" },
  "require-worktree": { type: "boolean", inline: "ignore" },
  "block-main-checkout": { type: "boolean", inline: "ignore" },
};

export function parseBranchGuardCliArgs(argv: readonly string[]): Options {
  const options: Options = { help: false, expectedBranch: undefined, requireWorktree: false, blockMainCheckout: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (!options.help && options.expectedBranch === undefined) { throw parseError("--expected-branch <name> is required"); }
  return options;
}

async function operate(options: Options, { env, cwd = process.cwd(), gitCommand = "git" }: CommandContext & Seams) {
  const git = async (args: string[]) => {
    const result = await runChild(gitCommand, args, gitEnvNoDirOverrides(env), undefined, { cwd });
    if (result.code !== 0) throw new Error(result.stderr.trim() || `${gitCommand} exited with code ${result.code}`);
    return result.stdout;
  };
  const currentBranch = (await git(["branch", "--show-current"])).trim();
  if (currentBranch !== options.expectedBranch) {
    return { ok: false, error: "branch_mismatch", current: currentBranch, expected: options.expectedBranch };
  }

  let worktreeOk: boolean | null = null, mainCheckoutBlocked: boolean | null = null;
  if (options.requireWorktree || options.blockMainCheckout) {
    let mainWorktreePath: string | null = null;
    if (options.blockMainCheckout) {
      try { mainWorktreePath = parseMainWorktreePath(await git(["worktree", "list"])); } catch (error) {
        return {
          ok: false,
          error: "worktree_list_failed",
          detail: (error as Error).message,
          recovery: "Run the guard again from the PR worktree once `git worktree list` succeeds.",
        };
      }
    }
    if (options.requireWorktree) {
      worktreeOk = isUnderWorktreePath(cwd);
      if (!worktreeOk) { return { ok: false, error: "not_in_worktree", cwd, requiredPrefix: "tmp/worktrees/" }; }
    }
    if (options.blockMainCheckout) {
      const isMain = isMainCheckout(cwd, mainWorktreePath);
      mainCheckoutBlocked = !(isMain && !isUnderWorktreePath(cwd));
      if (!mainCheckoutBlocked) { return { ok: false, error: "main_checkout_blocked", cwd, mainWorktree: mainWorktreePath }; }
    }
    if (!options.requireWorktree) worktreeOk = null;
    if (!options.blockMainCheckout) mainCheckoutBlocked = null;
  }

  return { ok: true, branch: currentBranch, matched: true, worktreeOk, mainCheckoutBlocked };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof operate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseBranchGuardCliArgs,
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
