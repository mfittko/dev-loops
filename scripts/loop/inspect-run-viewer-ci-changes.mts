#!/usr/bin/env node
import { appendFile, readFile } from "node:fs/promises";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";
export const INSPECT_RUN_VIEWER_RELEVANT_EXACT_PATHS = Object.freeze([
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
  "playwright.config.mjs",
  // A list entry `x.m*s` names a source file under both extensions.
  "scripts/loop/_inspect-run-viewer-adapter.m*s",
  "scripts/loop/inspect-run-viewer.m*s",
  "scripts/loop/inspect-run-viewer-ci-changes.m*s",
  // The viewer smoke's artifact writing lives here; the harness below is now a
  // re-export shim over it, so listing only the shim would miss real changes.
  "scripts/loop/ui-review-capture.m*s",
  "test/playwright/harness/webkit-smoke-harness.mjs",
  "test/playwright/inspect-run-viewer.spec.mjs",
  "test/playwright/harness/inspect-run-viewer-harness.mjs",
  "test/playwright/harness/deck-fit-harness.mjs",
  // The viewer smoke job also runs the UI review drive spec.
  "test/playwright/ui-review-drive.spec.mjs",
  "scripts/loop/ui-review-drive.m*s",
  // The step runner that both specs drive.
  "scripts/loop/_ui-review-helpers.m*s",
  "packages/core/src/loop/ui-review-drive.m*s",
  // So does the usability driver spec.
  "test/playwright/usability-driver.spec.mjs",
  "scripts/loop/usability-driver.m*s",
]);
export const INSPECT_RUN_VIEWER_RELEVANT_PREFIXES = Object.freeze([
  ".github/actions/playwright-webkit/",
  "scripts/loop/inspect-run-viewer/",
  "test/playwright/fixtures/",
]);
const USAGE = "Usage: inspect-run-viewer-ci-changes.mjs <changed-files-path>";
const HELP = `Usage: inspect-run-viewer-ci-changes.mjs <changed-files-path>
Classify changed files to determine if inspect-run-viewer tests should run.
Reads a newline-delimited file list and checks against known relevant paths.
Options:
  --help, -h    Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;
const parseError = (message: string) => buildParseError(USAGE)(message);
export function normalizeInspectRunViewerPath(filePath: unknown) {
  return String(filePath ?? "")
    .trim()
    .replace(/^\.\/+/u, "");
}
function isInspectRunViewerRelevantNormalizedPath(normalizedPath: string) {
  return normalizedPath.length > 0 && (
    INSPECT_RUN_VIEWER_RELEVANT_EXACT_PATHS.some((pattern) => matchesGlob(normalizedPath, pattern))
    || INSPECT_RUN_VIEWER_RELEVANT_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))
  );
}
export function classifyInspectRunViewerCiChanges(changedPaths: string[] = []) {
  const relevantPaths = [...new Set(changedPaths
    .map((entry) => normalizeInspectRunViewerPath(entry))
    .filter((entry) => isInspectRunViewerRelevantNormalizedPath(entry)))].sort();
  return {
    shouldRun: relevantPaths.length > 0,
    relevantPaths,
  };
}
interface Options extends OutputOptions {
  _positional: string[];
}

function parse(argv: string[]) {
  const options = parseCommandArgs<Options>(argv, COMMAND_OPTIONS, parseError, { allowPositionals: true });
  if (!options.help && options._positional.length !== 1) {
    throw parseError("inspect-run-viewer-ci-changes requires exactly one changed-files path argument");
  }
  return options;
}

async function operate({ _positional: [file] }: Options, { env }: CommandContext) {
  const rawPaths = await readFile(file, "utf8");
  const result = classifyInspectRunViewerCiChanges(rawPaths.split(/\r?\n/u));
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `inspect_run_viewer=${result.shouldRun}\n`, "utf8");
  }
  return { ok: true, ...result };
}

const SHELL: CommandShell<Options, object> = { usage: HELP, parse, operate, formatError: formatCliError, strictPaths: false };

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
