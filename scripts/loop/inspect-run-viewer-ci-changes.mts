#!/usr/bin/env node
import { appendFile, readFile } from "node:fs/promises";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mts";
import { parseArgs } from "node:util";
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
const parseError = buildParseError(USAGE);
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
export async function runCli(
  argv = process.argv.slice(2),
  { env = process.env, stdout = process.stdout, stderr = process.stderr } = {},
) {
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
  });
  if (values.help) {
    stdout.write(HELP);
    return;
  }
  if (positionals.length !== 1) {
    throw parseError("inspect-run-viewer-ci-changes requires exactly one changed-files path argument");
  }
  const rawPaths = await readFile(positionals[0], "utf8");
  const result = classifyInspectRunViewerCiChanges(rawPaths.split(/\r?\n/u));
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `inspect_run_viewer=${result.shouldRun}\n`, "utf8");
  }
  // `strict: false` widens each value type; the declared option types hold for the known flags.
  const { jq, silent, fields } = values as { jq?: string; silent?: boolean; fields?: string };
  process.exitCode = emitResult({ ok: true, ...result }, { jq, silent, fields, stdout, stderr });
  return result;
}
if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
