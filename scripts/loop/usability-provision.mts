#!/usr/bin/env node
/**
 * Provision one usability study tester: its own worktree and app instance for a
 * PR head or a branch head. A thin adapter over the ui_review provision
 * orchestrator that adds the branch target and refuses shared tester data.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parsePositiveInteger } from "../_cli-primitives.mts";
import { normalizeToBareBranch } from "../lib/git-delta.mts";
import { provisionAndBoot } from "@dev-loops/core/loop/ui-review-provision";
import { ConfigLoadFailedError } from "@dev-loops/core/config";
import {
  applyMigrations, assertNotPrimary, bootApp, detectDepDelta, ensureWorktreeNoInstall,
  inspectMigrations, installDeps, pinPrHead, pinRemoteRef, probe, resolveRunRecipe,
} from "./ui-review-provision.mts";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage:
  usability-provision.mjs --repo-root <p> (--pr <n> | --branch <name>) [--ack-destructive-migration] [--out <p>]
Provision one usability study tester: a new isolated worktree for a PR head or a
branch head, with its app booted to a ready state. Run one tester at a time.
The branch's uiReview.run recipe must set rowTeardown.withWorktree: true, so that
the tester's data lives in its worktree.
Required:
  --repo-root <p>                 Path to the primary checkout.
  one of:
  --pr <n>                        PR number whose head is provisioned.
  --branch <name>                 Branch whose head on origin is provisioned.
Optional:
  --ack-destructive-migration     Acknowledge + unblock a destructive migration.
  --out <p>                       Also write the result JSON to <p> (the driver and the teardown read it).
  -h, --help                      Show this help.
Output (stdout, JSON): the ui-review-provision result shape.
  "recovery": string (shared-tester-data, ready-url-in-use, dependency install and broken settings stops)
A broken settings file exits 1.

${JQ_OUTPUT_USAGE}`.trim();

const parseError = (message: string) => buildParseError(USAGE)(message);

interface ProvisionArgs extends OutputOptions {
  repoRoot?: string;
  pr?: number;
  branch?: string;
  ackDestructiveMigration?: boolean;
  out?: string;
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  "repo-root": { type: "string" },
  pr: { type: "string" },
  branch: { type: "string" },
  "ack-destructive-migration": { type: "boolean", read: (value) => !/^(false|0|no)$/iu.test(value.trim()) },
  out: { type: "string" },
};

export function parseUsabilityProvisionCliArgs(argv: string[]): ProvisionArgs {
  const options = { ackDestructiveMigration: false, ...parseCommandArgs<ProvisionArgs>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (options.help) return options;
  if (options.pr !== undefined) options.pr = parsePositiveInteger(String(options.pr), "--pr", parseError);
  if (!options.repoRoot) throw parseError("Missing required --repo-root");
  if ((options.pr === undefined) === (options.branch === undefined)) throw parseError("Provide exactly one of --pr or --branch");
  return options;
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });

/** The bare branch name, verified as a valid ref that origin has. */
function requireOriginBranch(repoRoot: string, raw: string) {
  const branch = normalizeToBareBranch(String(raw).trim());
  const invalid = () => parseError(`invalid branch name: ${JSON.stringify(raw)}`);
  if (!branch || branch.startsWith("-")) throw invalid();
  const ref = `refs/heads/${branch}`;
  try {
    git(repoRoot, ["check-ref-format", ref]);
  } catch (err) {
    if ((err as { status?: unknown }).status !== 1) throw err;
    throw invalid();
  }
  if (!git(repoRoot, ["ls-remote", "origin", ref]).split("\n").some((line) => line.endsWith(`\t${ref}`))) {
    throw new Error(`branch ${JSON.stringify(branch)} is not on origin; push the branch to origin, then run provision again`);
  }
  return branch;
}

/** Testers share no data set: the review database must go with the worktree. */
function refuseSharedData(recipe: object) {
  if ((recipe as { rowTeardown?: { withWorktree?: boolean } }).rowTeardown?.withWorktree === true) return null;
  return {
    stopReason: "shared tester data: uiReview.run.rowTeardown.withWorktree is not true",
    kind: "shared-tester-data",
    message: "each usability tester needs its own data set, so the review database must live inside its worktree",
    recovery: "keep the review database inside the worktree and set uiReview.run.rowTeardown.withWorktree: true in the .devloops of the target (it replaces rowTeardown.deleteCommand, because the config accepts only one of the two keys; commit and push it), then remove this worktree with `loop ui-review-teardown --repo-root <checkout> --provision-result <this run's --out file> --confirm` and run provision again",
  };
}

