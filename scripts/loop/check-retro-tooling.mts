#!/usr/bin/env node
/**
 * check-retro-tooling
 *
 * Deterministic, dependency-free verifier for the internal-tooling-only rule.
 * Given a transcript of the shell commands the agent ran during a
 * dev-loop run, it detects AGENT-LEVEL raw escape-hatch calls that should have
 * gone through internal dev-loops tooling:
 *   - `gh ...` (incl. `gh api`, `gh ... --jq`)
 *   - `python` / `python3`
 *   - `node` inline interpreter forms (`-e`/`--eval`/`-p`, stdin `-`, heredoc)
 *
 * These three are the same breach: reaching past the dev-loops tooling to read
 * or parse tool output with a raw call. The verifier returns the list of
 * violations so the retrospective author can record them in
 * `behavioralReview.rawCallViolations` and set `behavioralReview.internalToolingOnly`.
 *
 * Input source (how the harness feeds it):
 *   Newline-delimited shell commands — one top-level command per line — as the
 *   agent actually invoked them, or a Claude Code session transcript (JSONL) whose
 *   Bash tool_use commands are extracted. Pass either form via a file
 *   (`--transcript <path>`) or pipe it on stdin; both paths run the same extraction.
 *   Each line is one Bash-tool invocation's command string.
 *
 * ALLOWED (NOT a violation):
 *   - dev-loops subcommands and `node scripts/....mjs` invocations. Those scripts
 *     legitimately call gh/GraphQL/etc. internally — that IS the tooling.
 *   - A small explicit allowlist of write-ops that have no internal wrapper today:
 *     `gh pr ready`. This is recorded as `allowedWriteOps` rather
 *     than a violation so the gate is not blocked forever on an unavoidable gap.
 *     (`gh pr merge` was removed once its wrapper — scripts/github/merge-pr.mjs —
 *     shipped, so a raw `gh pr merge` is now a flagged violation per
 *     RAW-GH-PR-MERGE-BYPASS.)
 *     Once an op gains a sanctioned wrapper it is removed from this allowlist so a
 *     raw agent-level call is flagged (the analyzer only ever sees agent Bash-tool
 *     commands, never a wrapper's internal subprocess, so no false positive results).
 *
 * VIOLATION (agent-level raw call):
 *   - `gh ...` at the start of a command segment (start of line, or after
 *     `&&`, `||`, `|`, `;`) that is not in the write-op allowlist.
 *   - `python` / `python3` at the start of a command segment.
 *   - `node` inline interpreter (`-e`/`--eval`/`-p`, stdin `-`, heredoc; the OPS-NO-INLINE-INTERPRETER forms) at the start of a command segment.
 *   - a `node` or `python`/`python3` inline form inside `$(...)` or backticks anywhere in a segment
 *     (`X=$(node -e 1)`), reported with the `node inline`, `python3` or `python` label.
 *
 * Head normalization (before classifying a segment, fail-closed):
 *   - strips leading `NAME=value ` env-assignment prefixes (`GH_TOKEN=x gh api`)
 *   - strips a leading wrapper binary from {sudo, env, xargs, time, nice, command}
 *     and re-classifies the remainder (`sudo gh api`, `xargs gh api`, `env gh api`)
 *   - reduces a path-prefixed binary to its basename (`./node_modules/.bin/gh`,
 *     `/usr/bin/python3`) so the real tool is matched.
 *
 * Known limitations (honest):
 *   - Segment splitting uses the shared `tokenizeShellCommand` (quote-aware), so a `;`/`|`
 *     inside a quoted argument does not start a segment. A line the tokenizer cannot
 *     close falls back to a plain top-level split on `&&`, `||`, `|`, `;`. It catches the
 *     common raw-call forms (incl. the env/wrapper/path-prefixed ones above), but
 *     deeply obfuscated calls — aliases, `eval` with a variable payload — may evade it. Payload
 *     words (the text after `eval` or a `-c` flag) and substitution segments are split too. Prefer single-line, single-purpose commands in transcripts.
 */
