#!/usr/bin/env node
import { buildParseError, isDirectCliRun, formatCliError } from "../_core-helpers.mts";
import { parseCliTokens, parsePrNumber } from "../_cli-primitives.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";
import { GATE_NAMES } from "./_gate-names.mts";
import { retireGateRound } from "./_stale-round-retirement.mts";

const USAGE = `Usage: retire-gate-round.mjs --gate <draft_gate|pre_approval_gate> --head-sha <sha> --reason <text> [--findings-dir <dir>] [--round-id <id> --repo <owner/name> --pr <number>] [--tmp-root <dir>]
Retire ONE GATE's review round at one head: move every regular reviewer
sentinel and dispatch-prompt record of that gate keyed by that full head
out of the live namespaces into an audited retirement directory, preserving
the original bytes without parsing JSON, so a FRESH fan-out can run at the
same head after the gate-context bundle was legitimately rebuilt.

This is the sanctioned rebuild-and-retire path (GATE-EXEC-ROUND-RETIREMENT in
skills/docs/gate-review-sub-loop-contract.md), the complement of the
same-head retry: the retry covers an UNCHANGED prefix (hash equality proves
byte identity), retirement covers a REBUILT prefix (the whole round restarts
so every reviewer of the new round agrees on the one new hash).
verify-briefing-prefixes.mjs keeps failing closed on mixed hashes within a
live round — retired sentinels and dispatch records live under a subdirectory
the flat verifier scans never read, so retired bindings cannot poison fresh fan-in.

Required:
  --gate <name>          Which gate's round to retire: draft_gate or
                         pre_approval_gate. Sentinel and dispatch-record scopes
                         are gate-prefixed (draft-gate- / pre-approval-gate-).
                         Each sweep matches gate prefix + full-head suffix
                         independently, leaving the other gate's round untouched.
  --head-sha <sha>       FULL 40- or 64-char head SHA the round was keyed by (the
                         record filename suffix). A short prefix would match
                         nothing and read as a vacuous success — rejected.
  --reason <text>        Why the round is being retired (recorded verbatim in
                         the audit record; retirement is explicit and audited,
                         never a side effect).
Optional:
  --findings-dir <dir>   The round's per-angle findings artifacts directory.
                         When given it MUST exist as a real directory (no
                         symlink) whose basename names the retired head SHA —
                         both checks fail closed rather than silently leaving
                         artifacts live or relocating an unrelated directory.
                         It is moved into the retirement directory, an
                         explicit discard recoverable for AUDIT only. Pass it
                         whenever artifacts were written for the retired
                         round: at the SAME head, a stale artifact would pass
                         the consolidate-fanin --head-sha stamp guard and
                         silently mix into the new round's fan-in.
  --repo <owner/name>    Repo slug for the canonical artifacts-directory check
                         (#1626). When --findings-dir is omitted and
                         --no-findings-artifacts is not set, retirement
                         REFUSES if the canonical per-angle findings directory
                         (tmp/gate-reviews/<slug>/pr-<N>/<gate>-<headSha>/,
                         the path write-gate-context.mjs / consolidate-fanin
                         use) exists — its artifacts would stay LIVE and mix
                         into the next round's fan-in. Required for that check
                         alongside --pr unless --no-findings-artifacts opts out.
  --pr <number>          PR number for the canonical artifacts-directory check
                         (#1626). See --repo.
  --no-findings-artifacts  Explicit opt-out from the canonical artifacts-directory
                         check (#1626): acknowledge that the retired round's
                         per-angle findings artifacts (if any) are left LIVE at
                         this head. Use only when no canonical artifacts dir
                         exists or the operator accepts the live-artifact risk.
  --round-id <id>        Bind the retirement to one emitted round: the roundId of
                         the keyed emit plan (or its .prior sidecar) under
                         --tmp-root. Requires --repo and --pr. When the plan
                         records another roundId, or no plan exists, the tool
                         REFUSES with round_mismatch before moving anything (a
                         newer emission at the same head, --pending included,
                         makes an older command stale). When a non-partial
                         retirement record of the same gate and roundId already
                         exists, the tool returns noop: true with that record's
                         retirementDir and moves nothing. The record keeps roundId.
  --tmp-root <dir>       Root tmp directory holding sentinels and dispatch records
                         (default: tmp). MUST exist as a directory — a missing
                         root fails closed rather than reading as an empty round.

Output (stdout, JSON):
  { "ok": true, "gate": "...", "headSha": "...", "retired": <n>,
    "sentinels": [...], "dispatchPromptRecords": [...],
    "findingsDirRetired": <bool>, "retirementDir": "...", "noop": <bool> }
  retired remains the SENTINEL count. dispatchPromptRecords lists sorted
  successfully moved basenames, also recorded in retirement.json.
  A gate+head with no sentinels, no matching dispatch records, and no
  --findings-dir to move is a NO-OP (retired: 0, dispatchPromptRecords: [],
  noop: true), not an error.
On error (stderr, JSON): { "ok": false, "error": "...",
  "partiallyRetired"?: [...], "partiallyRetiredDispatchPromptRecords"?: [...],
  "retirementDir"?: "..." } — a move failure reports separate successful
  sentinel and dispatch-record basenames and their retirement directory.
  A partial audit is still attempted; failure to persist an audit remains an
  error, never clean success. The next context rebuild or full emission at the
  head retires the whole round of that gate and marks the partial audit completed.
  A --round-id mismatch exits 1 with { "ok": false, "refusal": "round_mismatch",
  "error": "...", "recovery": "Run \`loop gate-coordination --repo <r> --pr <n>\` to re-read the round" }.
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success (including the no-op)
  1  Argument error, a round_mismatch refusal, a missing --findings-dir path, or a move failure
     (partial retirement is reported as above)
  2  Invalid --jq filter or --fields list (a syntax error changes nothing)`.trim();

