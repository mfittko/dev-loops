#!/usr/bin/env node
/**
 * check-comment-discipline (LOCAL-COMMENT-DISCIPLINE)
 *
 * Recurrence guard, comment-side analogue of the coverage-admission rule.
 * Flags newly added runtime-source comments that carry any issue/pr number
 * or balloon into a design essay, so a cleaned comment state stays
 * clean as it is created. Deterministic, diff-scoped, added-lines-only: it
 * only ever reads the `+` lines a PR introduces, so it can never flag the
 * pre-existing backlog owned by the comment-cleanup stream.
 *
 * Flag classes (per contiguous span of added comment lines):
 *  1. issue-reference: the span cites any `#NNN` issue/pr number. Historic and
 *     load-bearing references alike are forbidden; a comment cites the
 *     governing contract/rule by name/path/rule-id instead of a number.
 *  2. design-essay: the span exceeds the added-comment-block line threshold
 *     (a calibration knob, not a hard invariant).
 *
 * Escape: an added comment line carrying the inline marker
 * `comment-discipline:allow` exempts its whole span, so a genuinely
 * load-bearing exception is retained without weakening the check.
 *
 * Pure computation (no git I/O) lives in `computeCommentDiscipline`; the
 * git-side wrapper is `evaluateCommentDiscipline`, mirroring
 * `evaluateAdrTripwire` in check-adr-tripwire.mjs.
 */
import { execFileSync } from "node:child_process";
import { decodeGitDiffPathToken } from "@dev-loops/core/analysis/diff-analyzer";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { assertPlausibleRef, parseCommandArgs } from "../_cli-primitives.mts";
import { isCommentLine } from "../lib/comment-line.mts";
import { DIFF_ISOLATION_FLAGS } from "../lib/git-delta.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mts";

// Calibration knob (ponytail: default; raise if long invariant docs trip it).
export const DEFAULT_MAX_ADDED_COMMENT_BLOCK_LINES = 40;
export const ESCAPE_MARKER = "comment-discipline:allow";
const ISSUE_REF_RE = /#\d{1,6}\b/gu;

// Runtime-source code files that carry comments. JSON is excluded (no comment
// syntax); markdown/docs are not code. Test files and generated mirrors are
// excluded below so the guard stays high-precision on runtime source.
// Whitespace at the end of a name does not change its file kind.
const JS_FAMILY_RE = /\.(mjs|cjs|js|ts|mts|cts)\s*$/u;
const SHELL_RE = /\.sh\s*$/u;
const EXCLUDED_PATH_RE = /(^|\/)(node_modules|\.claude|tmp|docs)\//u;
const TEST_FILE_RE = /(^|\/)(test|__tests__)\/|\.test\.[mc]?[jt]s\s*$/u;

interface Finding {
  type: string;
  path: string;
  lines?: number;
  snippet: string;
}

interface Span {
  file: string;
  lines: string[];
  escaped: boolean;
}

function isRuntimeSourceFile(p: unknown) {
  if (typeof p !== "string" || p.length === 0) return false;
  if (EXCLUDED_PATH_RE.test(p) || TEST_FILE_RE.test(p)) return false;
  return JS_FAMILY_RE.test(p) || SHELL_RE.test(p);
}

function countDistinctIssueRefs(text: string) {
  const refs = new Set(text.match(ISSUE_REF_RE) ?? []);
  return refs.size;
}

/**
 * Compute the comment-discipline outcome for one unified diff. Pure — no git,
 * no fs — so fixtures drive every branch directly.
 *
 * @param {object} input
 * @param {string} [input.diffOutput] — `git diff --unified=0 base...head` text
 * @param {number} [input.maxAddedCommentBlockLines] — design-essay threshold
 */
