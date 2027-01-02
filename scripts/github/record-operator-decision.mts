#!/usr/bin/env node
/**
 * decision record — the sanctioned writer of an operator decision comment (OPERATOR-DECISION-RECORDER).
 * It writes the record-only kinds `accept`, `exempt` and `defer`. The `permissions.ask` rule in
 * .claude/settings.json is the operator's approval prompt, so the recorder runs only under Claude
 * (`CLAUDECODE=1`); any other harness refuses with `harness_without_permission_prompt`.
 */
import { readFile } from "node:fs/promises";

import { buildParseError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCommandArgs, parseIssueNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { unknownArgumentError, type OptionSpec } from "@dev-loops/core/cli/primitives";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { viewIssue } from "@dev-loops/core/github/issue-reads";
import { viewPr } from "@dev-loops/core/github/pr-reads";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { commentIssue } from "@dev-loops/core/github/issue-ops";
import { isClaudeHarness } from "@dev-loops/core/loop/harness-detect";
import { assertSupportedKind, buildDecisionComment, HEADER_MARKER, isFullHead, parseAnswerFile } from "@dev-loops/core/github/operator-decision-record";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";

const USAGE = `Usage: dev-loops-run cli/index.mjs decision record --repo <owner/name> --target <pr|issue> <number> --kind <accept|exempt|defer> [--head <40-hex>] --operator-answer-file <path> --body-file <path>
Post one operator decision comment: a reason line, a \`dev-loops:operator-decision\` header, the quoted question and answer, then the body.
The operator answer file is JSON: {"question": "...", "option": "...", "answer": "..."} as the question tool returned them.
--head is required for a PR target (it must be the live head) and refused for an issue target.
Runs only under Claude Code (CLAUDECODE=1) behind the \`permissions.ask\` prompt; elsewhere it refuses with
reason harness_without_permission_prompt and the operator posts the line by hand.
Success (stdout, JSON): { "ok": true, "action": "decision_recorded", "repo": "...", "target": "...", "number": 0, "kind": "...", "commentUrl": "..." }
Refusal (stderr, JSON, exit 1): { "ok": false, "refused": true, "reason": "<code>", "detail": "..." }
Reason codes: harness_without_permission_prompt, head_required, head_forbidden, head_malformed, file_unreadable,
answer_file_invalid, empty_body, header_marker_in_input, comment_guard_refused, target_closed, target_is_pull_request,
stale_head, recorder_error.
${JQ_OUTPUT_USAGE}`.trim();
const parseError = (message: string) => buildParseError(USAGE)(message);

interface RecordOptions extends OutputOptions {
  number?: number;
  repo?: string;
  target?: string;
  kind?: string;
  head?: string;
  answerFile?: string;
  bodyFile?: string;
}
/** A parsed record: the parser refused a missing required value. */
type DecisionRequest = RecordOptions & Required<Pick<RecordOptions, "number" | "repo" | "target" | "kind" | "answerFile" | "bodyFile">>;
interface Seams {
  run?: typeof defaultRunChild;
}
type Refusal = ReturnType<typeof refuse>;
type Recorded = (Refusal & { refused: true }) | { ok: true; refused?: undefined; action: string; repo: string; target: string; number: number; kind: string; commentUrl: string | null };

const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  target: { type: "string" },
  kind: { type: "string" },
  head: { type: "string" },
  "operator-answer-file": { type: "string" },
  "body-file": { type: "string" },
};

