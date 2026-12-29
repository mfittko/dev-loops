#!/usr/bin/env node
/**
 * Headless dev-loop entry for Claude Code.
 *
 * Runs the dev-loop non-interactively via `claude -p` (the Claude Agent SDK headless path),
 * with the repo's `.claude/settings.json` hooks (gate + read-only guard) active. It mints
 * a neutral DEVLOOPS_RUN_ID (CA2) and propagates it into the spawned `claude` env so the headless
 * session is recognized as the dev-loop subagent context by the write-guard.
 *
 * Usage:
 *   node scripts/claude/headless-dev-loop.mjs [--issue <n> | --pr <n>] [--prompt <text>]
 *                                             [--claude-bin <path>] [--dry-run]
 *
 * --issue/--pr select the target; with neither, the prompt targets the current state.
 * --prompt overrides the generated dev-loop prompt entirely.
 * --claude-bin overrides the `claude` binary path.
 * --dry-run prints the resolved command + the DEVLOOPS_RUN_ID without spawning `claude`
 *   (CI-safe; no API key / `claude` binary required).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDevLoopConfig } from "@dev-loops/core/config";
import { parseCliTokens } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../lib/direct-run.mts";
import { runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { REPORT_SHELL, type Report } from "../lib/report-shell.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { ensureRunId } from "@dev-loops/core/loop/run-context";
import {
  buildDevLoopPrompt,
  buildHeadlessClaudeInvocation,
  DEFAULT_CLAUDE_BIN,
} from "@dev-loops/core/claude/headless-entry";
import { releaseRunClaimsOnExit } from "../loop/_pr-runner-coordination.mts";

const USAGE = "node scripts/claude/headless-dev-loop.mjs [--issue <n> | --pr <n>] [--prompt <text>] [--claude-bin <path>] [--dry-run]";

interface Args extends OutputOptions {
  dryRun: boolean;
  claudeBin: string;
  issue?: string;
  pr?: string;
  prompt?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  "dry-run": { type: "boolean", inline: "refuse" },
  issue: { type: "string" },
  pr: { type: "string" },
  "claude-bin": { type: "string" },
  prompt: { type: "string" },
};

function parseCliArgs(argv: string[]): Args {
  // No `--help`: the command has none and refuses it.
  const { values } = parseCliTokens(argv, OPTIONS);
  const opts = {
    dryRun: values.has("dry-run"),
    claudeBin: values.get("claude-bin") ?? DEFAULT_CLAUDE_BIN,
    issue: values.get("issue"),
    pr: values.get("pr"),
    prompt: values.get("prompt"),
  };
  if (opts.issue != null && opts.pr != null) {
    throw new Error("--issue and --pr are mutually exclusive");
  }
  return opts;
}

// An argument error names the usage line in `hint`, because the command has no --help.
function argumentError(error: unknown) {
  // The parser and the rule between the options throw an Error; only the parser names a recovery.
  const { message, recovery } = error as Error & { recovery?: string };
  return JSON.stringify({ ok: false, error: message, recovery, hint: `Usage: ${USAGE}` });
}

async function operate(opts: Args, { env: baseEnv }: CommandContext): Promise<Report> {
  const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

  // --dry-run is side-effect-free: mint a run id in-memory without persisting the state file.
  const { runId } = ensureRunId({ env: opts.dryRun ? {} : baseEnv, root: opts.dryRun ? undefined : repoRoot });
  const loaded = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(process.cwd()) });
  if (loaded.errors?.length > 0) {
    throw new Error(`invalid .devloops config: ${loaded.errors.map((e) => e.message ?? JSON.stringify(e)).join("; ")}`);
  }
  const prompt = opts.prompt ?? buildDevLoopPrompt({ issue: opts.issue, pr: opts.pr });
  const { command, args, env } = buildHeadlessClaudeInvocation({
    prompt,
    runId,
    claudeBin: opts.claudeBin,
    baseEnv,
    extraTools: { config: loaded.config ?? loaded, repoRoot, projectRoot: repoRoot }, // detect against the spawn cwd
  });

  if (opts.dryRun) {
    return { code: 0, text: JSON.stringify({ ok: true, dryRun: true, command, args, runId, DEVLOOPS_RUN_ID: env.DEVLOOPS_RUN_ID }, null, 2) + "\n" };
  }

  const res = spawnSync(command, args, { cwd: repoRoot, env, stdio: "inherit" });
  if (res.error) {
    throw Object.assign(new Error(`failed to spawn ${command}: ${res.error.message}`), { exit: 127 });
  }
  // The spawned run's process has now terminated (completed, killed,
  // timed out, or crashed) — deterministically release every coordination claim
  // this run still owns so a dead run never leaves a leaky lock. Best-effort
  // and non-fatal; the driver's exit status is never altered by a failed sweep.
  try {
    const sweep = await releaseRunClaimsOnExit({ runId, root: repoRoot } as Parameters<typeof releaseRunClaimsOnExit>[0]);
    // Surface a failed or partially-failed exit-claim sweep on
    // stderr so leaked claims stay diagnosable, while keeping the sweep
    // non-fatal — the driver's exit status is never altered by sweep failure.
    if (sweep?.status === "scan_failed" || (sweep?.failed?.length ?? 0) > 0) {
      process.stderr.write(
        JSON.stringify({
          ok: false,
          warning: "exit-claim sweep encountered failures",
          status: sweep.status,
          failed: sweep.failed,
        }) + "\n",
      );
    }
  } catch (error) {
    // swallow; never let a failed sweep change the driver exit status
    process.stderr.write(
      JSON.stringify({
        ok: false,
        warning: "exit-claim sweep failed",
        error: error instanceof Error ? error.message : String(error),
      }) + "\n",
    );
  }
  return { code: res.status ?? 1, text: "" };
}

const SHELL: CommandShell<Args, Report> = {
  ...REPORT_SHELL,
  usage: `Usage: ${USAGE}\n`,
  parse: parseCliArgs,
  operate,
  formatArgumentError: argumentError,
  // Only the failed spawn sets `exit`.
  errorExit: (error) => (error as Error & { exit?: number }).exit ?? 1,
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