import { readFileSync } from "node:fs";
import process from "node:process";
import { isDirectCliRun } from "@dev-loops/core/cli/helpers";
import { isPayloadWord, scanInlineInterpreter, stripLeadingWrappers, tokenizeShellCommand } from "@dev-loops/core/loop/bash-command-classify";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";

// The parts of a tokenizeShellCommand result that this checker reads.
interface Word {
  raw: string;
  value: string;
  start: number;
  end: number;
  subs: { segments: Segment[] }[];
}

interface Heredoc {
  delimiter: string;
  quoted: boolean;
  closed: boolean;
  body: string;
  bodyStart: number;
  bodyEnd: number;
}

interface Segment {
  words: Word[];
  heredocs: Heredoc[];
  pipedOut?: boolean;
}

const USAGE = `Usage: check-retro-tooling.mjs [--transcript <path>]... [--json]

Reads a newline-delimited transcript of agent shell commands, or Claude Code
session transcripts (JSONL), from each --transcript or stdin and reports agent-level raw gh/python/node -e calls (internal-tooling-only
rule, issue #982).

Options:
  --transcript <path>   Repeatable. A file of newline-delimited commands, or a Claude Code session
                        transcript (JSONL) whose Bash tool commands are extracted. Default: read stdin
  --json                Emit machine-readable JSON (default: human summary)

${JQ_OUTPUT_USAGE}
(--jq/--silent only apply together with --json; the default text output is unaffected.)

Exit codes:
  0  No violations
  1  One or more violations found
  2  Argument/runtime error, unreadable or empty input, or invalid --jq filter`;

/**
 * Write-ops recorded distinctly (as allowedWriteOps, not violations) so the gate
 * is not blocked forever on an unavoidable gap. These have no internal wrapper yet.
 * Keep this set SMALL and explicit; remove an entry once a wrapper exists so a raw
 * agent-level call is flagged (as `gh issue create`/`edit`, `gh label create` now
 * are — their wrappers live under scripts/github/).
 * @type {ReadonlyArray<RegExp>}
 */
const ALLOWED_WRITE_OPS = Object.freeze([
  // `gh pr merge` is NO LONGER allowlisted (RAW-GH-PR-MERGE-BYPASS): it now has a
  // sanctioned wrapper (scripts/github/merge-pr.mjs), so a raw agent-level
  // `gh pr merge` is flagged as a violation directing the caller to the wrapper. The analyzer only
  // ever sees the agent's own top-level Bash commands, never merge-pr.mjs's
  // internal subprocess, so removing it produces no false positive.
  /^gh\s+pr\s+ready\b/,
]);

/**
 * Split a command line into top-level segments with the shared tokenizer, so a separator inside a quoted argument
 * (`--notes "11 were node -e; python3 -c denied"`) never starts a segment. A line the tokenizer cannot close
 * (a transcript entry such as `don't merge yet`) falls back to the plain split on &&, ||, |, ;.
 */
