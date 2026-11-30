#!/usr/bin/env node
// Secret scan CLI over the currently staged git diff: the deterministic
// signal the git pre-commit hook and the fixer invoke.
//
// Exit 0: clean (no hit). Exit non-zero: a hit was found, OR the scan itself
// failed (bad cwd, git error, ...). A caller distinguishes them from the JSON
// payload's `error` field, never from the exit code alone. The pre-commit
// hook only warns on a non-zero exit; the merge gate's `secret_scan`
// precondition is the fail-closed block. Any exception thrown here escapes to
// the isDirectCliRun catch-all below, which also exits non-zero.
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";

const USAGE = `Usage: scan-staged-diff.mjs
Secret scan over the ADDED lines of the currently staged git diff
(\`git diff --cached\` in the current working directory). Exits non-zero on
a hit or a scan error. On a hit, reports only file/line/rule id per
finding — NEVER the matched value.

${JQ_OUTPUT_USAGE}`;

const parseError = buildParseError(USAGE);

export function parseScanStagedDiffCliArgs(argv) {
  const options = { help: false };
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  return options;
}

// Loaded lazily so a missing scanner dependency surfaces as a named refusal instead of an unhandled import failure.
async function defaultScanDiff(diffText) {
  const { scanDiffText } = await import("@dev-loops/core/security/secret-scan");
  return scanDiffText(diffText);
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, cwd = process.cwd(), env = process.env, gitCommand = "git", scanDiff = defaultScanDiff } = {}) {
  const options = parseScanStagedDiffCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return { ok: true, help: true }; }

  const diff = await runChild(gitCommand, ["diff", "--cached", "--no-color", "-U1000000"], env, undefined, { cwd });
  if (diff.code !== 0) throw new Error(diff.stderr.trim() || `${gitCommand} exited with code ${diff.code}`);
  const diffText = diff.stdout;
  let result;
  try {
    result = await scanDiff(diffText);
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    const pkg = /Cannot find (?:package|module) ['"]([^'"]+)['"]/.exec(error.message)?.[1];
    if (!pkg || pkg.startsWith(".") || pkg.startsWith("/") || pkg.startsWith("file:")) throw error;
    throw new Error(`secret scanner cannot load its dependency ${pkg} (ERR_MODULE_NOT_FOUND): this worktree's node_modules is stale. Run \`bun install --frozen-lockfile\` with cwd ${cwd} and retry.`, { cause: error });
  }
  const payload = result.ok
    ? { ok: true, hits: [] }
    : { ok: false, error: "secret_scan_hit", hits: result.findings };
  // A hit (or an unexpected non-ok result) prints to STDERR, mirroring the
  // sibling guards: a git hook's stdout is easy to miss, stderr is what an
  // operator actually reads when a commit is refused.
  process.exitCode = emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: payload.ok ? stdout : stderr, stderr });
  return payload;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    // A THROWN error here (a bad cwd, a git failure, a scanner bug) is the
    // "scanner internal error" case — reported distinctly from a hit, but
    // exiting non-zero all the same.
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
