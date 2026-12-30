#!/usr/bin/env node
import { appendFile, readFile } from "node:fs/promises";
import { matchesGlob } from "@dev-loops/core/analysis/diff-analyzer";

import { parseCommandArgs } from "../_cli-primitives.mts";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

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
const parseError = (message: string) => buildParseError(USAGE)(message);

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

function parse(argv) {
  const options = parseCommandArgs(argv, COMMAND_OPTIONS, parseError, { allowPositionals: true });
  if (!options.help && options._positional.length !== 1) throw parseError("expected exactly one changed-files path");
  return options;
}

async function operate({ _positional: [file] }, { env }) {
  const rawPaths = await readFile(file, "utf8");
  const result = classifyRenderedArtifactCiChanges(rawPaths.split(/\r?\n/u));
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `presentations=${result.presentations}\narticles=${result.articles}\ngh_wire=${result.ghWire}\n`, "utf8");
  }
  return { ok: true, ...result };
}

const SHELL = { usage: HELP, parse, operate, formatError: formatCliError, strictPaths: false };

export async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