export async function provisionUsabilityTester({ repoRoot, pr, branch, ackDestructiveMigration = false }: { repoRoot: string; pr?: number; branch?: string; ackDestructiveMigration?: boolean }, seams: Partial<Parameters<typeof provisionAndBoot>[1]> = {}) {
  if ((pr === undefined) === (branch === undefined)) throw parseError("Provide exactly one of pr or branch");
  if (pr !== undefined && !(Number.isInteger(pr) && pr > 0)) throw parseError("pr must be a positive integer");
  const root = path.resolve(repoRoot);
  const target = branch === undefined ? undefined : requireOriginBranch(root, branch);
  const slug = `usability-${randomUUID().slice(0, 8)}`;
  const branchRef = `refs/dev-loops/usability/${slug}`;

  const bestEffort = (worktreePath: string, ...commands: string[][]) => {
    try {
      for (const args of commands) git(worktreePath, args);
    } catch (err) {
      process.stderr.write(`[usability-provision] WARN could not drop the temporary ref of ${slug}: ${(err as Error).message}\n`);
    }
  };
  // The worktree starts on a throwaway local branch named after the slug; drop it
  // before the pin, and the fetch mirror after it, so a failed pin leaves neither.
  const pin = async ({ worktreePath }: { worktreePath: string }) => {
    bestEffort(worktreePath, ["checkout", "--quiet", "--detach"], ["branch", "-D", slug]);
    if (pr !== undefined) return pinPrHead({ worktreePath, pr });
    const result = await pinRemoteRef({ worktreePath, remoteRef: `refs/heads/${target}`, localRef: branchRef });
    bestEffort(worktreePath, ["update-ref", "-d", branchRef]);
    return result;
  };

  // A variable, because the seam type of the core names no slug.
  const worktree = { repoRoot: root, slug };
  // Every run makes a new worktree, so the core's repair-in-place recoveries do not apply here.
  const teardown = "`loop ui-review-teardown --repo-root <checkout> --provision-result <this run's --out file> --confirm`";
  const readRecipe = (worktreePath: string) => resolveRunRecipe(worktreePath).catch((error: unknown) => {
    if (!(error instanceof ConfigLoadFailedError)) throw error;
    throw new ConfigLoadFailedError(error.configError, `fix the named settings file on the target branch, commit and push it, then remove this worktree with ${teardown} and run provision again`);
  });

  const result = await provisionAndBoot(
    { repoRoot: root, pr, branch: target, ackDestructiveMigration },
    {
      ensureWorktree: () => ensureWorktreeNoInstall(worktree),
      assertNotPrimary,
      pinPrHead: pin,
      detectDepDelta,
      installDeps,
      resolveRunRecipe: readRecipe,
      refuseRecipe: refuseSharedData,
      inspectMigrations,
      applyMigrations,
      bootApp: (a) => bootApp({ ...a, label: slug }),
      probe,
      log: (msg) => process.stderr.write(`[usability-provision] ${msg}\n`),
      ...seams,
    },
  );

  const stopped = result.findings.find((finding) => finding.kind === "dep-install" || finding.kind === "ready-url-in-use");
  if (!stopped) return result;
  stopped.recovery = stopped.kind === "dep-install"
    ? `read depInstall.detail, fix the cause on the target branch or in the environment, remove this worktree with ${teardown} and run provision again; when the detail holds ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY, set CI=true in the environment of that run`
    : `${stopped.recovery}; this run's worktree stays on disk, so also remove it with ${teardown}`;
  return { ...result, recovery: stopped.recovery };
}

const SHELL: CommandShell<ProvisionArgs, object> = {
  usage: `${USAGE}\n`,
  parse: parseUsabilityProvisionCliArgs,
  // The parser requires --repo-root.
  operate: (options) => provisionUsabilityTester(options as ProvisionArgs & { repoRoot: string }),
  formatError: formatCliError,
  strictPaths: false,
  outFile: (options) => options.out,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