function splitSegments(line: string): string[] {
  const tok = tokenizeShellCommand(line);
  // Segments inside `$(...)`/backticks run too, so each substitution's segments are traversed like top-level ones (offsets index LINE).
  const walk = (segments: Segment[]): string[] => segments.filter((s) => s.words.length > 0).flatMap((s) => [line.slice(s.words[0].start, s.words.at(-1)?.end), ...s.words.filter((w, k) => isPayloadWord(s.words, k)).flatMap((w) => splitSegments(w.value)), ...s.words.flatMap((w) => w.subs.flatMap((sub) => walk(sub.segments)))]);
  const parts: string[] = tok.incomplete ? line.split(/&&|\|\||\||;/g) : walk(tok.segments);
  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * Classify a single command segment.
 * @returns {{ kind: "violation"|"allowedWriteOp"|"clean", tool?: string }}
 */
function classifySegment(rawSegment: string) {
  // The shared matcher runs first, so an allowed head (`gh pr ready 5 $(node -e 1)`) never hides a substitution from it.
  if (scanInlineInterpreter(rawSegment)) {
    // The label names the matched form: a python head (plain, wrapped, or at the head of a substitution), else node inline.
    // Each candidate (the head up to its first substitution, and each substitution body) must itself hit the matcher, so a python script call beside a node hit never labels python.
    const candidates = [rawSegment.split(/\$\(|`/)[0], ...[...rawSegment.matchAll(/(?:\$\(|`)([^)`]*)/g)].map((m) => m[1])];
    // The digit comes from the stripped head that matched, never from a python path earlier in the raw text.
    const py = candidates.map((c) => (/^(?:\S*\/)?python(3?)\b/.exec(stripLeadingWrappers(c.trim())) ?? [])[1]).find((d, i) => d !== undefined && scanInlineInterpreter(candidates[i]));
    return { kind: "violation", tool: py === undefined ? "node inline" : `python${py}` };
  }
  const segment = stripLeadingWrappers(rawSegment);
  // `node scripts/....mjs` (or any script path) is allowed tooling; only inline
  // eval forms are violations. Check node first so script invocations pass.
  if (/^node\b/.test(segment)) {
    return scanInlineInterpreter(segment) ? { kind: "violation", tool: "node inline" } : { kind: "clean" };
  }
  if (/^gh\b/.test(segment)) {
    if (ALLOWED_WRITE_OPS.some((re) => re.test(segment))) {
      return { kind: "allowedWriteOp", tool: "gh" };
    }
    return { kind: "violation", tool: "gh" };
  }
  if (/^python3?\b/.test(segment)) {
    return { kind: "violation", tool: /^python3\b/.test(segment) ? "python3" : "python" };
  }
  return { kind: "clean" };
}

// collapseCommand's marker line for a command holding a heredoc it cannot prove to be data.
const UNPROVEN_HEREDOC = "\u0000unproven-heredoc:";

/**
 * Analyze a transcript of newline-delimited shell commands.
 *
 * @param {string} transcript
 * @returns {{ violations: string[], allowedWriteOps: string[], internalToolingOnly: boolean }}
 */
export function analyzeTranscript(transcript: unknown) {
  const violations: string[] = [];
  const allowedWriteOps: string[] = [];
  const lines = String(transcript ?? "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith(UNPROVEN_HEREDOC)) {
      violations.push(`unproven heredoc: ${line.slice(UNPROVEN_HEREDOC.length)}`);
      continue;
    }
    for (const segment of splitSegments(line)) {
      const result = classifySegment(segment);
      if (result.kind === "violation") {
        violations.push(`${result.tool}: ${segment}`);
      } else if (result.kind === "allowedWriteOp") {
        allowedWriteOps.push(segment);
      }
    }
  }
  return { violations, allowedWriteOps, internalToolingOnly: violations.length === 0 };
}

/**
 * A Claude Code session transcript is JSONL; its Bash tool_use inputs are the commands. A line that is
 * not a JSON object stays a plain command line, so a newline-delimited transcript passes unchanged.
 */
export function extractBashCommands(text: unknown) {
  return String(text ?? "").split(/\r?\n/).flatMap((line) => {
    if (!line.trimStart().startsWith("{")) return [line];
    let entry;
    try { entry = JSON.parse(line); } catch { return [line]; }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) return [];
    return content.filter((part) => part?.type === "tool_use" && part.name === "Bash" && typeof part.input?.command === "string").map((part) => collapseCommand(part.input.command));
  }).join("\n");
}

// A trailing `\` continues the line only when the tokenizer still sees it as a word: a comment (full-line or trailing) swallows it.
function continues(line: string) {
  const words = tokenizeShellCommand(line).segments.at(-1)?.words;
  return Boolean(words?.length) && /(?:^|[^\\])(?:\\\\)*\\$/.test(words.at(-1).raw); // an even run of backslashes is escaped backslashes, not a continuation
}

/**
 * Reduce one multi-line Bash command to its logical lines: a trailing `\` joins the next line, and the body of a data
 * heredoc (the host is cat, tee or git commit) is dropped with its delimiter line, so body text never reads as a command.
 * A heredoc fed to any other host (bash, sh, python) is reported as an unproven heredoc, as is any incompletely tokenized command holding `<<`.
 * Heredocs come from tokenizeShellCommand, which is quote-aware and reads `$(( ))` as arithmetic.
 * A command whose later logical line starts with `#` is reported as an unproven heredoc, because the line analyzer cannot tell a comment from text inside a quoted argument.
 * shortcut: a quoted multi-line argument still splits per line; upgrade when a real session shows it.
 */
function collapseCommand(command: string) {
  const tok = tokenizeShellCommand(command);
  let text = command;
  // Fail closed: an unterminated heredoc runs to end of input and its body may expand, so any incomplete parse holding `<<` is reported.
  if (tok.incomplete && command.includes("<<")) return `${UNPROVEN_HEREDOC}${command.split("\n")[0]}`;
  if (!tok.incomplete) {
    const dropped: Heredoc[] = tok.segments.flatMap((seg: Segment) => dataHeredocs(seg, tok.segments.length === 1));
    // Fail closed: a closed heredoc that is not provably data (any host, quoted or not, at any substitution depth) is never proven clean.
    // The shell may expand its body, and the line analyzer cannot tell a literal `#` from a comment there, so the command is reported.
    const allHeredocs = (segments: Segment[]): Heredoc[] => segments.flatMap((seg) => [...seg.heredocs, ...seg.words.flatMap((w) => w.subs.flatMap((sub) => allHeredocs(sub.segments)))]);
    if (allHeredocs(tok.segments).some((h) => h.closed && !dropped.includes(h))) return `${UNPROVEN_HEREDOC}${command.split("\n")[0]}`;
    for (const h of dropped.sort((x, y) => y.bodyStart - x.bodyStart)) {
      // An empty body with an empty delimiter puts bodyEnd on the delimiter line's own newline; any other bodyEnd precedes the delimiter line.
      const end = text.indexOf("\n", h.delimiter === "" && h.bodyEnd === h.bodyStart ? h.bodyEnd : h.bodyEnd + 1);
      text = text.slice(0, h.bodyStart) + (end === -1 ? "" : text.slice(end));
    }
  }
  // Fail closed: a `#` after `$(` or a backtick (data heredoc bodies already dropped) may be a literal inside a substitution, not a comment; the line splitter cannot tell. Coarse on purpose.
  if (/(?:\$\(|`)[\s\S]*#/.test(text)) return `${UNPROVEN_HEREDOC}${command.split("\n")[0]}`;
  const out = [];
  let joined = "";
  for (const line of text.split(/\r?\n/)) {
    joined += line;
    if (joined.endsWith("\\") && continues(joined)) { joined = `${joined.slice(0, -1)} `; continue; }
    out.push(joined);
    joined = "";
  }
  if (joined) out.push(joined);
  // Fail closed: a later logical line that starts with `#` may be text inside a quoted argument, and the line analyzer would skip a call on it. Coarse on purpose.
  if (out.slice(1).some((l) => l.trim().startsWith("#"))) return `${UNPROVEN_HEREDOC}${command.split("\n")[0]}`;
  return out.join("\n");
}

/**
 * The closed heredocs of SEG whose body is data. Mirrors the shared dataHeredocs rule in bash-command-classify (not exported):
 * a bare cat, tee or git commit head with no env-assignment, substitution, process-substitution or `-c`/alias word, no pipe onward,
 * and a quoted delimiter or a body with no `$(`, backtick or `${ `. A cat or tee counts only as the lone segment, because a later segment may run the file it writes.
 */
function dataHeredocs(seg: Segment, alone: boolean): Heredoc[] {
  const [head, sub] = seg.words.map((w) => w.value);
  const host = ((head === "cat" || head === "tee") && alone) || (head === "git" && sub === "commit" && !seg.words.some((w) => /^(?:-c|--config)|alias\./i.test(w.value)));
  if (!host || seg.pipedOut || seg.words.some((w) => /^[A-Za-z_]\w*=/.test(w.raw) || /[<>]\(/.test(w.raw) || /[<>]\(/.test(w.value))) return [];
  const isData = (h: Heredoc) => h.closed && (h.quoted || !/\$\(|`|\$\{[\s|]/.test(h.body.replace(/\\\n/g, "")));
  const subs = seg.words.flatMap((w) => w.subs);
  if (subs.length === 0) return seg.heredocs.filter(isData);
  // `git commit -m "$(cat <<'EOF' ... EOF)"`: one substitution holding one bare, substitution-free cat segment is data, as in the shared rule
  const [inner] = subs[0].segments;
  if (head !== "git" || subs.length !== 1 || subs[0].segments.length !== 1 || inner.pipedOut || inner.words[0]?.value !== "cat" || inner.words.some((w) => w.subs.length > 0 || />|[<>]\(/.test(w.raw))) return [];
  return inner.heredocs.filter(isData);
}

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  silent: { type: "boolean", short: "s", inline: "refuse" },
  transcript: { type: "string", multiple: true },
  json: { type: "boolean", inline: "refuse" },
};

interface Options extends OutputOptions {
  transcript?: string[];
  json?: boolean;
}

interface Seams {
  stdin?: AsyncIterable<string | Buffer>;
}

/** The JSON payload, or `text` for the human summary. */
interface Result {
  ok: boolean;
  text?: string;
  internalToolingOnly?: boolean;
  rawCallViolations?: string[];
  allowedWriteOps?: string[];
}

async function readStdin(stdin: AsyncIterable<string | Buffer>) {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    return Buffer.concat(chunks).toString("utf8");
  } catch (err) {
    throw new Error(`failed to read stdin: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

async function operate({ transcript: files, json }: Options, { stdin = process.stdin }: CommandContext & Seams): Promise<Result> {
  const raw = files ? files.map((file) => readFileSync(file, "utf8")).join("\n") : await readStdin(stdin);
  // Empty means no input at all; a session with no Bash commands extracts to nothing and is clean.
  if (raw.trim().length === 0) throw new Error("empty transcript");
  const transcript = extractBashCommands(raw);

  const { violations, allowedWriteOps, internalToolingOnly } = analyzeTranscript(transcript);

  if (json) return { ok: internalToolingOnly, internalToolingOnly, rawCallViolations: violations, allowedWriteOps };
  const allowed = allowedWriteOps.length > 0 ? `Allowed write-ops (no wrapper yet): ${allowedWriteOps.length}\n` : "";
  const text = internalToolingOnly
    ? `internalToolingOnly: true — no agent-level raw gh/python/node -e calls found.\n${allowed}`
    : `internalToolingOnly: false — ${violations.length} raw-call violation(s):\n${violations.map((v) => `  - ${v}\n`).join("")}`;
  return { ok: internalToolingOnly, text };
}

// The error output of this command is plain text: the message, and the usage for an argument error.
const SHELL: CommandShell<Options, Result, Seams> = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs<Options>(argv, OPTIONS, null, { positionalLabel: null }),
  operate,
  argumentExit: 2,
  formatArgumentError: (error) => `${(error as Error).message}\n${USAGE}`,
  formatError: (error) => (error instanceof Error ? error.message : String(error)),
  errorExit: () => 2,
  render: (result) => result.text,
  outputToStderr: (result) => result.text !== undefined && !result.ok,
  exitCode: (result, _options, code) => (result.text === undefined ? code : result.ok ? 0 : 1),
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
