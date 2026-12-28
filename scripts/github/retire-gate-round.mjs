#!/usr/bin/env node
import { lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildParseError, isDirectCliRun, formatCliError } from "../_core-helpers.mts";
import { parseCliTokens, parsePrNumber } from "../_cli-primitives.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";
import { CHECKPOINT_SENTINEL_PREFIX } from "./verify-fresh-review-context.mjs";
import { GATE_NAMES, gateScopePrefix } from "./_gate-names.mjs";
import { buildGateEmitPlanPath, buildGateReviewsDir } from "./_gate-artifact-paths.mjs";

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
  error, never clean success.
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

const FLAG_OPTIONS = {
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

export function parseRetireGateRoundArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { help: true };
  }
  const { values } = parseCliTokens(argv, FLAG_OPTIONS, parseError, { flagPattern: /^-/u });
  // A grouped -hs ends the parsing too, so no later option was read.
  if (values.get("help") === true) return { help: true };
  const flagValue = (name) => values.get(name) ?? null;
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
    help: false,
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

/** The persisted emit plan, or the sidecar that survives its removal at the start of an emission; null when neither parses. The live plan wins over the sidecar. */
export async function readEmitPlan(key) {
  const planPath = buildGateEmitPlanPath(key);
  for (const file of [planPath, `${planPath}.prior`]) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch { /* try the sidecar, then treat the unit as live */ }
  }
  return null;
}

/** A refusal that the CLI prints as { ok: false, refusal, error, recovery }. */
function roundMismatch({ roundId, repo, pr, recordedId }) {
  const error = new Error(`round_mismatch: --round-id ${JSON.stringify(roundId)} is not the emitted round of this gate and head (${recordedId === null ? "no readable keyed emit plan" : `the keyed emit plan records ${JSON.stringify(recordedId)}`}) — refusing a retirement of a round this command was not built for`);
  error.refusal = "round_mismatch";
  error.recovery = `Run \`loop gate-coordination --repo ${repo} --pr ${pr}\` to re-read the round`;
  return error;
}

/** The retirementDir of the first non-partial record at this head that retired this gate and roundId; null when none. An unreadable record proves nothing. */
async function findRoundRetirement({ tmpRoot, headSha, gate, roundId }) {
  const retiredRoot = path.join(tmpRoot, "retired-gate-rounds", headSha);
  const names = (await readdir(retiredRoot).catch((err) => {
    if (err.code === "ENOENT") return [];
    throw err;
  })).map((name) => /^round-(\d+)$/.exec(name)).filter(Boolean).sort((a, b) => Number(a[1]) - Number(b[1]));
  for (const [name] of names) {
    try {
      const record = JSON.parse(await readFile(path.join(retiredRoot, name, "retirement.json"), "utf8"));
      if (record.gate === gate && record.roundId === roundId && record.partial === false) return path.join(retiredRoot, name);
    } catch { /* a missing or malformed record is no proof of a retirement */ }
  }
  return null;
}

/**
 * Programmatic narrowing (no CLI flag): `scopes` limits the sentinel and dispatch-record match to exactly
 * those gate-prefixed scopes, and `findingsFiles` moves just those artifact files into
 * `<retirementDir>/findings-artifacts/`. Both are used by the body-only rebuild to retire completed units only.
 */
