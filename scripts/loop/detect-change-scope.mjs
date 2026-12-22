#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import process from "node:process";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { DIFF_ISOLATION_FLAGS } from "../github/write-gate-context.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { isScopeCountExcluded, isVersionOnlyManifestChange } from "@dev-loops/core/config";

const USAGE = `Usage: detect-change-scope.mjs [--base <ref>] [--head <ref>]
Detect change scope from git diff. The raw counts and eligibleForLightMode are informational;
startup and gate dispatch decide light-mode eligibility through lightModeCapState.
filesChanged/linesChanged skip SCOPE_COUNT_EXCLUDE_GLOBS paths (changes/*.md,
.claude/{skills,agents,commands}/**); see ADR 0108.
Options:
  --base <ref>   Override base ref (default: HEAD~1)
  --head <ref>   Override head ref; ignored unless --base is also set
  --help, -h     Show this help

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;

const parseError = buildParseError(USAGE);

function parseCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      base: { type: "string" },
      head: { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const opts = { base: null, head: null };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") {
      if (token.value !== undefined) {
        throw parseError(`unknown argument: ${token.rawName}=${token.value}`);
      }
      process.stdout.write(USAGE);
      process.exit(0);
    }
    if (token.name === "base" || token.name === "head") {
      opts[token.name] = requireTokenValue(token, parseError);
      continue;
    }
    if (matchJqOutputToken(token, opts, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  return opts;
}
// Parses `git diff --numstat -z`, skipping SCOPE_COUNT_EXCLUDE_GLOBS paths. A
// rename record is `a\td\t\0old\0new\0` and is skipped only when both paths are
// excluded (fail closed). Binary `-\t-` counts as one file with zero lines.
// rawFilesChanged/rawLinesChanged count every path; diff-class tier matching
// reads them so the exclusion stays scoped to the light-mode cap.
export function parseGitNumstat(output) {
  const tokens = output.split("\0");
  let filesChanged = 0;
  let linesChanged = 0;
  let rawFilesChanged = 0;
  let rawLinesChanged = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tokens[i]);
    if (!match) continue;
    const paths = match[3] === "" ? [tokens[++i], tokens[++i]] : [match[3]];
    const lines = (Number(match[1]) || 0) + (Number(match[2]) || 0);
    rawFilesChanged += 1;
    rawLinesChanged += lines;
    if (paths.every(isScopeCountExcluded)) continue;
    filesChanged += 1;
    linesChanged += lines;
  }
  return { filesChanged, linesChanged, rawFilesChanged, rawLinesChanged };
}
// Isolated from ambient GIT_DIR/GIT_WORK_TREE (gitEnvNoDirOverrides) and
// diff-config drift (DIFF_ISOLATION_FLAGS), matching detectMergeBaseChangedFiles:
// an inherited GIT_DIR/GIT_WORK_TREE would otherwise resolve this diff against a
// DIFFERENT repo than `cwd`, letting a poisoned env under-report scope and
// fail-OPEN the light-mode size cap this function feeds.
function detectScope({ base, head, cwd } = {}) {
  let diffArgs = [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--numstat", "-z"];
  if (base && head) {
    diffArgs.push(`${base}..${head}`);
  } else if (base) {
    diffArgs.push(base);
  } else {
    diffArgs.push("HEAD~1..HEAD");
  }
  let output;
  try {
    output = execFileSync("git", diffArgs, { encoding: "utf8", maxBuffer: 1_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() });
  } catch (err) {
    return { ok: false, filesChanged: 0, linesChanged: 0, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, ...parseGitNumstat(output) };
}
function isEligibleForLightMode(scope, threshold) {
  return scope.filesChanged <= threshold.maxFiles && scope.linesChanged <= threshold.maxLines;
}
/**
 * List changed files for the merge-base (three-dot `base...head`) diff — the
 * fact the GATE-EXEC-PROPORTIONALITY risk-path floor needs at merge-gate re-verify
 * time (detect-checkpoint-evidence.mjs). Fails CLOSED: `{ ok: false, files: null }`
 * on a missing base/head or any git failure, never a silently-empty list.
 *
 * Isolated from ambient `GIT_DIR`/`GIT_WORK_TREE` (`gitEnvNoDirOverrides`)
 * and diff-config drift (`DIFF_ISOLATION_FLAGS`), matching the worktree-bound
 * reads in write-gate-context.mjs: an inherited `GIT_DIR`/`GIT_WORK_TREE`
 * would otherwise resolve this diff against a DIFFERENT repo than `cwd`, so a
 * poisoned env could return a clean path list and fail-OPEN the risk-path
 * floor this function feeds.
 */
function detectMergeBaseChangedFiles({ base, head, cwd } = {}) {
  if (!base || !head) {
    return { ok: false, files: null, error: "base and head are required for merge-base changed-files detection" };
  }
  let output;
  try {
    output = execFileSync(
      "git",
      [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--name-only", "-z", "--no-renames", `${base}...${head}`],
      { encoding: "utf8", maxBuffer: 10_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() },
    );
  } catch (err) {
    return { ok: false, files: null, error: err instanceof Error ? err.message : String(err) };
  }
  const files = output.split("\0").filter((l) => l.length > 0);
  return { ok: true, files };
}
/**
 * Changed `package.json` paths in the merge-base (`base...head`) diff whose
 * change is limited to `version` and the first-party pins
 * (isVersionOnlyManifestChange). One shared helper for the dispatch decision and
 * the merge-gate re-verify. Fails CLOSED: a missing base or head, an added,
 * deleted, renamed or symlinked manifest, or any failed read leaves that file out
 * (no exemption); a failed diff returns `[]`.
 */
function detectVersionOnlyManifests({ base, head, cwd } = {}) {
  if (!base || !head) return [];
  const git = (args) => execFileSync("git", [...DIFF_ISOLATION_FLAGS, ...args], {
    encoding: "utf8", maxBuffer: 10_000_000, timeout: 30_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides(),
  });
  let tokens;
  try {
    tokens = git(["diff", "--raw", "--no-abbrev", "-z", "--no-renames", `${base}...${head}`]).split("\0");
  } catch {
    return [];
  }
  const exempt = [];
  // -z raw records: `:<oldmode> <newmode> <oldsha> <newsha> <status>` NUL `<path>` NUL
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha, status] = tokens[i].slice(1).split(" ");
    const file = tokens[i + 1];
    if (status !== "M" || oldMode !== "100644" || newMode !== "100644") continue;
    if (file !== "package.json" && !file.endsWith("/package.json")) continue;
    try {
      if (isVersionOnlyManifestChange(git(["cat-file", "blob", oldSha]), git(["cat-file", "blob", newSha]))) exempt.push(file);
    } catch {
      // unreadable blob: no exemption for this file
    }
  }
  return exempt;
}
async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const scope = detectScope(opts);
  let threshold = { maxFiles: 3, maxLines: 200 };
  let eligible = false;
  try {
    const { loadDevLoopConfig, resolveLightMode } = await import(
      "@dev-loops/core/config"
    );
    const { config, errors } = await loadDevLoopConfig({ repoRoot: process.cwd() });
    if (Array.isArray(errors) && errors.length > 0) {
    } else {
      const lightMode = resolveLightMode(config);
      if (lightMode && scope.ok !== false) {
        threshold = { maxFiles: lightMode.maxFiles, maxLines: lightMode.maxLines };
        eligible = isEligibleForLightMode(scope, threshold);
      }
    }
  } catch {
  }
  // This tool always exits 0 on a parsed run (scope.ok:false only reflects a git
  // diff failure inside the payload, never the process outcome) — force ok:true
  // as emitResult's default so --jq/--silent compose without changing that.
  process.exitCode = emitResult(
    { ...scope, eligibleForLightMode: eligible, threshold },
    { jq: opts.jq, silent: opts.silent, fields: opts.fields, ok: true },
  );
}
if (isDirectCliRun(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`${formatCliError(err, { usage: USAGE })}\n`);
    process.exitCode = 1;
  });
}
// Changed paths from `base` to the working tree (committed plus uncommitted), isolated like the merge-base reader.
function detectWorkingTreeChangedFiles({ base, cwd } = {}) {
  let output;
  try {
    output = execFileSync(
      "git",
      [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--name-only", "-z", "--no-renames", base],
      { encoding: "utf8", maxBuffer: 10_000_000, cwd: cwd || undefined, env: gitEnvNoDirOverrides() },
    );
  } catch (err) {
    return { ok: false, files: null, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, files: output.split("\0").filter((l) => l.length > 0) };
}

export { detectScope, detectMergeBaseChangedFiles, detectVersionOnlyManifests, detectWorkingTreeChangedFiles, isEligibleForLightMode };
