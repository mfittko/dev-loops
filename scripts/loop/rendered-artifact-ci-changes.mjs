#!/usr/bin/env node
import { appendFile, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";

export const COMMON_EXACT_PATHS = Object.freeze([
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
  "playwright.config.mjs",
  "scripts/loop/rendered-artifact-ci-changes.m*s",
  "scripts/loop/ui-review-capture.m*s",
  "test/playwright/harness/deck-fit-harness.mjs",
  "test/playwright/harness/webkit-smoke-harness.mjs",
]);
export const COMMON_PREFIXES = Object.freeze([".github/actions/playwright-webkit/"]);
const GH_WIRE_PREFIX = "packages/gh-wire/";
export const GH_WIRE_EXACT_PATHS = Object.freeze([
  ".github/workflows/ci.yml",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "scripts/run-bun-test.m*s",
  "test/_helpers.mjs",
]);
const USAGE = "Usage: rendered-artifact-ci-changes.mjs <changed-files-path>";
const HELP = `${USAGE}
Classify changed files for the presentation and article Playwright CI jobs and the gh-wire CI job.

${JQ_OUTPUT_USAGE}`;
const parseError = buildParseError(USAGE);

function normalizePath(filePath) {
  return String(filePath ?? "").trim().replace(/^\.\/+/u, "");
}

// A list entry `x.m*s` names a source file under both extensions.
function isCommon(path) {
  return COMMON_EXACT_PATHS.some((pattern) => matchesGlob(path, pattern)) || COMMON_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function isSingleHtml(path, directory) {
  if (!path.startsWith(`${directory}/`) || !path.endsWith(".html")) return false;
  return !path.slice(directory.length + 1).includes("/");
}

export function classifyRenderedArtifactCiChanges(changedPaths = []) {
  const paths = [...new Set(changedPaths.map(normalizePath).filter(Boolean))].sort();
  const presentationPaths = paths.filter((path) => isCommon(path) || isSingleHtml(path, "docs/presentations") || /^test\/playwright\/[^/]*-deck\.spec\.mjs$/u.test(path));
  const articlePaths = paths.filter((path) => isCommon(path) || path === "test/playwright/harness/simulator-harness.mjs" || isSingleHtml(path, "docs/articles") || /^docs\/articles\/assets\/simulator(?:-overview-model|-model|-shared)\.mjs$/u.test(path) || /^test\/playwright\/[^/]*-article\.spec\.mjs$/u.test(path));
  const ghWirePaths = paths.filter((path) => path.startsWith(GH_WIRE_PREFIX) || GH_WIRE_EXACT_PATHS.some((pattern) => matchesGlob(path, pattern)));
  return {
    presentations: presentationPaths.length > 0,
    articles: articlePaths.length > 0,
    presentationPaths,
    articlePaths,
    ghWire: ghWirePaths.length > 0,
    ghWirePaths,
  };
}

export async function runCli(argv = process.argv.slice(2), { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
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
  if (positionals.length !== 1) throw parseError("expected exactly one changed-files path");
  const rawPaths = await readFile(positionals[0], "utf8");
  const result = classifyRenderedArtifactCiChanges(rawPaths.split(/\r?\n/u));
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `presentations=${result.presentations}\narticles=${result.articles}\ngh_wire=${result.ghWire}\n`, "utf8");
  }
  process.exitCode = emitResult({ ok: true, ...result }, { jq: values.jq, silent: values.silent, fields: values.fields, stdout, stderr });
  return result;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