const VALID_GATES = new Set(GATE_NAMES);
const parseError = buildParseError(USAGE);

const FLAG_OPTIONS: Parameters<typeof parseCliTokens>[1] = {
  help: { type: "boolean", short: "h", inline: "refuse" },
  gate: { type: "string" },
  "head-sha": { type: "string" },
  reason: { type: "string" },
  "findings-dir": { type: "string" },
  repo: { type: "string" },
  pr: { type: "string" },
  "no-findings-artifacts": { type: "boolean" },
  "tmp-root": { type: "string" },
  "round-id": { type: "string" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
};

export function parseRetireGateRoundArgs(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true as const };
  }
  const { values } = parseCliTokens(argv, FLAG_OPTIONS, parseError, { flagPattern: /^-/u });
  // A grouped -hs ends the parsing too, so no later option was read.
  if (values.get("help") === true) return { help: true as const };
  const flagValue = (name: string) => values.get(name) ?? null;
  const gate = flagValue("gate");
  if (gate === null || !VALID_GATES.has(gate)) {
    throw parseError("Missing or invalid --gate — must be draft_gate or pre_approval_gate (retirement is per gate-round; the other gate's live sentinels at the same head must never be swept)");
  }
  const headShaRaw = flagValue("head-sha");
  if (headShaRaw === null) {
    throw parseError("Missing required argument: --head-sha <sha>");
  }
  const headSha = headShaRaw.trim().toLowerCase();
  if (!FULL_HEAD_SHA_RE.test(headSha)) {
    throw parseError("--head-sha must be the FULL 40- or 64-char hex head SHA the sentinels are keyed by (a short prefix would match nothing and read as a vacuous success)");
  }
  const reason = flagValue("reason");
  if (reason === null || reason.trim().length === 0) {
    throw parseError("Missing required argument: --reason <text> — retirement is explicit and audited (GATE-EXEC-ROUND-RETIREMENT)");
  }
  const findingsDir = flagValue("findings-dir");
  const repo = flagValue("repo");
  const prRaw = flagValue("pr");
  let pr = null;
  if (prRaw !== null) {
    // #1645: route through the shared parsePrNumber primitive so the
    // positive-integer rule lives in one place (@dev-loops/core/cli/primitives).
    pr = parsePrNumber(prRaw, parseError);
  }
  const noFindingsArtifacts = values.get("no-findings-artifacts") === true;
  const tmpRoot = flagValue("tmp-root");
  const roundIdRaw = flagValue("round-id");
  if (roundIdRaw !== null && roundIdRaw.trim().length === 0) {
    throw parseError("--round-id must not be empty");
  }
  if (roundIdRaw !== null && (repo === null || pr === null)) {
    throw parseError("--round-id requires --repo and --pr (they key the emit plan that holds the round)");
  }
  return {
    jq: flagValue("jq") ?? undefined,
    silent: values.get("silent") === true,
    fields: flagValue("fields") ?? undefined,
    help: false as const,
    gate,
    headSha,
    reason: reason.trim(),
    findingsDir: findingsDir ?? null,
    repo: repo ?? null,
    pr,
    noFindingsArtifacts,
    tmpRoot: tmpRoot ?? "tmp",
    roundId: roundIdRaw === null ? null : roundIdRaw.trim(),
  };
}

async function main() {
  let options: ReturnType<typeof parseRetireGateRoundArgs>;
  try {
    options = parseRetireGateRoundArgs(process.argv.slice(2));
  } catch (error: any) {
    process.stderr.write(`${formatCliError(error)}\n`);
    // A valueless --jq keeps its documented exit 2.
    process.exitCode = error.message === "Missing value for --jq" ? 2 : 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent }) ?? preflightJqFilter(options.jq);
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  try {
    const result = await retireGateRound(options);
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error: any) {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      ...(typeof error?.refusal === "string" ? { refusal: error.refusal } : {}),
      error: error instanceof Error ? error.message : String(error),
      ...(typeof error?.recovery === "string" ? { recovery: error.recovery } : {}),
      ...(Array.isArray(error?.partiallyRetired) ? { partiallyRetired: error.partiallyRetired } : {}),
      ...(Array.isArray(error?.partiallyRetiredDispatchPromptRecords) ? { partiallyRetiredDispatchPromptRecords: error.partiallyRetiredDispatchPromptRecords } : {}),
      ...(typeof error?.retirementDir === "string" ? { retirementDir: error.retirementDir } : {}),
    })}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  await main();
}
