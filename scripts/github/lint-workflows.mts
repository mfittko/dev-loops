#!/usr/bin/env node
// GitHub-Actions-semantic validation for .github/workflows/*.yml (issue #1409,
// root cause #1385): gate-evidence-workflow.test.mjs only YAML-parses the
// workflow file, so an invalid Actions construct (e.g. the
// `pull_request_review_thread` non-event that #1385 shipped) is syntactically
// valid YAML and slips straight through review. actionlint understands Actions
// semantics (valid `on:` events, expression syntax, permissions, shellcheck of
// `run:` steps) and GitHub rejects the whole workflow server-side on the same
// class of error, so this is the real backstop.
//
// actionlint is a Go binary, not an npm dependency, so it is not guaranteed to
// be on a contributor's PATH. Missing binary -> warn and exit 0 (never blocks
// local `npm run verify` on a tooling-availability gap). A real lint FINDING
// with the binary present -> exit non-zero, same as any other failing verify
// leg. The CI PR matrix's `test:workflows` leg always installs the pinned
// version below first, so THAT leg's enforcement is real. Other `npm run
// verify` callers that don't install actionlint hit the same ENOENT ->
// warn-and-skip path; they rely on the PR matrix leg having already enforced
// this before merge.
import { spawnSync } from "node:child_process";
import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { parseCommandArgs } from "@dev-loops/core/cli/primitives";
import { COMMAND_OPTIONS, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

// Single source of truth for the pinned version + archive checksum; a test
// asserts .github/workflows/ci.yml's "Install actionlint" step matches both,
// so a version bump can't silently desync the two.
export const ACTIONLINT_VERSION = "1.7.12";
export const ACTIONLINT_LINUX_AMD64_SHA256 = "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8";

export function runActionlint(args: string[], { cwd = process.cwd(), actionlintBin = "actionlint" } = {}) {
  return spawnSync(actionlintBin, args, { cwd, encoding: "utf8" });
}

const USAGE = "Usage: lint-workflows.mjs (no flags; lints .github/workflows with actionlint from the repo root)";

const parseError = (message: string) => buildParseError(USAGE)(message);

interface Seams {
  actionlintBin?: string;
}

export function parseLintWorkflowsCliArgs(argv: readonly string[]) {
  return parseCommandArgs<OutputOptions>(argv, { help: COMMAND_OPTIONS.help }, parseError, { positionalLabel: null });
}

function lintWorkflows(_options: OutputOptions, { stderr, actionlintBin }: CommandContext & Seams) {
  const result = runActionlint([], { cwd: resolveRepoRoot(process.cwd()), actionlintBin });
  if (result.error) {
    if ("code" in result.error && result.error.code === "ENOENT") {
      stderr.write(
        `actionlint not installed — install to lint workflows locally (pinned v${ACTIONLINT_VERSION}: `
        + "https://github.com/rhysd/actionlint/releases); enforced in CI.\n",
      );
      return { code: 0, stdout: "" };
    }
    throw new Error(`actionlint failed to run: ${result.error.message}`);
  }
  stderr.write(result.stderr ?? "");
  return { code: result.status ?? 1, stdout: result.stdout ?? "" };
}

const SHELL: CommandShell<OutputOptions, ReturnType<typeof lintWorkflows>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseLintWorkflowsCliArgs,
  operate: lintWorkflows,
  render: (result) => result.stdout,
  exitCode: (result) => result.code,
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