export function computeCommentDiscipline({
  diffOutput = "",
  maxAddedCommentBlockLines = DEFAULT_MAX_ADDED_COMMENT_BLOCK_LINES,
}: { diffOutput?: string; maxAddedCommentBlockLines?: number } = {}) {
  const findings: Finding[] = [];
  let currentFile: string | null = null;
  let runtimeFile = false;
  let span: Span | null = null;

  const flushSpan = () => {
    if (span === null) return;
    const text = span.lines.join("\n");
    if (!span.escaped) {
      if (countDistinctIssueRefs(text) >= 1) {
        findings.push({ type: "issue-reference", path: span.file, snippet: span.lines[0].trim().slice(0, 120) });
      }
      if (span.lines.length > maxAddedCommentBlockLines) {
        findings.push({ type: "design-essay", path: span.file, lines: span.lines.length, snippet: span.lines[0].trim().slice(0, 120) });
      }
    }
    span = null;
  };

  for (const line of diffOutput.split("\n")) {
    // Treat `+++ ` as a file header only when it parses to a real diff target
    // (`/dev/null` or a `b/`-prefixed path); an added source line whose content
    // begins with `++ ` also starts with `+++ ` and must fall through to the
    // added-line branch, not reset the current file.
    const p = line.startsWith("+++ ") ? decodeGitDiffPathToken(line.slice(4)) : "";
    if (p === "/dev/null" || p.startsWith("b/")) {
      flushSpan();
      currentFile = p === "/dev/null" ? null : p.replace(/^b\//u, "");
      runtimeFile = currentFile !== null && isRuntimeSourceFile(currentFile);
      continue;
    }
    if (line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")) {
      flushSpan();
      continue;
    }
    // Added content line (a `+` that is not the `+++` file header).
    if (line.startsWith("+")) {
      const content = line.slice(1);
      if (runtimeFile && currentFile !== null && isCommentLine(content, currentFile)) {
        if (span === null) span = { file: currentFile, lines: [], escaped: false };
        span.lines.push(content);
        if (content.includes(ESCAPE_MARKER)) span.escaped = true;
        continue;
      }
      flushSpan();
      continue;
    }
    // Context or removed line breaks a contiguous added-comment span.
    flushSpan();
  }
  flushSpan();

  if (findings.length === 0) {
    return { ok: true, outcome: "pass", findings, reasons: [] };
  }
  const reasons = findings.map((f) => f.type === "issue-reference"
    ? `${f.path}: added comment cites an issue/pr number (LOCAL-COMMENT-DISCIPLINE forbids any); cite the governing contract/rule by name/path/rule-id instead: "${f.snippet}"`
    : `${f.path}: added comment block is ${f.lines} lines, over the ${maxAddedCommentBlockLines}-line design-essay threshold (LOCAL-COMMENT-DISCIPLINE): "${f.snippet}"`);
  reasons.push(
    `Comment discipline blocked: an added runtime-source comment violates LOCAL-COMMENT-DISCIPLINE. State a current invariant and cite the governing contract/rule by name/path/rule-id, never an issue/pr number; add \`${ESCAPE_MARKER}\` to the comment to admit a genuinely load-bearing exception.`,
  );
  return { ok: false, outcome: "block", findings, reasons };
}

/**
 * Evaluate comment discipline against a locally-resolvable base...head diff.
 * Never runs `git fetch`; three-dot diff scopes to what this branch added.
 */
export async function evaluateCommentDiscipline({
  base = "",
  head = "HEAD",
  repoRoot = process.cwd(),
  env = process.env,
  maxAddedCommentBlockLines = DEFAULT_MAX_ADDED_COMMENT_BLOCK_LINES,
}: { base?: string; head?: string; repoRoot?: string; env?: NodeJS.ProcessEnv; maxAddedCommentBlockLines?: number } = {}) {
  assertPlausibleRef(base, "--base");
  assertPlausibleRef(head, "--head");
  const gitEnv = gitEnvNoDirOverrides(env);
  // The shared isolation set pins the diff prefixes, algorithm and renames (a renamed+edited file stays an R pair), so the analyzed bytes are environment-independent.
  const diffOutput = execFileSync(
    "git",
    [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--unified=0", "--no-color", `${base}...${head}`],
    { cwd: repoRoot, env: gitEnv, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
  ).toString();
  return computeCommentDiscipline({ diffOutput, maxAddedCommentBlockLines });
}

const USAGE = `Usage: check-comment-discipline.mjs --base <ref> [--head <ref>]

Fail-closed comment-discipline guard (rule LOCAL-COMMENT-DISCIPLINE).
Diff-scoped and added-lines-only: flags newly added runtime-source comments
that cite any #NNN issue/pr number (cite the governing contract/rule by
name/path/rule-id instead) or exceed the design-essay comment-block threshold.
An added comment line carrying \`${ESCAPE_MARKER}\` exempts its span. Never
reads pre-existing comments. Emits pass | block.

Required:
  --base <ref>          Git ref to diff against (git diff <ref>...<head>)

Optional:
  --head <ref>          Git ref for the PR head (default: HEAD)

Exit codes:
   0  pass    1  block    2  argument/usage error

${JQ_OUTPUT_USAGE}`;

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, base: { type: "string" }, head: { type: "string" } };

interface Options extends OutputOptions {
  base?: string;
  head?: string;
}

interface Seams {
  repoRoot?: string;
}

type Payload = ReturnType<typeof computeCommentDiscipline> & { error?: string };

export function parseCheckCommentDisciplineCliArgs(argv: readonly string[]) {
  const parseError = buildParseError(USAGE);
  const options: Options = { base: undefined, head: "HEAD", help: false, ...parseCommandArgs<Options>(argv, OPTIONS, parseError, { positionalLabel: null }) };
  if (!options.help && !options.base) throw parseError("check-comment-discipline requires --base <ref>");
  return options;
}

async function operate({ base, head }: Options, { env, repoRoot = process.cwd() }: CommandContext & Seams) {
  const result = await evaluateCommentDiscipline({ base, head, repoRoot, env });
  const payload: Payload = { ...result, ok: result.outcome === "pass" };
  if (result.outcome !== "pass") payload.error = "comment_discipline_block";
  return payload;
}

const SHELL: CommandShell<Options, Payload, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseCheckCommentDisciplineCliArgs,
  operate,
  argumentExit: 2,
  errorExit: () => 2,
  formatError: (error) => formatCliError(error, { usage: USAGE }),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
