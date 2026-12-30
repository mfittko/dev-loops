#!/usr/bin/env node
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { buildParseError, isDirectCliRun, formatCliError } from "../_core-helpers.mts";
import { parseCliTokens } from "../_cli-primitives.mts";
import { gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mts";
import { canonicalizeScope } from "./_gate-names.mts";
import { shellQuote } from "../lib/checkout-delegation-refusal.mts";
import { renderRequiredReadLine } from "./_gate-context-reader.mts";
const USAGE = `Usage: verify-fresh-review-context.mjs [--help] [--scope <name>] [--context-path <path>]
       [--prefix-hash <sha256>|--prefix-file <path>] [--same-head-retry]
Verify that the current scoped-reviewer session has fresh context.

"Fresh" means the reviewer's context is the neutral gate-context builder
artifact (the build-once diff + adjacent-code bundle) plus its single review
angle, and explicitly NOT the main (orchestrating) agent's conversation/state
or a prior reviewer session's state. The injected neutral bundle is the
INTENDED seed and is NOT contamination; this guard detects main-agent /
cross-session state bleed by way of a per-(cwd, scope, round) sentinel: a first
run in a fresh session creates the sentinel and passes, a re-entry that finds an
existing sentinel for the same round fails closed. Seeding a reviewer with the
neutral bundle (a path/prompt, not a sentinel) never creates a sentinel, so it
never false-positives as contaminated.

Sentinels are per review ROUND, keyed by the current head SHA (\`git rev-parse
HEAD\`). A retry at a new head naturally gets a fresh sentinel (no manual clear
step), while a same-scope + same-head re-entry still fails closed. When git is
unavailable the sentinel is keyed by scope only (legacy behavior).

REQUIRED on every invocation (GATE-EXEC-BRIEFING-PREFIX, #1618): exactly one of
--prefix-hash or --prefix-file. The invariant-briefing prefix hash is recorded
on the reviewer's sentinel so verify-briefing-prefixes.mjs (now called at
fan-in by consolidate-fanin.mjs) can fail closed when reviewers of the same
round were seeded with different invariant blocks. A sentinel created without a
recorded hash is a hashless sentinel, which the fan-in never grandfathered in.
Options:
  --scope <name>  Unique reviewer scope (e.g. "draft-gate-coverage").
                  Must be non-empty, containing only alphanumeric
                  characters and hyphens. When provided, the sentinel
                  is scoped so parallel reviewers in the same working
                  directory do not trigger false contamination.
  --context-path <path>  Path to the seeded gate-context artifact this
                  reviewer must be reading from (the build-once bundle
                  written by write-gate-context.mjs, e.g.
                  tmp/gate-context/<repo-slug>/pr-<N>/<gate>-<headSha>.json).
                  Must resolve to a path within the reviewer's working
                  directory; a path that resolves OUTSIDE cwd (an absolute
                  or ..-escaping path pointing at another worktree's bundle,
                  which would defeat the worktree-locality guard) fails
                  closed (exit 1).
                  When provided, also fails closed (exit 1) if the artifact
                  is missing (ENOENT) from the reviewer's cwd. Per-angle
                  gate reviewers must run in the PR's actual worktree/head
                  (never an isolated worktree) so this gitignored,
                  worktree-local artifact is present; a missing artifact
                  means either a stale/isolated checkout or a skipped
                  preamble, and the reviewer must refuse to proceed
                  rather than silently reviewing without seeded context.
  --prefix-hash <sha256>  A 64-character hex SHA-256 digest (case-insensitive,
                  normalized to lowercase) of the
                  invariant briefing block this reviewer was seeded with
                  (GATE-EXEC-BRIEFING-PREFIX in
                  skills/docs/gate-review-sub-loop-contract.md). Recorded on the
                  reviewer's sentinel so \`verify-briefing-prefixes.mjs\` can
                  fail closed when reviewers of the same gate pass were
                  seeded with different invariant blocks. Mutually exclusive
                  with --prefix-file.
  --prefix-file <path>  Path to the invariant briefing block text; the tool
                  hashes its raw bytes (sha256) and records the digest same
                  as --prefix-hash. Fails closed (exit 1) if the file is
                  missing. Mutually exclusive with --prefix-hash.
  --same-head-retry  Sanctioned same-head retry that re-runs a reviewer for the
                  SAME scope+head without a rebuilt briefing, only for a
                  reviewer interrupted or killed after sentinel creation but
                  before writing its findings artifact, or a harness crash.
                  The retry replays the build-time evidence file and
                  known-findings snapshot, so it never sees a thread posted after the
                  build. A PR-body-only edit needs neither the retry nor
                  retirement (GATE-EXEC-BODY-ONLY-RERUN); a retry that must see
                  newly posted threads uses GATE-EXEC-ROUND-RETIREMENT
                  (retire, then rebuild) instead.
                  Requires --prefix-hash/--prefix-file.
                  Also requires --context-path: the flag is refused (exit 1,
                  with a recovery that joins the existing unit) unless the
                  scope's unit in the sibling <gate>-<headSha>.emit-plan.json
                  was emitted as a retry (work-order template key
                  same-head-retry, set by emit-fanout-dispatch.mjs --pending
                  --retry-crashed/--retry-pending). A missing --context-path or
                  an unreadable emit plan also refuses; its recovery names that
                  re-run, or a --pending [--retry-crashed <unit>] emission.
                  When a sentinel already exists for this exact scope+round
                  (the normal contamination trip), this flag permits
                  overwriting it ONLY when the given prefix hash matches the
                  existing sentinel's recorded prefix hash exactly — proof
                  the seeded briefing bytes (GATE-EXEC-BRIEFING-PREFIX) were
                  NOT rebuilt, so the round's byte-identity invariant is
                  fully preserved and other clean angles' sentinels from the
                  same round stay valid (no full re-fan required). The reason
                  for the retry never matters; the retry needs both the retry
                  marker in the emit plan and the equal prefix hash. A hash MISMATCH (the context-builder WAS
                  re-run) or an existing sentinel with no recorded prefix hash
                  still fails closed — never a general bypass of the
                  contamination guard. The mismatch refusal is not a dead end:
                  retire the round explicitly (retire-gate-round.mjs,
                  GATE-EXEC-ROUND-RETIREMENT) and re-fan fresh at the same
                  head. See "Sentinel lifecycle" in
                  skills/docs/gate-review-sub-loop-contract.md.
Output (stdout, JSON):
  { "ok": true, "fresh": true, "sentinelCreated": true, "round": "<headSha|null>", "repoRoot": "<abs invocation cwd>" }
  { "ok": true, "fresh": true, "sentinelCreated": true, "round": "...", "repoRoot": "...", "gateContextPath": "...", "gateContextPresent": true }
  { "ok": true, "fresh": true, "sentinelCreated": true, "round": "...", "repoRoot": "...", "sameHeadRetry": true, "prefixHash": "..." }
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "reason": "..." }
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "reason": "...", "recovery": "..." }  (sentinel already exists)
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "gateContextPath": "...", "gateContextPresent": false, "reason": "..." }
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "gateContextPath": "...", "gateContextPresent": true, "reason": "required read <kind> ..." }
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "gateContextPath": "...", "gateContextPresent": true, "reason": "gate-context artifact is unreadable ..." }
  { "ok": true, "fresh": false, "sentinelCreated": false, "round": "...", "reason": "--same-head-retry ...", "recovery": "..." }  (retry not emitted, or no context path / emit plan)
  repoRoot (fresh runs only) is the directory the sentinel ran in. With
  --context-path it is worktree-local (the locality guard proved it); without
  that flag it is simply the invocation cwd, unvalidated. Reviewer shells
  reset cwd between commands, so run every git command as
  \`git -C <repoRoot>\` and read files via absolute paths under it.
  On error (stderr, JSON):
  { "ok": false, "error": "...", "usage": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Clean (first run), OR a sanctioned --same-head-retry whose prefix hash
     matches the existing sentinel's recorded hash
  1  Refuse to review: contaminated (prior session detected), OR (with
     --context-path) the seeded gate-context artifact is missing or resolves
     outside the reviewer's working directory, OR (with --context-path) a
     requiredReads entry of that artifact is missing or unreadable, or a
     hashed one no longer matches its recorded sha256 or byte count, OR (with
     --context-path) the artifact itself is not parseable JSON, OR (with --prefix-file) the
     prefix file is missing, or a hashed line of its "## Required reads"
     section no longer matches the file on disk, OR (with --same-head-retry) the existing
     sentinel's recorded prefix hash does not match the given one (or records
     none at all), OR (with --same-head-retry) no --context-path, no readable
     emit plan, or a unit that was not emitted as a retry
  2  Usage or internal error, invalid --jq filter, invalid/conflicting
     --prefix-hash/--prefix-file, or --prefix-hash/--prefix-file omitted
     entirely (required on every invocation, #1618), or --same-head-retry
     given without --prefix-hash/--prefix-file`.trim();
const VALID_SCOPE_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const parseError = buildParseError(USAGE);
const SENTINEL_EXISTS_RECOVERY = "The reviewer stops and hands back. The coordinator re-emits each unit whose agent ended without a findings artifact with `dev-loops-run scripts/github/emit-fanout-dispatch.mjs --repo <owner/name> --pr <n> --gate <gate> --head-sha <sha> --pending --retry-crashed <unit>`, where <unit> is the emitted unit name (for example `group:holistic+...`), not the scope slug. After a context rebuild (changed prefix hash) it first runs `retire-gate-round.mjs` (GATE-EXEC-ROUND-RETIREMENT).";
const FLAG_OPTIONS = {
  help: { type: "boolean", short: "h", inline: "refuse" },
  scope: { type: "string" },
  "context-path": { type: "string" },
  "prefix-hash": { type: "string" },
  "prefix-file": { type: "string" },
  "same-head-retry": { type: "boolean" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
};
function resolveValidatedScope(values) {
  const rawInput = values.get("scope") ?? null;
  if (rawInput === null) return null;
  // Canonicalize a gate-id-derived scope (underscore) to the hyphen-only
  // convention BEFORE validating and keying the sentinel, so an underscore
  // form validates on the first attempt and shares one sentinel with its
  // hyphenated twin (#1957). "" stays "" (canonicalize is a no-op on it) and
  // still fails closed below.
  const raw = rawInput === "" ? rawInput : canonicalizeScope(rawInput);
  if (raw === "" || !VALID_SCOPE_RE.test(raw)) {
    process.stderr.write(`${formatCliError(
      parseError(`Invalid --scope value "${rawInput}": must be non-empty and contain only alphanumeric characters and hyphens.`)
    )}\n`);
    return undefined; // signals invalid
  }
  return raw;
}
// Round = the current head SHA, so a retry on a new head gets a fresh key while
// a same-head re-entry collides and fails closed. `git rev-parse HEAD` yields the
// same full SHA on every invocation for a given head, so the key is deterministic
// with no user input to spell it inconsistently. Returns null when git is
// unavailable (falls back to the legacy scope-only key).
function resolveHeadRound(cwd = process.cwd()) {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      env: gitEnvNoDirOverrides(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return VALID_SCOPE_RE.test(sha) ? sha : null;
  } catch {
    return null; // not a git repo / git unavailable
  }
}
/** True when the resolved path is the directory or inside it (the reviewer locality guard). */
export const isWithinDirectory = (resolved, dir) => resolved === dir || resolved.startsWith(dir + path.sep);

// The live-sentinel filename prefix, owned here by the sentinel producer and
// imported by every consumer that globs sentinels (verify-briefing-prefixes,
// _stale-round-retirement, write-gate-context's rebuild warning) so the vocabulary
// cannot drift.
export const CHECKPOINT_SENTINEL_PREFIX = "checkpoint-context-sentinel-";

function sentinelRelative(scope, round) {
  const scopeSuffix = scope ? `-${scope}` : "";
  const roundSuffix = round ? `-${round}` : "";
  return path.join("tmp", `${CHECKPOINT_SENTINEL_PREFIX.slice(0, -1)}${scopeSuffix}${roundSuffix}.json`);
}
async function checkSentinelExists(scope, round, cwd = process.cwd()) {
  const sentinelPath = path.resolve(cwd, sentinelRelative(scope, round));
  try { await stat(sentinelPath); return { exists: true, path: sentinelPath }; } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return { exists: false, path: sentinelPath };
}
// Read the recorded `prefixHash` off an existing sentinel file, for the
// --same-head-retry comparison. Returns null on any read/parse failure or
// when the sentinel recorded no (or a malformed) hash — the caller treats
// null as "never grandfathered in", same posture as verify-briefing-prefixes.mjs.
async function readSentinelPrefixHash(sentinelPath) {
  try {
    const raw = await readFile(sentinelPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.prefixHash === "string" && SHA256_HEX_RE.test(parsed.prefixHash.toLowerCase().trim())) {
      return parsed.prefixHash.toLowerCase().trim();
    }
    return null;
  } catch {
    return null;
  }
}
// Returns null when every `requiredReads` entry carrying a sha256 reads back
// with that hash and byte count, and every other `required: true` entry is
// readable, else a reason naming the failing read. An unparseable artifact is
// a failure: its required reads cannot be proven.
async function verifyRequiredReads(contextPath, cwd) {
  let artifact;
  try {
    artifact = JSON.parse(await readFile(contextPath, "utf8"));
  } catch (err) {
    return `gate-context artifact is unreadable (${err.code ?? err.message}), so its required reads cannot be verified`;
  }
  const reads = Array.isArray(artifact?.requiredReads) ? artifact.requiredReads : [];
  for (const read of reads) {
    const hashed = typeof read?.sha256 === "string";
    if (!hashed && read?.required !== true) continue;
    const label = `required read ${read.kind} "${read.path}"`;
    let bytes;
    try {
      bytes = await readFile(path.resolve(cwd, String(read.path)));
    } catch (err) {
      return `${label} is unreadable (${err.code ?? "error"})`;
    }
    if (!hashed) continue;
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== read.sha256 || (typeof read.bytes === "number" && bytes.length !== read.bytes)) {
      return `${label} does not match its recorded sha256 ${read.sha256} (found ${actual}, ${bytes.length} bytes)`;
    }
  }
  return null;
}
// The prefix is the hash-bound copy of the manifest the reviewer reads from;
// the context JSON is mutable. Verify every hashed read line of the prefix's
// `## Required reads` section against disk directly, so replacing a manifest
// entry and its file together cannot pass. Returns null or a reason.
// Every manifest line must match a shape the writer's own
// renderRequiredReadLine emits: a hashed entry, the hashless `context` entry,
// or the no-reads marker. Any other `- ` or `required`/`optional` line is
// refused, so a bound line cannot be swapped for a hashless or malformed one.
// The patterns are rendered from placeholders so writer and verifier cannot drift.
const NO_REQUIRED_READS_LINE = "- (no required reads recorded)";
function readLinePattern(read, captures) {
  let source = renderRequiredReadLine({ ...read, path: "/\u0000P" }, "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const [token, capture] of captures) source = source.replace(token, capture);
  return new RegExp(`^${source}$`);
}
const HASHED_READ_LINE_RES = [true, false].map((required) => readLinePattern(
  { kind: "\u0000K", sha256: "\u0000H", bytes: "\u0000B", required },
  [["\u0000K", "(\\S+)"], ["/\u0000P", "([^`]+)"], ["\u0000H", "([0-9a-f]{64})"], ["\u0000B", "(\\d+)"]],
));
const CONTEXT_READ_LINE_RE = readLinePattern({ kind: "context", required: false }, [["/\u0000P", "[^`]+"]]);
const MANIFEST_LIKE_LINE_RE = /^\s*(?:-|\*|(?:required|optional)\b)/;
async function verifyPrefixRequiredReads(prefixText) {
  const start = prefixText.indexOf("\n## Required reads\n");
  if (start === -1) return null;
  const sectionLines = prefixText.slice(start + 1).split("\n");
  const end = sectionLines.findIndex((line, index) => index > 0 && line.startsWith("## "));
  for (const line of end === -1 ? sectionLines : sectionLines.slice(0, end)) {
    const match = HASHED_READ_LINE_RES.map((re) => re.exec(line)).find(Boolean);
    if (!match) {
      if (MANIFEST_LIKE_LINE_RE.test(line) && line !== NO_REQUIRED_READS_LINE && !CONTEXT_READ_LINE_RE.test(line)) {
        return `prefix manifest line ${JSON.stringify(line)} does not match the required-read grammar the writer emits`;
      }
      continue;
    }
    const [, kind, readPath, sha256, byteCount] = match;
    const label = `prefix-bound required read ${kind} "${readPath}"`;
    let bytes;
    try {
      bytes = await readFile(readPath);
    } catch (err) {
      return `${label} is unreadable (${err.code ?? "error"})`;
    }
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256 || bytes.length !== Number(byteCount)) {
      return `${label} does not match the sha256 ${sha256} the prefix binds (found ${actual}, ${bytes.length} bytes)`;
    }
  }
  return null;
}
// Returns null when the scope's unit in the round's keyed emit plan (the gate-context sibling) was emitted as a retry
// (its work-order template keys hold `same-head-retry`), else the refusal's reason and recovery. Every unreadable input refuses.
async function verifyRetryEmitted(contextPathArg, scope) {
  const join = (plan) => `Do not re-dispatch: join the existing unit with \`dev-loops-run scripts/loop/wait-for-gate-units.mjs --emit-plan ${shellQuote(path.resolve(plan))}\`. A unit whose agent ended is re-emitted with emit-fanout-dispatch.mjs --pending --retry-crashed <unit>.`;
  // With no readable plan there is no unit to join; a --pending emission needs none.
  const reEmit = "Re-emit the round's pending units with `dev-loops-run scripts/github/emit-fanout-dispatch.mjs --repo <owner/name> --pr <n> --gate <gate> --head-sha <sha> --pending` (add `--retry-crashed <unit>` for a unit whose agent ended without a findings artifact), then dispatch the printed units.";
  if (contextPathArg === null) {
    return { reason: "--same-head-retry requires --context-path, which locates the round's keyed emit plan — refusing.", recovery: "Stop and re-run this check with --context-path <gate-context bundle>, the <gate>-<headSha>.json your work order names." };
  }
  const planPath = contextPathArg.replace(/\.json$/, ".emit-plan.json");
  let units;
  try {
    ({ units } = JSON.parse(await readFile(path.resolve(planPath), "utf8")));
    if (!Array.isArray(units)) throw new Error("no units array");
  } catch (err) {
    return { reason: `--same-head-retry found no readable emit plan at "${planPath}" (${err.code ?? err.message}) — refusing.`, recovery: reEmit };
  }
  const unit = units.find((entry) => typeof entry?.scope === "string" && canonicalizeScope(entry.scope) === scope);
  if (unit?.workOrder?.roleTemplate?.keys?.includes("same-head-retry")) return null;
  return { reason: `--same-head-retry refused: the unit for scope ${JSON.stringify(scope)} in "${planPath}" was not emitted as a retry.`, recovery: join(planPath) };
}
async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let values;
  try {
    ({ values } = parseCliTokens(argv, FLAG_OPTIONS, parseError, { flagPattern: /^-/u }));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  // A grouped -hs ends the parsing too, so no later option was read.
  if (values.get("help") === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const scope = resolveValidatedScope(values);
  if (scope === undefined) return 2;
  const contextPathArg = values.get("context-path") ?? null;
  const prefixHashArg = values.get("prefix-hash") ?? null;
  const prefixFileArg = values.get("prefix-file") ?? null;
  if (prefixHashArg !== null && prefixFileArg !== null) {
    process.stderr.write(`${formatCliError(
      parseError("--prefix-hash and --prefix-file are mutually exclusive — pass at most one.")
    )}\n`);
    return 2;
  }
  if (prefixHashArg !== null && !SHA256_HEX_RE.test(prefixHashArg.trim().toLowerCase())) {
    process.stderr.write(`${formatCliError(
      parseError(`Invalid --prefix-hash value "${prefixHashArg}": must be a 64-character hex SHA-256 digest (case-insensitive).`)
    )}\n`);
    return 2;
  }
  const sameHeadRetry = values.get("same-head-retry") === true;
  // GATE-EXEC-BRIEFING-PREFIX (#1618): a prefix hash is mandatory on EVERY
  // path, not only --same-head-retry. Before this, a first-run sentinel could
  // be created with NO recorded prefix hash — a hashless sentinel that
  // verify-briefing-prefixes.mjs then fails closed on at fan-in, but only if the
  // fan-in actually called it (it did not, #1618). Requiring the hash here at
  // the producer means a sentinel can never be created without the
  // invariant-briefing proof, so the fan-in's count/hash checks have a
  // well-formed population to verify. A hashless sentinel is never grandfathered.
  if (prefixHashArg === null && prefixFileArg === null) {
    const why = sameHeadRetry
      ? "--same-head-retry requires --prefix-hash or --prefix-file (the sanctioned retry proves byte-identity by comparing prefix hashes, so a hash to compare is mandatory)."
      : "--prefix-hash or --prefix-file is required on every fresh-context reviewer run (GATE-EXEC-BRIEFING-PREFIX): the invariant-briefing prefix hash is recorded on the reviewer's sentinel so verify-briefing-prefixes.mjs can fail closed at fan-in when reviewers of the same round were seeded with different invariant blocks. A sentinel created without a recorded hash is a hashless sentinel, which the fan-in never grandfathered in.";
    process.stderr.write(`${formatCliError(parseError(why))}\n`);
    return 2;
  }
  const jq = values.get("jq");
  const silent = values.get("silent") === true;
  const fields = values.get("fields");
  // Every branch below reports ok:true (the tool ran successfully); the
  // fresh/contaminated verdict maps to the exit code via `ok` here so the
  // shared --jq/--silent contract composes with the existing 0=fresh/1=refuse
  // signal instead of always reading ok:true as success.
  const finish = (payload, freshLike) => emitResult(payload, { jq, silent, fields, ok: freshLike });
  const round = resolveHeadRound();
  // Before any sentinel write: the flag counts only for a unit the emitter marked as a retry.
  const retryRefusal = async () => {
    const failure = await verifyRetryEmitted(contextPathArg, scope);
    return failure === null ? null : finish({ ok: true, fresh: false, sentinelCreated: false, round: round ?? null, ...failure }, false);
  };
  if (sameHeadRetry && contextPathArg === null) return retryRefusal();
  if (contextPathArg !== null) {
    const cwd = process.cwd();
    const resolvedContextPath = path.resolve(cwd, contextPathArg);
    // The guard proves the reviewer is in the working tree where the gitignored
    // tmp/gate-context bundle was written. An absolute or ..-escaping path could
    // stat the real bundle in ANOTHER (stale/isolated) worktree and pass — so a
    // path resolving outside cwd fails closed, defeating that bypass.
    if (!isWithinDirectory(resolvedContextPath, cwd)) {
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        gateContextPath: contextPathArg,
        gateContextPresent: false,
        reason: `Seeded gate-context artifact path "${contextPathArg}" resolves outside the reviewer's working directory — refusing. --context-path must be a cwd-relative path to the worktree-local bundle; an absolute or ..-escaping path could point at another (stale/isolated) worktree's bundle and defeat the worktree-locality guard.`,
      }, false);
    }
    try {
      await stat(resolvedContextPath);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        gateContextPath: contextPathArg,
        gateContextPresent: false,
        reason: `Seeded gate-context artifact missing at "${contextPathArg}" — refusing to review without the build-once neutral context bundle. Per-angle gate reviewers must run in the PR's actual worktree/head (never an isolated worktree checked out from stale main), which is where the context-builder preamble wrote this gitignored artifact.`,
      }, false);
    }
    // Reference seeding: every hashed required read the builder bound into the
    // prefix must still match, before the sentinel exists. An artifact without
    // requiredReads (legacy or --prefix-file) has nothing to check.
    const readFailure = await verifyRequiredReads(resolvedContextPath, cwd);
    if (readFailure !== null) {
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        gateContextPath: contextPathArg,
        gateContextPresent: true,
        reason: `${readFailure} — refusing to review from missing or stale evidence. Emit a blocked result via emit-reviewer-blocked.mjs (omit --completed-angles); never judge from a summary or partial read.`,
      }, false);
    }
  }
  if (sameHeadRetry) {
    const refused = await retryRefusal();
    if (refused !== null) return refused;
  }
  // Resolve the invariant-briefing prefix hash (GATE-EXEC-BRIEFING-PREFIX) before
  // sentinel creation, same ordering rationale as --context-path above: a failure
  // here must not burn the scope sentinel.
  let prefixHash = prefixHashArg !== null ? prefixHashArg.trim().toLowerCase() : null;
  if (prefixHash === null && prefixFileArg !== null) {
    let prefixFileBytes;
    try {
      prefixFileBytes = await readFile(path.resolve(process.cwd(), prefixFileArg));
    } catch (err) {
      // ANY read failure (ENOENT, EACCES, EPERM, ...) refuses the review in the
      // normal fail-closed shape — an unreadable prefix file means the
      // invariant-briefing proof cannot be established, which is an enforcement
      // refusal, not a tool crash.
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        reason: `--prefix-file "${prefixFileArg}" unreadable (${err.code ?? "error"}) — cannot compute the invariant-briefing prefix hash (GATE-EXEC-BRIEFING-PREFIX).`,
      }, false);
    }
    prefixHash = createHash("sha256").update(prefixFileBytes).digest("hex");
    const prefixReadFailure = await verifyPrefixRequiredReads(prefixFileBytes.toString("utf8"));
    if (prefixReadFailure !== null) {
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        ...(contextPathArg !== null ? { gateContextPath: contextPathArg, gateContextPresent: true } : {}),
        reason: `${prefixReadFailure} — refusing to review from evidence the prefix does not bind. Emit a blocked result via emit-reviewer-blocked.mjs (omit --completed-angles); never judge from a summary or partial read.`,
      }, false);
    }
  }
  const sentinelPath = path.resolve(process.cwd(), sentinelRelative(scope, round));
  try {
    await mkdir(path.dirname(sentinelPath), { recursive: true });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  const existing = await checkSentinelExists(scope, round);
  if (existing.exists) {
    // Sanctioned same-head retry (skills/docs/gate-review-sub-loop-contract.md,
    // "Sentinel lifecycle"): a reviewer interrupted after sentinel creation but
    // before writing its findings artifact, or a harness crash, re-runs on the
    // same round key, so a same-scope + same-head re-entry would otherwise trip
    // the contamination guard. The retry replays the build-time evidence and
    // known-findings snapshot; a PR-body-only edit needs neither the retry nor
    // retirement (GATE-EXEC-BODY-ONLY-RERUN), and a retry that must see newly
    // posted threads goes through GATE-EXEC-ROUND-RETIREMENT (retire, then
    // rebuild) instead. Permit ONE narrow exception: overwrite the existing
    // sentinel ONLY when the given prefix hash matches its recorded one exactly —
    // proof the seeded briefing (GATE-EXEC-BRIEFING-PREFIX) was NOT rebuilt, so
    // the round's byte-identity invariant stays fully intact for every other
    // sentinel of this round (no full re-fan needed). The retry's REASON never
    // enters the decision; the retry needs both the retry marker in the emit plan
    // (verifyRetryEmitted) and the equal prefix hash. A
    // mismatch (or an existing sentinel recording no prefix hash) still fails
    // closed — never grandfathered.
    if (sameHeadRetry) {
      const existingPrefixHash = await readSentinelPrefixHash(existing.path);
      if (existingPrefixHash !== null && existingPrefixHash === prefixHash) {
        const sentinel = {
          createdAt: new Date().toISOString(),
          pid: process.pid,
          ...(scope ? { scope } : {}),
          ...(round ? { round } : {}),
          prefixHash,
          sameHeadRetry: true,
        };
        try {
          await writeFile(existing.path, JSON.stringify(sentinel, null, 2) + "\n", "utf8");
        } catch (err) {
          process.stderr.write(`${formatCliError(err)}\n`);
          return 2;
        }
        return finish({
          ok: true,
          fresh: true,
          sentinelCreated: true,
          sameHeadRetry: true,
          round: round ?? null,
          // See the repoRoot note on the first-run payload below.
          repoRoot: process.cwd(),
          ...(contextPathArg !== null ? { gateContextPath: contextPathArg, gateContextPresent: true } : {}),
          prefixHash,
        }, true);
      }
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        reason: `--same-head-retry refused: the existing sentinel${existingPrefixHash === null ? " recorded no prefix hash" : " recorded a DIFFERENT prefix hash"} — this sanctioned path only covers a same-head retry where the seeded briefing bytes are UNCHANGED (proven by an identical prefix hash). ${existingPrefixHash === null ? "A hashless sentinel is never grandfathered in." : "A changed hash means the context-builder WAS re-run; retire the round explicitly (retire-gate-round.mjs) before re-fanning at this head."}`,
      }, false);
    }
    return finish({
      ok: true,
      fresh: false,
      sentinelCreated: false,
      round: round ?? null,
      reason: `Checkpoint context sentinel already exists — inherited session context detected. The reviewer stops and hands back; the coordinator re-emits the unit (see recovery).`,
      recovery: SENTINEL_EXISTS_RECOVERY,
    }, false);
  }
  const sentinel = {
    createdAt: new Date().toISOString(),
    pid: process.pid,
    ...(scope ? { scope } : {}),
    ...(round ? { round } : {}),
    ...(prefixHash ? { prefixHash } : {}),
  };
  try {
    await writeFile(sentinelPath, JSON.stringify(sentinel, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (err) {
    if (err.code === "EEXIST") {
      return finish({
        ok: true,
        fresh: false,
        sentinelCreated: false,
        round: round ?? null,
        reason: "Checkpoint context sentinel already exists (detected on atomic create) — inherited session context detected. The reviewer stops and hands back; the coordinator re-emits the unit (see recovery).",
        recovery: SENTINEL_EXISTS_RECOVERY,
      }, false);
    }
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  return finish({
    ok: true,
    fresh: true,
    sentinelCreated: true,
    round: round ?? null,
    // The directory this sentinel ran in (worktree-local when the
    // --context-path locality guard passed): reviewer shells reset cwd
    // between commands, so every git command must be `git -C <repoRoot>` and
    // every read an absolute path under it.
    repoRoot: process.cwd(),
    ...(contextPathArg !== null ? { gateContextPath: contextPathArg, gateContextPresent: true } : {}),
    ...(prefixHash ? { prefixHash } : {}),
  }, true);
}
if (isDirectCliRun(import.meta.url)) {
  try {
    const exitCode = await main();
    process.exitCode = exitCode;
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