export async function retireGateRound({ gate, headSha, reason, findingsDir = null, repo = null, pr = null, noFindingsArtifacts = false, tmpRoot = "tmp", scopes = null, findingsFiles = [], roundId = null }) {
  // Function-boundary re-validation, same rule as the CLI parser: a direct
  // programmatic caller must not bypass the full-SHA and audited-reason
  // guardrails.
  if (!VALID_GATES.has(gate)) {
    throw new Error(`Unknown gate ${JSON.stringify(gate)} — must be draft_gate or pre_approval_gate`);
  }
  if (typeof headSha !== "string" || !FULL_HEAD_SHA_RE.test(headSha.toLowerCase())) {
    throw new Error(`headSha must be the FULL 40- or 64-char hex head SHA, got ${JSON.stringify(headSha)}`);
  }
  // Normalize for artifact filename matches: names embed the lowercase
  // rev-parse output, so uppercase input must not silently retire nothing.
  headSha = headSha.trim().toLowerCase();
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new Error("reason must be a non-empty string — retirement is explicit and audited");
  }
  // The live plan (or its sidecar) under tmpRoot wins over every retained copy: the round this command was built for is the one the plan records now.
  if (roundId !== null) {
    if (!repo || !pr) throw new Error("roundId requires repo and pr — they key the emit plan that holds the round");
    const recordedId = (await readEmitPlan({ repo, pr, gate, headSha, tmpRoot }))?.roundId;
    if (recordedId !== roundId) throw roundMismatch({ roundId, repo, pr, recordedId: typeof recordedId === "string" ? recordedId : null });
    // A repeat of a finished retirement is a no-op even though its --findings-dir moved with the first run.
    const done = await findRoundRetirement({ tmpRoot, headSha, gate, roundId });
    if (done !== null) return { ok: true, gate, headSha, retired: 0, sentinels: [], dispatchPromptRecords: [], findingsDirRetired: false, retirementDir: done, noop: true };
  }
  const scopePrefix = gateScopePrefix(gate);
  const namePrefix = `${CHECKPOINT_SENTINEL_PREFIX}${scopePrefix}`;
  const dispatchNamePrefix = `checkpoint-dispatch-prompt-${scopePrefix}`;
  const suffix = `-${headSha}.json`;
  const scopeNames = scopes === null ? null : new Set(scopes.flatMap((scope) => [`${CHECKPOINT_SENTINEL_PREFIX}${scope}${suffix}`, `checkpoint-dispatch-prompt-${scope}${suffix}`]));
  const inScope = (name) => scopeNames === null || scopeNames.has(name);
  let entries = [];
  try {
    entries = await readdir(tmpRoot, { withFileTypes: true });
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    // A missing tmp root means the caller pointed retirement at the wrong
    // place: nothing sentinel-shaped could ever live there, so "retired: 0"
    // would be the vacuous success the full-SHA guard exists to prevent.
    throw new Error(`tmp root ${JSON.stringify(tmpRoot)} is not an existing directory — refusing a retirement that would vacuously succeed`);
  }
  const sentinels = entries
    .filter((e) => e.isFile() && e.name.startsWith(namePrefix) && e.name.endsWith(suffix) && inScope(e.name))
    .map((e) => e.name)
    .sort();
  // Dispatch-only records must retire even when no sentinel survives. Match
  // names independently; malformed JSON is still evidence to preserve unchanged.
  const dispatchPromptRecords = entries
    .filter((e) => e.isFile() && e.name.startsWith(dispatchNamePrefix) && e.name.endsWith(suffix) && inScope(e.name))
    .map((e) => e.name)
    .sort();

  let findingsDirPresent = false;
  if (findingsDir !== null) {
    let stats = null;
    try {
      stats = await lstat(findingsDir);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    // Fail closed on a typo: an explicitly named findings dir that does not
    // exist as a directory would otherwise read as "nothing to retire" while
    // the real artifacts stay live and mix into the next round's fan-in.
    // lstat, not stat: a symlink must not smuggle an unrelated directory
    // through the guard (rename would move the link target's namespace entry,
    // not what the link points at — the guard and the move must agree).
    if (stats === null || !stats.isDirectory()) {
      throw new Error(`--findings-dir ${JSON.stringify(findingsDir)} is not an existing directory (symlinks are rejected) — refusing a retirement that would silently leave the round's artifacts live`);
    }
    // The findings dir must be THIS round's: sanctioned round-artifact
    // directories are keyed by the full head SHA in their basename. Without
    // this, any existing directory could be silently relocated under an
    // ok:true report.
    if (!path.basename(findingsDir).includes(headSha)) {
      throw new Error(`--findings-dir ${JSON.stringify(findingsDir)} does not name head ${headSha} in its basename — refusing to retire a directory that is not this round's artifacts`);
    }
    findingsDirPresent = true;
  }

  // #1626: when no --findings-dir is named and the caller did not opt out
  // with --no-findings-artifacts, refuse if the canonical per-angle findings
  // directory for this gate+head exists — its artifacts would stay LIVE at
  // this head and pass the consolidate-fanin --head-sha stamp guard into the
  // next round's fan-in. The canonical path is the one write-gate-context.mjs
  // / consolidate-fanin.mjs use (buildGateReviewsDir), so producer and
  // consumer agree. Placed before the no-op return so orphaned artifacts (a
  // dir with no surviving sentinels) are still caught.
  if (!findingsDirPresent && !noFindingsArtifacts) {
    if (!repo || !pr) {
      throw new Error(
        `retiring ${gate} at head ${headSha} without --findings-dir requires --repo and --pr to check the canonical artifacts directory, or --no-findings-artifacts to explicitly opt out (a stale artifact would pass the head-stamp guard into the next round's fan-in)`,
      );
    }
    const canonicalDir = buildGateReviewsDir({ repo, pr, gate, headSha, tmpRoot });
    let canonStats = null;
    try {
      canonStats = await lstat(canonicalDir);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    if (canonStats !== null && canonStats.isDirectory()) {
      throw new Error(
        `canonical findings-artifacts directory ${JSON.stringify(canonicalDir)} exists for ${gate} at head ${headSha} — pass --findings-dir ${JSON.stringify(canonicalDir)} to retire it, or --no-findings-artifacts to explicitly leave it live`,
      );
    }
  }

  if (sentinels.length === 0 && dispatchPromptRecords.length === 0 && !findingsDirPresent && findingsFiles.length === 0) {
    return { ok: true, gate, headSha, retired: 0, sentinels: [], dispatchPromptRecords: [], findingsDirRetired: false, retirementDir: null, noop: true };
  }

  // One retirement directory per invocation. The sequence number is MAX-based
  // (never count-based: a deleted round must not make the next retirement
  // reuse its number) and the mkdir is EXCLUSIVE with a bump-and-retry, so a
  // concurrent invocation can never clobber another retirement's audit record.
  const retiredRoot = path.join(tmpRoot, "retired-gate-rounds", headSha);
  await mkdir(retiredRoot, { recursive: true });
  const existing = await readdir(retiredRoot);
  const numbers = existing.map((name) => /^round-(\d+)$/.exec(name)).filter(Boolean).map((m) => Number(m[1]));
  let seq = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1;
  let retirementDir;
  for (;;) {
    retirementDir = path.join(retiredRoot, `round-${seq}`);
    try {
      await mkdir(retirementDir);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      seq += 1;
    }
  }

  const moved = [];
  const movedDispatchPromptRecords = [];
  const movedFindingsFiles = [];
  let findingsDirRetired = false;
  // `partial` is an explicit flag, never derived from counts alone: a failed
  // findings-dir move after every record moved is still a PARTIAL retirement
  // and must be recorded as one.
  const writeRecord = async (partial) => {
    const record = {
      gate,
      headSha,
      reason,
      retiredAt: new Date().toISOString(),
      sentinels: moved,
      dispatchPromptRecords: movedDispatchPromptRecords,
      findingsDir: findingsDirPresent ? findingsDir : null,
      findingsDirRetired,
      ...(roundId === null ? {} : { roundId }),
      ...(scopes === null ? {} : { scopes }),
      ...(findingsFiles.length > 0 ? { findingsFiles: movedFindingsFiles } : {}),
      partial,
    };
    await writeFile(path.join(retirementDir, "retirement.json"), JSON.stringify(record, null, 2) + "\n", "utf8");
  };
  try {
    // Findings files move first: a failure then leaves a sentinel without its
    // artifact, which the body-only in-flight check refuses.
    if (findingsFiles.length > 0) {
      const movedFilesDir = path.join(retirementDir, "findings-artifacts");
      await mkdir(movedFilesDir, { recursive: true });
      for (const file of findingsFiles) {
        await rename(file, path.join(movedFilesDir, path.basename(file)));
        movedFindingsFiles.push(file);
      }
    }
    for (const name of sentinels) {
      await rename(path.join(tmpRoot, name), path.join(retirementDir, name));
      moved.push(name);
    }
    for (const name of dispatchPromptRecords) {
      await rename(path.join(tmpRoot, name), path.join(retirementDir, name));
      movedDispatchPromptRecords.push(name);
    }
    if (findingsDirPresent) {
      await rename(findingsDir, path.join(retirementDir, "findings-artifacts"));
      findingsDirRetired = true;
    }
    await writeRecord(false);
    return { ok: true, gate, headSha, retired: moved.length, sentinels: moved, dispatchPromptRecords: movedDispatchPromptRecords, findingsDirRetired, retirementDir, noop: false };
  } catch (err) {
    // Partial retirement: report what already moved and where it lives, and
    // still write the audit record with the partial state — an unaudited
    // half-retired round would be worse than the failure itself.
    await writeRecord(true).catch(() => {});
    const error = new Error(`${err instanceof Error ? err.message : String(err)} — partial retirement: ${moved.length}/${sentinels.length} sentinel(s) and ${movedDispatchPromptRecords.length}/${dispatchPromptRecords.length} dispatch-prompt record(s) and ${movedFindingsFiles.length}/${findingsFiles.length} findings file(s) already moved to ${retirementDir}`);
    error.partiallyRetired = moved;
    error.partiallyRetiredDispatchPromptRecords = movedDispatchPromptRecords;
    error.retirementDir = retirementDir;
    throw error;
  }
}

async function main() {
  let options;
  try {
    options = parseRetireGateRoundArgs(process.argv.slice(2));
  } catch (error) {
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
  } catch (error) {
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
