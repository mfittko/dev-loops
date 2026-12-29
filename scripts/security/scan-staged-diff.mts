#!/usr/bin/env node
// Secret scan CLI over the currently staged git diff: the deterministic
// signal the git pre-commit hook and the fixer invoke.
//
// Exit 0: clean (no hit). Exit non-zero: a hit was found, OR the scan itself
// failed (bad cwd, git error, ...). A caller distinguishes them from the JSON
// payload's `error` field, never from the exit code alone. The pre-commit
// hook only warns on a non-zero exit; the merge gate's `secret_scan`
// precondition is the fail-closed block. A thrown error is printed by the
// runner and also exits non-zero.
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, runChild } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: scan-staged-diff.mjs
Secret scan over the ADDED lines of the currently staged git diff
(\`git diff --cached\` in the current working directory). Exits non-zero on
a hit or a scan error. On a hit, reports only file/line/rule id per
finding — NEVER the matched value.

${JQ_OUTPUT_USAGE}`;

// Loaded lazily so a missing scanner dependency surfaces as a named refusal instead of an unhandled import failure.
async function defaultScanDiff(diffText) {
  const { scanDiffText } = await import("@dev-loops/core/security/secret-scan");
  return scanDiffText(diffText);
}

async function operate(_options, { env, cwd = process.cwd(), gitCommand = "git", scanDiff = defaultScanDiff }) {
  const diff = await runChild(gitCommand, ["diff", "--cached", "--no-color", "-U1000000"], env, undefined, { cwd });
  if (diff.code !== 0) throw new Error(diff.stderr.trim() || `${gitCommand} exited with code ${diff.code}`);
  let result;
  try {
    result = await scanDiff(diff.stdout);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const pkg = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(error.message)?.[1];
    if (!pkg || pkg.startsWith(".") || pkg.startsWith("/") || pkg.startsWith("file:")) throw error;
    throw new Error(`secret scanner cannot load its dependency ${pkg} (ERR_MODULE_NOT_FOUND): this worktree's node_modules is stale. Run \`bun install --frozen-lockfile\` with cwd ${cwd} and retry.`, { cause: error });
  }
  return result.ok
    ? { ok: true, hits: [] }
    : { ok: false, error: "secret_scan_hit", hits: result.findings };
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs(argv, COMMAND_OPTIONS, buildParseError(USAGE)),
  operate,
  // A hit prints to stderr, mirroring the sibling guards: a git hook's stdout is easy to miss.
  outputToStderr: (result) => !result.ok,
  formatError: formatCliError,
  strictPaths: false,
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
