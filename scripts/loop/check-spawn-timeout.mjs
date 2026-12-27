#!/usr/bin/env node
/**
 * check-spawn-timeout (checklist I1, input-validation angle)
 *
 * Diff-scoped lint: flags an added runChild, spawnSync or execFileSync call
 * in a changed non-test file under `scripts/` or `packages/` whose
 * arguments name no timeout option. Reads local git only; no GitHub call.
 * Exempt a call with `spawn-timeout:allow <reason>` on its first line.
 */
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { assertPlausibleRef, requireTokenValue } from "../_cli-primitives.mjs";
import { decodeGitDiffPathToken } from "@dev-loops/core/analysis/diff-analyzer";
import { DIFF_ISOLATION_FLAGS } from "../github/write-gate-context.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";

export const ESCAPE_MARKER = "spawn-timeout:allow";
const GIT_TIMEOUT_MS = 30_000;
const TIMEOUT_OPTION = { runChild: /\btimeoutMs\b/u, spawnSync: /\btimeout\b/u, execFileSync: /\btimeout\b/u };
const CALL_RE = /(?<!\w)(runChild|spawnSync|execFileSync)\(/gu;
const ALLOW_RE = new RegExp(`${ESCAPE_MARKER}\\s+\\S`, "u");
// Whitespace at the end of a name does not change its file kind.
const IN_SCOPE_RE = /^(scripts|packages)\/.*\.(mjs|mts|cjs|js|ts)\s*$/su;
const TEST_FILE_RE = /(^|\/)test\/|\.test\.[^/]*$/u;
const RECOVERY = `Add the timeout option (timeoutMs for runChild, timeout for spawnSync and execFileSync) to each listed call, or add \`${ESCAPE_MARKER} <reason>\` on the call's first line.`;

// Added line numbers per in-scope file, from `git diff --unified=0` hunk headers.
function parseAddedLines(diffOutput) {
  const added = new Map();
  let file = null;
  let inHunk = false;
  for (const line of diffOutput.split("\n")) {
    // Content lines start with +, -, space or backslash, so `diff --git ` is always a file boundary.
    if (line.startsWith("diff --git ")) { file = null; inHunk = false; continue; }
    // The `+++ ` target header appears only before the first hunk; inside a hunk it is an added `++ ` line.
    if (!inHunk && line.startsWith("+++ ")) {
      const p = decodeGitDiffPathToken(line.slice(4)).replace(/^b\//u, "");
      file = IN_SCOPE_RE.test(p) && !TEST_FILE_RE.test(p) ? p : null;
      if (file) added.set(file, []);
      continue;
    }
    const hunk = file && /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk) {
      inHunk = true;
      for (let i = 0; i < Number(hunk[2] ?? 1); i += 1) added.get(file).push(Number(hunk[1]) + i);
    } else if (line.startsWith("@@ ")) inHunk = true;
  }
  return added;
}

// shortcut: parenthesis counting ignores strings, comments, regexes and templates; upgrade to a parser if false positives appear.
function callText(lines, startIdx, startCol) {
  let depth = 0;
  let text = "";
  for (let i = startIdx; i < lines.length; i += 1) {
    for (let j = i === startIdx ? startCol : 0; j < lines[i].length; j += 1) {
      text += lines[i][j];
      if (lines[i][j] === "(") depth += 1;
      if (lines[i][j] === ")" && (depth -= 1) === 0) return text;
    }
    text += "\n";
  }
  return "";
}

/**
 * Pure core. `diffOutput` is a `--unified=0` diff; `readHead(path)` returns the head file text.
 */
export function computeSpawnTimeout({ diffOutput = "", readHead }) {
  const findings = [];
  for (const [file, addedLines] of parseAddedLines(diffOutput)) {
    const lines = readHead(file).split("\n");
    for (const n of addedLines) {
      const first = lines[n - 1] ?? "";
      for (const m of first.matchAll(CALL_RE)) {
        if (/\bfunction\s+$/u.test(first.slice(0, m.index))) continue;
        const reasoned = ALLOW_RE.test(first);
        if (!reasoned && !TIMEOUT_OPTION[m[1]].test(callText(lines, n - 1, m.index))) findings.push({ file, line: n, callee: m[1] });
      }
    }
  }
  if (findings.length === 0) return { ok: true, outcome: "pass", findings };
  return { ok: false, outcome: "block", findings, recovery: RECOVERY };
}

export async function evaluateSpawnTimeout({ base, head = "HEAD", repoRoot = process.cwd(), env = process.env } = {}) {
  assertPlausibleRef(base, "--base");
  assertPlausibleRef(head, "--head");
  const git = (args) => execFileSync("git", [...DIFF_ISOLATION_FLAGS, ...args], {
    cwd: repoRoot, env: gitEnvNoDirOverrides(env), maxBuffer: 64 * 1024 * 1024, timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
  }).toString();
  const diffOutput = git(["diff", "--no-ext-diff", "--unified=0", "--inter-hunk-context=0", "--no-color", `${base}...${head}`]);
  return computeSpawnTimeout({ diffOutput, readHead: (file) => git(["show", `${head}:${file}`]) });
}

const USAGE = `Usage: check-spawn-timeout.mjs --base <ref> [--head <ref>]

Flags added runChild, spawnSync and execFileSync calls without a timeout option
in changed non-test files under scripts/ and packages/. A call carrying
\`${ESCAPE_MARKER} <reason>\` on its first line is exempt. Emits pass | block.

Exit codes:
   0  pass    1  block    2  argument/usage error

${JQ_OUTPUT_USAGE}`;

const parseError = buildParseError(USAGE);

export function parseCheckSpawnTimeoutCliArgs(argv) {
  const options = { help: false, base: undefined, head: "HEAD" };
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, base: { type: "string" }, head: { type: "string" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "base") { options.base = requireTokenValue(token, parseError); continue; }
    if (token.name === "head") { options.head = requireTokenValue(token, parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.base) throw parseError("check-spawn-timeout requires --base <ref>");
  return options;
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, repoRoot = process.cwd(), env = process.env } = {}) {
  const options = parseCheckSpawnTimeoutCliArgs(argv);
  if (options.help) { stdout.write(`${USAGE}\n`); return { ok: true, help: true }; }
  const payload = await evaluateSpawnTimeout({ base: options.base, head: options.head, repoRoot, env });
  process.exitCode = emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
  return payload;
}

if (isDirectCliRun(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 2;
  });
}