export function parseRecordCliArgs(argv: readonly string[]): DecisionRequest {
  const { _positional: [number, extra], repo, target, kind, head, operatorAnswerFile, bodyFile, help, jq, silent = false, ...rest } =
    parseCommandArgs<Omit<RecordOptions, "number"> & { _positional: string[]; operatorAnswerFile?: string }>(argv, OPTIONS, parseError, { allowPositionals: true, flagPattern: /^--/u, positionalLabel: null });
  // `as`: a help run has no required value, and the runner reads only `help` from it.
  const o = { jq, silent, ...rest, help: false } as DecisionRequest;
  if (help) return { ...o, help };
  if (extra !== undefined) throw unknownArgumentError(extra, parseError, { help: true });
  if (number !== undefined) o.number = parseIssueNumber(number, parseError);
  Object.assign(o, { repo: repo?.trim(), target: target?.trim(), kind: kind?.trim(), head: head?.trim(), answerFile: operatorAnswerFile?.trim(), bodyFile: bodyFile?.trim() });
  if (!o.repo || !o.target || o.number === undefined || !o.kind || !o.answerFile || !o.bodyFile) {
    throw parseError("decision record requires --repo, --target <pr|issue> <number>, --kind, --operator-answer-file and --body-file");
  }
  if (o.target !== "pr" && o.target !== "issue") throw parseError("--target must be pr or issue");
  try { parseRepoSlug(o.repo); assertSupportedKind(o.kind); } catch (e) { throw parseError(messageOf(e)); }
  return o;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refuse = (reason: string, detail: string) => ({ ok: false, refused: true as const, reason, detail: `OPERATOR-DECISION-RECORDER: ${detail}` });
const readText = (path: string) => readFile(path).catch((e: NodeJS.ErrnoException) => { throw Object.assign(e, { unreadable: path }); });

export async function recordDecision(o: DecisionRequest, { env = process.env, ghCommand = "gh", run = defaultRunChild }: Seams & { env?: NodeJS.ProcessEnv; ghCommand?: string } = {}): Promise<Recorded> {
  if (!isClaudeHarness(env)) {
    return refuse("harness_without_permission_prompt", "this harness has no per-call permission prompt, so the recorder does not run; the operator posts the decision comment by hand");
  }
  // The exported entry re-validates what parseRecordCliArgs checks, so a direct caller cannot post an unsupported kind.
  try { assertSupportedKind(o.kind); } catch (e) { return refuse("kind_unsupported", messageOf(e)); }
  if (o.target !== "pr" && o.target !== "issue") return refuse("target_invalid", "target must be pr or issue");
  const isPr = o.target === "pr";
  if (isPr && o.head === undefined) return refuse("head_required", "a PR target needs --head <40-hex>");
  if (!isPr && o.head !== undefined) return refuse("head_forbidden", "an issue target has no head; drop --head");
  // `!`: the line above refused a PR target without a head.
  if (isPr && !isFullHead(o.head!)) return refuse("head_malformed", "--head must be a full 40-hex SHA");
  let answerBytes: Buffer;
  let body: string;
  try {
    answerBytes = await readText(o.answerFile);
    body = (await readText(o.bodyFile)).toString("utf8");
  } catch (e) {
    const { unreadable, code } = e as NodeJS.ErrnoException & { unreadable?: string };
    if (unreadable) return refuse("file_unreadable", `cannot read ${unreadable} (${code ?? "unknown error"})`);
    throw e;
  }
  let answer: ReturnType<typeof parseAnswerFile>;
  try { answer = parseAnswerFile(answerBytes.toString("utf8")); } catch (e) { return refuse("answer_file_invalid", messageOf(e)); }
  if (body.trim() === "") return refuse("empty_body", "the body file is empty");
  // The parsed fields, not the raw bytes: a JSON escape such as `:` hides the marker from a byte check.
  if ([answer.question, answer.option, answer.answer, body].some((text) => text.includes(HEADER_MARKER))) return refuse("header_marker_in_input", `the answer file and the body must not contain ${HEADER_MARKER}`);
  // The guard runs before any GitHub read (OPERATOR-OWNED-LINE); only the target's own number may appear bare.
  const comment = buildDecisionComment({ kind: o.kind, targetType: o.target, number: o.number, head: o.head ?? null, answerBytes, answer, body });
  const allowedRefs = [String(o.number)];
  try { guardCommentBodyNoIssuePrIds(comment, { ref: "operator decision comment", allowedRefs }); } catch (e) { return refuse("comment_guard_refused", messageOf(e)); }
  const live = isPr
    ? (await viewPr({ repo: o.repo, pr: o.number, fields: "state,headRefOid" }, { env })).pr
    : (await viewIssue({ repo: o.repo, issue: o.number, fields: "state,url" }, { env })).issue;
  if (!isPr && /\/pull\/\d+$/u.test(String(live.url))) return refuse("target_is_pull_request", `#${o.number} is a pull request; use --target pr`);
  if (live.state !== "OPEN") return refuse("target_closed", `the ${o.target} is ${String(live.state).toLowerCase()}`);
  if (isPr && live.headRefOid !== o.head) return refuse("stale_head", `--head is not the live head ${live.headRefOid}`);
  const { commentUrl } = await commentIssue({ repo: o.repo, issue: o.number, body: comment, allowedRefs }, { env, ghCommand, run });
  return { ok: true, action: "decision_recorded", repo: o.repo, target: o.target, number: o.number, kind: o.kind, commentUrl };
}

const SHELL: CommandShell<DecisionRequest, Recorded, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseRecordCliArgs,
  operate: (options, { env, ghCommand, run }) => recordDecision(options, { env, ghCommand, run }).catch((e) => refuse("recorder_error", messageOf(e))),
  // A refusal is printed whole on stderr with exit 1; no output filter applies to it.
  render: (result) => (result.refused ? `${JSON.stringify(result)}\n` : undefined),
  outputToStderr: (result) => result.refused === true,
  exitCode: (result, _options, code) => (result.refused ? 1 : code),
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
