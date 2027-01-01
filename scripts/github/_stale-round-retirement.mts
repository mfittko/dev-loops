import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { baseAngleName, listOpenActItems, normalizeSeverity, validateAngleResult } from "@dev-loops/core/loop/gate-fanin";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { isDeltaBodyItem } from "@dev-loops/core/loop/fixer-disposition";
import { claimRetainedRound, nextRetainedPath, readSealed } from "./_gate-artifact-seal.mts";
import { CHECKPOINT_SENTINEL_PREFIX } from "../lib/checkpoint-sentinel.mts";
import { GATE_NAMES, gateScopePrefix } from "./_gate-names.mts";
import { dispatchUnitScope, expandDispatchUnits, sanitizeScopeSegment } from "./_dispatch-units.mts";
import { HUMAN_SPEC_DECISION_OUTCOME } from "@dev-loops/core/loop/spec-authority";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";
import { buildGateArtifactPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, buildLogPath } from "./_gate-artifact-paths.mts";

/** One emitted reviewer unit of a round. */
interface RoundUnit { scope: string; angles: string[] }
interface RoundKey { repo: string; pr: number | string; gate: string; headSha: unknown; tmpRoot: string }
/** The fields of a retirement result that the automatic retirement reads; a skipped retirement is `{ noop: true }`. */
type RetireOutcome = Partial<Awaited<ReturnType<typeof retireGateRound>>>;
interface RetireGateRoundArgs {
  gate: string;
  headSha: string;
  reason: string;
  findingsDir?: string | null;
  repo?: string | null;
  pr?: number | string | null;
  noFindingsArtifacts?: boolean;
  tmpRoot?: string;
  scopes?: string[] | null;
  findingsFiles?: string[];
  roundId?: string | null;
}

const VALID_GATES = new Set(GATE_NAMES);

/** The persisted emit plan, or the sidecar that survives its removal at the start of an emission; null when neither parses. The live plan wins over the sidecar. */
export async function readEmitPlan(key: Parameters<typeof buildGateEmitPlanPath>[0]): Promise<any> {
  const planPath = buildGateEmitPlanPath(key);
  for (const file of [planPath, `${planPath}.prior`]) {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch { /* try the sidecar, then treat the unit as live */ }
  }
  return null;
}

/** A refusal that the CLI prints as { ok: false, refusal, error, recovery }. */
function roundMismatch({ roundId, repo, pr, recordedId }: { roundId: string; repo: string; pr: number | string; recordedId: string | null }) {
  // cast: the two refusal fields are set on the next lines.
  const error = new Error(`round_mismatch: --round-id ${JSON.stringify(roundId)} is not the emitted round of this gate and head (${recordedId === null ? "no readable keyed emit plan" : `the keyed emit plan records ${JSON.stringify(recordedId)}`}) — refusing a retirement of a round this command was not built for`) as Error & { refusal?: string; recovery?: string };
  error.refusal = "round_mismatch";
  error.recovery = `Run \`loop gate-coordination --repo ${repo} --pr ${pr}\` to re-read the round`;
  return error;
}

/** The retirementDir of the first non-partial record at this head that retired this gate and roundId; null when none. An unreadable record proves nothing. */
async function findRoundRetirement({ tmpRoot, headSha, gate, roundId }: { tmpRoot: string; headSha: string; gate: string; roundId: string }) {
  const retiredRoot = path.join(tmpRoot, "retired-gate-rounds", headSha);
  const names = (await readdir(retiredRoot).catch((err) => {
    if (err.code === "ENOENT") return [];
    throw err;
  })).map((name) => /^round-(\d+)$/.exec(name)).filter(Boolean).sort((a, b) => Number(a![1]) - Number(b![1])); // cast (the two `!` here and `RegExpExecArray[]` below): `filter(Boolean)` dropped the null matches.
  for (const [name] of names as RegExpExecArray[]) {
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
export async function retireGateRound({ gate, headSha, reason, findingsDir = null, repo = null, pr = null, noFindingsArtifacts = false, tmpRoot = "tmp", scopes = null, findingsFiles = [], roundId = null }: RetireGateRoundArgs) {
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
  const inScope = (name: string) => scopeNames === null || scopeNames.has(name);
  let entries: Dirent[] = [];
  try {
    entries = await readdir(tmpRoot, { withFileTypes: true });
  } catch (err: any) {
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
    } catch (err: any) {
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

  // When no --findings-dir is named and the caller did not opt out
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
    } catch (err: any) {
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
  const numbers = existing.map((name) => /^round-(\d+)$/.exec(name)).filter(Boolean).map((m) => Number(m![1])); // cast: `filter(Boolean)` dropped the null matches.
  let seq = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1;
  let retirementDir: string;
  for (;;) {
    retirementDir = path.join(retiredRoot, `round-${seq}`);
    try {
      await mkdir(retirementDir);
      break;
    } catch (err: any) {
      if (err.code !== "EEXIST") throw err;
      seq += 1;
    }
  }

  // Findings files move first: a failure then leaves a sentinel without its
  // artifact, which the body-only in-flight check would refuse if the next call did not complete the move.
  const planned: PlannedMove[] = [];
  const plan = async (kind: PlannedMove["kind"], source: string, into: string) => {
    planned.push({ kind, source, from: path.resolve(source), to: path.resolve(retirementDir, into), mtimeMs: await mtimeOf(source) });
  };
  for (const file of findingsFiles) await plan("findingsFile", file, path.join("findings-artifacts", path.basename(file)));
  for (const name of sentinels) await plan("sentinel", path.join(tmpRoot, name), name);
  for (const name of dispatchPromptRecords) await plan("dispatchRecord", path.join(tmpRoot, name), name);
  // cast: `findingsDirPresent` is true only for a named `findingsDir`.
  if (findingsDirPresent) await plan("findingsDir", findingsDir as string, "findings-artifacts");
  const header: RetirementHeader = {
    gate,
    headSha,
    reason,
    retiredAt: new Date().toISOString(),
    findingsDir: findingsDirPresent ? findingsDir : null,
    ...(roundId === null ? {} : { roundId }),
    ...(scopes === null ? {} : { scopes }),
  };
  const done: PlannedMove[] = [];
  try {
    await moveRetired(retirementDir, header, planned, done);
    const record = retirementRecord(header, planned, done);
    return { ok: true, gate, headSha, retired: record.sentinels.length, sentinels: record.sentinels, dispatchPromptRecords: record.dispatchPromptRecords, findingsDirRetired: record.findingsDirRetired, retirementDir, noop: false };
  } catch (err) {
    // Partial retirement: report what already moved and where it lives. The record on disk holds the
    // plan, so an unaudited half-retired round cannot arise and the next call completes it.
    await writeRecord(retirementDir, { ...retirementRecord(header, planned, done), partial: true, planned }).catch(() => {});
    const record = retirementRecord(header, planned, done);
    // cast: the three partial-state fields are set on the next lines.
    const error = new Error(`${err instanceof Error ? err.message : String(err)} — partial retirement: ${record.sentinels.length}/${sentinels.length} sentinel(s) and ${record.dispatchPromptRecords.length}/${dispatchPromptRecords.length} dispatch-prompt record(s) and ${done.filter((move) => move.kind === "findingsFile").length}/${findingsFiles.length} findings file(s) already moved to ${retirementDir}`) as Error & { partiallyRetired?: string[]; partiallyRetiredDispatchPromptRecords?: string[]; retirementDir?: string };
    error.partiallyRetired = record.sentinels;
    error.partiallyRetiredDispatchPromptRecords = record.dispatchPromptRecords;
    error.retirementDir = retirementDir;
    throw error;
  }
}

/** One planned rename of a retirement. `mtimeMs` binds it to the file that was planned, so a later round's file of the same name never moves. */
interface PlannedMove { kind: "findingsFile" | "sentinel" | "dispatchRecord" | "findingsDir"; source: string; from: string; to: string; mtimeMs: number }
interface RetirementHeader { gate: string; headSha: string; reason: string; retiredAt: string; findingsDir: string | null; roundId?: string; scopes?: string[] }

// -1 for a missing path only; any other error propagates, so an unreadable file never reads as "changed".
export const mtimeOf = (file: string) => lstat(file).then((stats) => stats.mtimeMs, (err) => {
  if (err?.code === "ENOENT") return -1;
  throw err;
});

// `partial` is an explicit flag, never derived from counts alone: a failed
// findings-dir move after every record moved is still a PARTIAL retirement.
function retirementRecord({ gate, headSha, reason, retiredAt, findingsDir, roundId, scopes }: RetirementHeader, planned: PlannedMove[], done: PlannedMove[]) {
  const of = (kind: PlannedMove["kind"]) => done.filter((move) => move.kind === kind);
  return {
    gate,
    headSha,
    reason,
    retiredAt,
    sentinels: of("sentinel").map((move) => path.basename(move.to)),
    dispatchPromptRecords: of("dispatchRecord").map((move) => path.basename(move.to)),
    findingsDir,
    findingsDirRetired: of("findingsDir").length > 0,
    ...(roundId === undefined ? {} : { roundId }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(planned.some((move) => move.kind === "findingsFile") ? { findingsFiles: of("findingsFile").map((move) => move.source) } : {}),
    partial: false,
  };
}

// Atomic: a reader of retired-gate-rounds/ must never parse half a record.
async function writeRecord(retirementDir: string, record: object) {
  const file = path.join(retirementDir, "retirement.json");
  await writeFile(`${file}.tmp`, JSON.stringify(record, null, 2) + "\n", "utf8");
  await rename(`${file}.tmp`, file);
}

// The plan is on disk before the first rename, so a retirement that stops is completed by the next call (resumeStoppedRetirement).
// `done` collects the moves that are at their destination; the return value counts the renames this call made.
// Only a `resume` compares the planned mtime: within the planning call, moving a file changes the mtime of a directory that holds it.
async function moveRetired(retirementDir: string, header: RetirementHeader, planned: PlannedMove[], done: PlannedMove[], resume = false) {
  await writeRecord(retirementDir, { ...retirementRecord(header, planned, done), partial: true, planned });
  if (planned.some((move) => move.kind === "findingsFile")) await mkdir(path.join(retirementDir, "findings-artifacts"), { recursive: true });
  let renamed = 0;
  for (const move of planned) {
    // A changed or missing source: the planned file moved before, or a later round owns the name.
    if (resume && (move.mtimeMs < 0 || await mtimeOf(move.from) !== move.mtimeMs)) {
      if (await exists(move.to)) done.push(move);
      continue;
    }
    try {
      await rename(move.from, move.to);
    } catch (err: any) {
      // On resume a second caller may have moved the file since the mtime check.
      // shortcut: two concurrent resumes can still race on retirement.json.tmp (one throws, a rerun completes); lock the round if that occurs.
      if (!resume || err.code !== "ENOENT" || await exists(move.from)) throw err;
      if (await exists(move.to)) done.push(move);
      continue;
    }
    done.push(move);
    renamed += 1;
  }
  await writeRecord(retirementDir, retirementRecord(header, planned, done));
  return renamed;
}

/**
 * Completes every stopped retirement of this gate at this head (a full SHA or a prefix of it) under `roots`.
 * A record whose round continued (a keyed emit plan newer than its `retiredAt`) or whose planned moves are malformed stays as it is.
 * A caller that removed the keyed plan passes its modification time as `removedPlanMtimeMs`.
 * Returns what the completed retirements hold, or null when no planned file is at its destination. `scopes` is null when any of them was unscoped.
 */
export async function resumeStoppedRetirement({ repo, pr, gate, headSha, roots, removedPlanMtimeMs = -1 }: { repo: string; pr: number | string; gate: string; headSha: string; roots: string[]; removedPlanMtimeMs?: number }) {
  const head = String(headSha).trim().toLowerCase();
  const list = (dir: string) => readdir(dir).catch((err) => {
    if (err?.code === "ENOENT") return [] as string[];
    throw err;
  });
  let resumed = null as { retirementDir: string; retired: number; sentinels: string[]; dispatchPromptRecords: string[]; findingsDirRetired: boolean; findingsFiles: string[]; scopes: string[] | null } | null;
  for (const root of new Set(roots.map((r) => path.resolve(r)))) {
    const retiredRoot = path.join(root, "retired-gate-rounds");
    for (const sha of (await list(retiredRoot)).filter((name) => head !== "" && name.startsWith(head))) {
      for (const round of (await list(path.join(retiredRoot, sha))).sort()) {
        const retirementDir = path.join(retiredRoot, sha, round);
        let stopped: any;
        try {
          stopped = JSON.parse(await readFile(path.join(retirementDir, "retirement.json"), "utf8"));
        } catch { continue; } // a missing or malformed record holds no plan
        if (stopped?.gate !== gate || stopped.partial !== true || !Array.isArray(stopped.planned)) continue;
        // A record is trusted only when every move is complete and lands inside its own retirement directory.
        const inside = path.resolve(retirementDir) + path.sep;
        if (!stopped.planned.every((move: any) => typeof move?.source === "string" && typeof move.from === "string" && typeof move.to === "string" && path.resolve(move.to).startsWith(inside))) continue;
        const planTimes = await Promise.all(roots.map((planRoot) => mtimeOf(buildGateEmitPlanPath({ repo, pr, gate, headSha: sha, tmpRoot: planRoot }))));
        if ([removedPlanMtimeMs, ...planTimes].some((time) => time > Date.parse(stopped.retiredAt))) continue;
        const done: PlannedMove[] = [];
        try {
          await moveRetired(retirementDir, stopped, stopped.planned, done, true);
        } catch (err: any) {
          const recovery = `operator: move each file that "planned" in ${path.join(retirementDir, "retirement.json")} names from "from" to "to" (a missing "from" has moved), then rerun this command`;
          throw Object.assign(new Error(`could not complete the stopped retirement in ${retirementDir}: ${err.message} recovery: ${recovery}`), { recovery });
        }
        // A file that moved before this call counts too: a retirement can stop after its last rename.
        if (done.length === 0) continue;
        const record = retirementRecord(stopped, stopped.planned, done);
        resumed = {
          retirementDir,
          retired: (resumed?.retired ?? 0) + record.sentinels.length,
          sentinels: [...(resumed?.sentinels ?? []), ...record.sentinels],
          dispatchPromptRecords: [...(resumed?.dispatchPromptRecords ?? []), ...record.dispatchPromptRecords],
          findingsDirRetired: record.findingsDirRetired || (resumed?.findingsDirRetired ?? false),
          findingsFiles: [...(resumed?.findingsFiles ?? []), ...done.filter((move) => move.kind === "findingsFile").map((move) => move.from)],
          scopes: !record.scopes || (resumed && !resumed.scopes) ? null : [...new Set([...(resumed?.scopes ?? []), ...record.scopes])],
        };
      }
    }
  }
  return resumed;
}

/** One dispatch unit of the earlier round, as {@link planBodyOnlyRebuild} judges it. */
interface BodyOnlyUnit { scope: string; angles: string[]; sentinel: string | null; finished: boolean; pending: boolean; artifacts: string[] }
interface BodyOnlyFacts { units: BodyOnlyUnit[]; fresh: { angles: string[]; artifacts: string[] }[] }
type Group = { name?: string; angles?: string[] };

const angleName = (angle: unknown) => String(angle).trim().toLowerCase();
const headOfSentinel = (name: string) => name.slice(0, -".json".length).split("-").at(-1)!; // cast: `split` returns at least one part.

/**
 * The facts of one body-only rebuild that only the file system holds: which units of the earlier round have a live sentinel,
 * whether each such unit finished, and which artifacts exist.
 */
export async function readBodyOnlyFacts({ gate, headSha, sentinelRoot, reviewsDir, sentinelNames, priorGroups, configuredGroupNames, unitBound, priorCarriedAngles, pendingGroups }: {
  gate: string; headSha: string; sentinelRoot: string; reviewsDir: string; sentinelNames: string[]; priorGroups: Group[];
  configuredGroupNames: Iterable<string>; unitBound?: number; priorCarriedAngles: string[]; pendingGroups: Group[];
}): Promise<BodyOnlyFacts> {
  const artifactOf = (angle: string) => path.join(reviewsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`);
  const existing = (angles: string[]) => angles.map(artifactOf).filter((file) => existsSync(file));
  const sentinelOf = (scope: string) => sentinelNames.find((name) => name.startsWith(`${CHECKPOINT_SENTINEL_PREFIX}${scope}-`) && FULL_SHA_RE.test(name.slice(CHECKPOINT_SENTINEL_PREFIX.length + scope.length + 1, -".json".length))) ?? null;
  const wantHead = String(headSha).trim().toLowerCase();
  // A unit is pending now when its scope is pending or any of its angles sits in a pending unit (a newly carried angle keeps the group scope; a new packing renames it).
  const pendingScopes = new Set(pendingGroups.map((unit) => dispatchUnitScope(gate, unit)));
  const pendingAngles = new Set(pendingGroups.flatMap((unit) => (Array.isArray(unit?.angles) ? unit.angles : []).map(angleName)));
  // A carried angle is never dispatched (reviewerBudgetPreflight strips it), so the dispatched membership drops the earlier round's carried set before the scope and artifacts derive.
  const carried = new Set(priorCarriedAngles.map(angleName));
  const covered = new Set<string>();
  const units: BodyOnlyUnit[] = [];
  // The cap-split dispatch units: an oversized group runs as <name>-partN sub-units with their own sentinels.
  for (const group of expandDispatchUnits(priorGroups as Parameters<typeof expandDispatchUnits>[0], configuredGroupNames, unitBound) as Group[]) {
    if (!Array.isArray(group?.angles)) continue;
    const angles = group.angles.filter((angle) => !carried.has(angleName(angle)));
    angles.forEach((angle) => covered.add(angleName(angle)));
    if (angles.length === 0) continue;
    const scope = dispatchUnitScope(gate, { ...group, angles });
    const sentinel = sentinelOf(scope);
    const finished = sentinel !== null && (await Promise.all(angles.map((angle) => isFinishedArtifact({
      file: artifactOf(angle), sentinelFile: path.join(sentinelRoot, sentinel), wantHead, sameAngle: (parsed) => angleName(parsed) === angleName(angle),
    })))).every(Boolean);
    units.push({ scope, angles, sentinel, finished, pending: pendingScopes.has(scope) || angles.some((angle) => pendingAngles.has(angleName(angle))), artifacts: existing(angles) });
  }
  // A pending angle the earlier round never recorded has no sentinel but may hold a stale artifact.
  const fresh = pendingGroups.map((unit) => {
    const angles = (Array.isArray(unit?.angles) ? unit.angles : []).filter((angle) => !covered.has(angleName(angle)));
    return { angles, artifacts: existing(angles) };
  });
  return { units, fresh };
}

/**
 * The body-only rule of a context rebuild (GATE-EXEC-BODY-ONLY-RERUN), without effects: the refusal, or the unit scopes and
 * artifacts to retire with the audited reason. Every pending unit that holds a body-reading angle reruns as a whole unit. A
 * finished unit with a live sentinel retires when it is pending; a unit with a live sentinel and no finished artifact refuses.
 */
export function planBodyOnlyRebuild({ gate, headSha, priorBodySha256, changedSpecBodySha256, bodySha256, bodyIsSpec, scanError, sentinelCount, specRecovery, retireCommand, readsBody, units, fresh }: BodyOnlyFacts & {
  gate: string; headSha: string; priorBodySha256: string | null; changedSpecBodySha256: string | null; bodySha256: string; bodyIsSpec: boolean;
  scanError: { code?: string; message?: string } | null; sentinelCount: number; specRecovery: string; retireCommand: string; readsBody: (angle: string) => boolean;
}) {
  const refuse = (why: string, recovery?: string) => ({ refusal: { error: `GATE-EXEC-BODY-ONLY-RERUN: refusing a body-only rebuild at head ${headSha} (${gate})${why}`, recovery }, scopes: [] as string[], findingsFiles: [] as string[], retireHead: headSha, reason: "" });
  if (scanError !== null) {
    const recovery = "make tmp/ listable again (restore its read permission), then rerun this write-gate-context command";
    return refuse(`: the live-sentinel scan failed (${scanError.code ?? scanError.message}), so an in-flight fan-out cannot be ruled out; ${recovery}`, recovery);
  }
  // Every angle was reviewed against the old spec, so a rerun of the body units alone is not enough (AC3, existing spec-digest refusal).
  const specBodySha256 = priorBodySha256 ?? changedSpecBodySha256;
  if (bodyIsSpec && specBodySha256 !== null && sentinelCount > 0) {
    return refuse(`: the PR body is the spec of record (the PR closes no issue, or on the all-flags path the body has no closing keyword with a bare #N outside code and no Refs #N [slice: <id>] line, so the rebuild fails closed) and its digest changed from ${specBodySha256.slice(0, 12)} to ${bodySha256.slice(0, 12)} while ${sentinelCount} reviewer sentinel(s) are live, so every angle was reviewed against the old spec. Retire the round explicitly before rebuilding: ${specRecovery}`, specRecovery);
  }
  const scopes: string[] = [];
  const findingsFiles: string[] = [];
  let sentinelHead = null as string | null;
  for (const unit of units) {
    // A pending unit that holds no body-reading angle but finished with a live sentinel (a blocked
    // artifact) is re-emitted too, so its sentinel must retire or the reviewer's fresh-context guard refuses it.
    if (unit.sentinel !== null) {
      // Any unfinished unit refuses: a non-body unit left live would be re-dispatched by the next --pending emission under a new execution.
      if (!unit.finished) return refuse(` while unit ${unit.scope} is in flight; wait for it to write its findings, or retire the round: ${retireCommand}`);
      if (!unit.pending) continue;
      scopes.push(unit.scope);
      sentinelHead = headOfSentinel(unit.sentinel);
    } else if (!unit.pending || !unit.angles.some(readsBody)) {
      continue;
    }
    findingsFiles.push(...unit.artifacts);
  }
  for (const unit of fresh) if (unit.angles.some(readsBody)) findingsFiles.push(...unit.artifacts);
  if ((scopes.length > 0 || findingsFiles.length > 0) && sentinelHead === null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(headSha)) {
    return refuse(`: no unit holds a live sentinel to name the full head, and retirement needs the FULL 40- or 64-char head SHA; rerun with --head-sha <full sha>`);
  }
  return { refusal: null, scopes, findingsFiles, retireHead: sentinelHead ?? headSha, reason: `GATE-EXEC-BODY-ONLY-RERUN: pr-body ${(priorBodySha256 ?? "none").slice(0, 12)} to ${bodySha256.slice(0, 12)}` };
}

// Only a missing path is absent. Any other error (EACCES, ENOTDIR, EIO) could hide a verdict or a live round, so it propagates and the caller fails closed.
const exists = (file: string) => access(file).then(() => true, (err) => {
  if (err?.code === "ENOENT") return false;
  throw err;
});
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * An artifact proves its unit finished only when it is newer than the sentinel (an older one belongs to an earlier round)
 * and parses as findings JSON that names this head and an accepted angle; a truncated or foreign file is still in flight.
 * `sameAngle(parsedAngle)` decides whether the artifact belongs to the unit. Shared by the body-only rerun in-flight test.
 */
async function isFinishedArtifact({ file, sentinelFile, wantHead, sameAngle }: { file: string; sentinelFile: string; wantHead: string; sameAngle: (parsedAngle: string) => boolean }) {
  try {
    if ((await stat(file)).mtimeMs < (await stat(sentinelFile)).mtimeMs) return false;
    const parsed = JSON.parse(await readFile(file, "utf8"));
    const head = String(parsed?.headSha ?? "").trim().toLowerCase();
    // The artifact must stamp a full SHA; only an abbreviated --head-sha may match by prefix.
    // A reviewer that exited through emit-reviewer-blocked.mjs writes verdict "blocked" with no findings; it is a finished unit.
    const wellFormed = validateAngleResult(parsed?.verdict === "blocked" && Array.isArray(parsed.findings) && parsed.findings.length === 0 ? { ...parsed, verdict: "clean" } : parsed) === null;
    return wellFormed && FULL_SHA_RE.test(head) && (FULL_SHA_RE.test(wantHead) ? head === wantHead : wantHead.length > 0 && head.startsWith(wantHead)) && sameAngle(String(parsed.angle));
  } catch {
    return false;
  }
}

// The first 12 hex chars of a `sha256:<hex>` digest.
const shortDigest = (digest: unknown) => String(digest).replace(/^sha256:/, "").slice(0, 12);

/**
 * The runnable retire-gate-round command for one round: the launcher, the full head, a fixed reason and every path
 * shell-quoted (safe-charset paths stay bare; a checkout path with a space or a `$` stays one literal argument). `findingsDir` null names the round by --repo and --pr.
 */
export function buildRetireCommand({ gate, headSha, tmpRoot, findingsDir = null, repo, pr, reason, roundId = null }: RoundKey & { findingsDir?: string | null; reason: string; roundId?: string | null }) {
  // A bound command (roundId set) always names --repo and --pr: the tool keys the emit plan with them.
  const target = findingsDir ? `--findings-dir ${shellQuote(findingsDir)}${roundId ? ` --repo ${repo} --pr ${pr}` : ""}` : `--repo ${repo} --pr ${pr}`;
  return `dev-loops-run scripts/github/retire-gate-round.mjs --gate ${gate} --head-sha ${headSha} --reason ${shellQuote(reason)} --tmp-root ${shellQuote(tmpRoot)} ${target}${roundId ? ` --round-id ${shellQuote(roundId)}` : ""}`;
}

/** The recovery sentence that names a full emission for the unposted round at one head. */
export function buildFullEmissionRecovery({ repo, pr, gate, headSha, tmpRoot }: Omit<RoundKey, "tmpRoot"> & { tmpRoot?: string | null }) {
  return `run a full emission, dev-loops-run scripts/github/emit-fanout-dispatch.mjs --repo ${repo} --pr ${pr} --gate ${gate} --head-sha ${headSha}${tmpRoot ? ` --tmp-root ${shellQuote(tmpRoot)}` : ""} (with the --ci-file and other flags of the first emission), which retires the unposted round and re-fans it (GATE-EXEC-ROUND-RETIREMENT)`;
}

/**
 * Retire the undispatched or finished round of one gate at one head, through `retireGateRound`, so a rebuilt
 * context or a re-emission mints a fresh round (GATE-EXEC-ROUND-RETIREMENT). A round with a posted verdict (a findings
 * log at that head) is never retired, except a round whose open act items are all `remedyKind: pr_body` and whose PR body digest changed (issue 3604): it retires through the scoped body-reading retirement when the caller passes a non-empty `bodyReadingUnits` list and `currentPrBodySha256`; it also retires each of the caller's `units` that holds an angle of an open PR-body act item. With `operatorClosed`, the items the operator closed are left out of a mixed list first (see {@link bodyOnlySupersededDigest}). A whole-round call (`wholeRound`) also retires such a round without a `bodyReadingUnits` list and reruns every unit, and retires a posted round whose recorded spec digest differs from the loaded digests. Any other posted round gets a refusal with a `recovery` field. So does a round
 * with a live sentinel (no valid artifact for its unit newer than it): its reviewer may still be running. An error other
 * than ENOENT while probing the round throws, so the guards fail closed.
 *
 * `tmpRoot` holds the sentinels, dispatch records and the round's artifacts; `verdictRoots` lists the roots whose
 * findings log marks a posted verdict (they may live under the main worktree's tmp).
 * `findingsTmpRoot` (default `tmpRoot`) is the root the round's findings directory and emit plan live under;
 * `recordsTmpRoot` (default `tmpRoot`) is the root the emitter wrote the dispatch records under (--tmp-root). `liveOnly` counts a
 * round as live only when it has sentinels or dispatch records, so a findings directory alone is left in place.
 * `currentSpecDigest` is the digest of the spec the builder just loaded (null when no single spec source exists): with it, a
 * round that stopped for a human spec decision (see findSpecDecisionStop) retires on a full call. The stop also needs the
 * judge plan newer than every sentinel and dispatch record of the round, and the pinned digest to differ from the issue body and
 * the PR body digest (`currentSpecDigest` and `otherSpecDigests`); the retirement reason names every candidate as the new digest. `specDecisionOnly`
 * (the unchanged-prefix rebuild) retires nothing: a proven stop returns `{ retiredRound: null, rejudge: { pinnedDigest } }` and the judge re-runs
 * on the kept round, and every other round returns `{ retiredRound: null }`, so a `specDecisionOnly` call never refuses on an ordinary posted verdict.
 * Returns `{ retiredRound }` (null when nothing was live), `{ retiredRound: null, rejudge }` or `{ refusal: { error, recovery } }`.
 */
export async function retireStaleRound(args: StaleRoundArgs) {
  // A probe error proves nothing for a specDecisionOnly caller (an unchanged-byte rebuild never needed the scan, and it moves nothing), so it means no retirement.
  try {
    return await retireStaleRoundProbed(args);
  } catch (err) {
    if (args.specDecisionOnly) return { retiredRound: null };
    throw err;
  }
}

const angleKey = (angle: unknown) => baseAngleName(String(angle)).toLowerCase();

/**
 * `{ priorBody, itemAngles }` of a posted ledger whose round is superseded by a PR-body edit (issue 3604): the ledger has at least one open act item,
 * every one a PR-body item (after {@link bodyOnlySupersededDigest} leaves out `operatorClosed` items), and its `prBodySha256` is a digest that differs from `currentPrBodySha256`. `itemAngles` are the angle keys of the PR-body items. Null otherwise, and for an unreadable ledger, so every other case keeps the refusal.
 */
async function readBodyOnlySuperseded(ledgerPath: string, currentPrBodySha256: string | null, operatorClosed: Set<string>) {
  try {
    const log = JSON.parse(await readSealed(ledgerPath));
    const priorBody = bodyOnlySupersededDigest(log, currentPrBodySha256, operatorClosed);
    return priorBody === null ? null : { priorBody, itemAngles: listOpenActItems(log.findings).filter(isDeltaBodyItem).map((item) => angleKey(item.angle)) };
  } catch {
    return null;
  }
}

/** The ledger's recorded `specAuthority.specDigest` when it is a string outside `loadedDigests`; null for an equal, missing or unreadable digest, so those keep the refusal. */
async function readStaleSpecDigest(ledgerPath: string, loadedDigests: readonly unknown[]) {
  try {
    const recorded = JSON.parse(await readSealed(ledgerPath))?.specAuthority?.specDigest;
    return typeof recorded === "string" && !loadedDigests.includes(recorded) ? recorded : null;
  } catch {
    return null;
  }
}

// The severities a mixed list may leave out. The judge could close any other item, and pastCapBlockers would block it at the cap.
const LEAVABLE_SEVERITIES = new Set<unknown>(["medium", "low", "nit", "question"]);

/**
 * The {@link readBodyOnlySuperseded} condition over a parsed ledger. The context writer, the detector, the emitter and the retirement all read the condition here.
 * `operatorClosed` holds the fingerprints the operator deferred or rejected. A mixed list leaves those items out; an item with `pendingHumanDecision` is never left out,
 * a left-out item that is fail-open, `high` or of unknown severity gives null, and so does a remaining item with `pendingHumanDecision`.
 */
export function bodyOnlySupersededDigest(log: any, currentPrBodySha256: unknown, operatorClosed: Set<string> = new Set()): string | null {
  if (!/^[0-9a-f]{64}$/.test(String(currentPrBodySha256)) || !/^[0-9a-f]{64}$/.test(String(log?.prBodySha256)) || log.prBodySha256 === currentPrBodySha256) return null;
  const open = listOpenActItems(log.findings);
  if (open.length === 0) return null;
  if (open.every(isDeltaBodyItem)) return log.prBodySha256;
  if (operatorClosed.size === 0) return null;
  const leftOut = new Set(open.filter((item) => !item.pendingHumanDecision && operatorClosed.has(fingerprintFinding(item))));
  // cast: a ledger item carries `failOpen` and `clusterSeverities`, which the fan-in finding type does not declare.
  const blocked = ([...leftOut] as Array<(typeof open)[number] & { failOpen?: unknown; clusterSeverities?: string[] }>).some((item) => item.failOpen === true || [item.severity, ...(item.clusterSeverities ?? [])].some((severity) => !LEAVABLE_SEVERITIES.has(normalizeSeverity(severity))));
  const rest = open.filter((item) => !leftOut.has(item));
  return !blocked && rest.length > 0 && rest.every((item) => isDeltaBodyItem(item) && !item.pendingHumanDecision) ? log.prBodySha256 : null;
}

type StaleRoundArgs = RoundKey & {
  verdictRoots?: string[]; findingsTmpRoot?: string; recordsTmpRoot?: string; liveOnly?: boolean;
  currentSpecDigest?: string | null; otherSpecDigests?: string[]; specDecisionOnly?: boolean; currentPrBodySha256?: string | null;
  bodyReadingUnits?: RoundUnit[] | null; units?: RoundUnit[]; wholeRound?: boolean; operatorClosed?: Set<string>; removedPlanMtimeMs?: number;
};

// `otherSpecDigests` are further digests the spec source could have; the stop needs the pinned digest to differ from all of them and from `currentSpecDigest`.
async function retireStaleRoundProbed({ repo, pr, gate, headSha, tmpRoot, verdictRoots = [tmpRoot], findingsTmpRoot = tmpRoot, recordsTmpRoot = tmpRoot, liveOnly = false, currentSpecDigest = null, otherSpecDigests = [], specDecisionOnly = false, currentPrBodySha256 = null, bodyReadingUnits = null, units = [], wholeRound = false, operatorClosed = new Set(), removedPlanMtimeMs = -1 }: StaleRoundArgs) {
  const head = String(headSha).trim().toLowerCase();
  if (!FULL_SHA_RE.test(head)) return { retiredRound: null };
  // A stopped scoped retirement is this call's rerun: retiring further would rerun the units it keeps. A `specDecisionOnly` call retires nothing.
  // shortcut: a stop between the two roots of a distinct --tmp-root leaves the second root's dispatch records, which the next retirement sweeps.
  if (!specDecisionOnly) {
    const resumed = await resumeStoppedRetirement({ repo, pr, gate, headSha: head, roots: [tmpRoot, recordsTmpRoot, findingsTmpRoot], removedPlanMtimeMs });
    // A verdict posted at this head still needs the posted-verdict guard below.
    const posted = async () => (await Promise.all(verdictRoots.map((root) => exists(buildLogPath({ repo, pr, gate, headSha: head, tmpRoot: root }))))).some(Boolean);
    if (resumed?.scopes && !wholeRound && !(await posted())) {
      const { scopes, findingsFiles, ...retiredRound } = resumed;
      // The context rebuild also moves the artifact of a unit without a sentinel, which `scopes` does not name.
      const reviewsDir = path.resolve(buildGateReviewsDir({ repo, pr, gate, headSha: head, tmpRoot: findingsTmpRoot }));
      const moved = new Set(findingsFiles);
      const lost: string[] = [];
      for (const unit of units) {
        const artifacts = unit.angles.map((angle) => path.join(reviewsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`));
        if (artifacts.some((file) => moved.has(file)) && !(await Promise.all(artifacts.map(exists))).some(Boolean)) lost.push(unit.scope);
      }
      const bodyOnlyScopes = [...new Set([...scopes, ...lost])];
      if (bodyOnlyScopes.length > 0) return { bodyOnlyScopes, retiredRound };
    }
  }
  const findingsDir = buildGateReviewsDir({ repo, pr, gate, headSha: head, tmpRoot: findingsTmpRoot });
  const hasFindings = await exists(findingsDir);
  // A verdict marker alone is not a live round: a manual retirement leaves the log in place.
  const names = await readdir(tmpRoot).catch((err) => {
    if (err?.code === "ENOENT") return [];
    throw err;
  });
  const suffix = `-${head}.json`;
  const sentinelPrefix = `${CHECKPOINT_SENTINEL_PREFIX}${gateScopePrefix(gate)}`;
  const recordPrefix = `checkpoint-dispatch-prompt-${gateScopePrefix(gate)}`;
  const recordNames = recordsTmpRoot === tmpRoot ? names : await readdir(recordsTmpRoot).catch((err) => {
    if (err?.code === "ENOENT") return [];
    throw err;
  });
  const hasRecords = names.some((n) => n.endsWith(suffix) && n.startsWith(sentinelPrefix))
    || recordNames.some((n) => n.endsWith(suffix) && n.startsWith(recordPrefix));
  if (!hasRecords && (liveOnly || !hasFindings)) {
    return { retiredRound: null };
  }
  const roundFiles = [
    ...names.filter((n) => n.endsWith(suffix) && n.startsWith(sentinelPrefix)).map((n) => path.join(tmpRoot, n)),
    ...recordNames.filter((n) => n.endsWith(suffix) && n.startsWith(recordPrefix)).map((n) => path.join(recordsTmpRoot, n)),
  ];
  const stopped = currentSpecDigest ? await findSpecDecisionStop({ repo, pr, gate, head, verdictRoots, specDigests: [currentSpecDigest, ...otherSpecDigests], roundFiles }) : null;
  if (specDecisionOnly && !stopped) return { retiredRound: null };
  // A proven stop under specDecisionOnly keeps the round: the judge re-runs on the existing fan-in ledger (ADR 3531).
  if (specDecisionOnly) return { retiredRound: null, rejudge: { pinnedDigest: stopped!.pinnedDigest } }; // cast: the line above returns without `stopped`.
  const supersededBodies: { marker: string; priorBody: string; itemAngles: string[] }[] = [];
  const supersededSpecs: { marker: string; priorSpec: string }[] = [];
  const seenMarkers = new Set<string>();
  for (const root of verdictRoots) {
    const key = { repo, pr, gate, headSha: head, tmpRoot: root };
    // Only the findings log marks a posted verdict: the verdict comment renders only from it (ADR 0336).
    const marker = buildLogPath(key);
    // One directory named as a relative and an absolute root is one ledger: claim it once.
    if (seenMarkers.has(path.resolve(marker))) continue;
    seenMarkers.add(path.resolve(marker));
    if (await exists(marker)) {
      // GATE-EXEC-ROUND-RETIREMENT: a round whose open act items are all PR-body items and whose body digest is stale retires; the ledger stays as a retained round.
      // The scoped rerun needs at least one body-reading unit; a caller that names none (or an empty list) keeps the refusal, so `loop gate-coordination` and the emitter reach the same body-only decision. `wholeRound` reruns every unit, so it needs no list.
      const superseded = wholeRound || (Array.isArray(bodyReadingUnits) && bodyReadingUnits.length > 0) ? await readBodyOnlySuperseded(marker, currentPrBodySha256, operatorClosed) : null;
      if (superseded !== null) {
        supersededBodies.push({ marker, ...superseded });
        continue;
      }
      // A whole-round rebuild also retires a ledger whose recorded spec digest differs from every loaded one; the ledger stays as a retained round and every angle reruns.
      const priorSpec = wholeRound && typeof currentSpecDigest === "string" ? await readStaleSpecDigest(marker, [currentSpecDigest, ...otherSpecDigests]) : null;
      if (priorSpec !== null) {
        supersededSpecs.push({ marker, priorSpec });
        continue;
      }
      return {
        refusal: {
          error: `GATE-EXEC-ROUND-RETIREMENT: refusing to retire the ${gate} round at head ${head}: a verdict is already recorded at ${marker}. A posted verdict is never retired automatically.`,
          recovery: `operator: confirm the verdict at ${marker} is superseded, then run \`${buildRetireCommand({ gate, headSha: head, tmpRoot, findingsDir: hasFindings ? findingsDir : null, repo, pr, roundId: await readBoundRoundId({ repo, pr, gate, headSha: head, planRoot: findingsTmpRoot, tmpRoot }), reason: `operator confirmed the verdict at ${head} is superseded` })}\``,
        },
      };
    }
  }
  // A sentinel is live when no valid artifact for its unit is newer than it: that reviewer is still running, and moving
  // its round would orphan it. Undispatched (records only) and finished rounds retire as before.
  const liveSentinels = await findUnfinishedSentinels({ repo, pr, gate, tmpRoot, findingsTmpRoot, names: names.filter((n) => n.endsWith(suffix) && n.startsWith(sentinelPrefix)) });
  if (liveSentinels.length > 0) {
    return {
      refusal: {
        error: `GATE-EXEC-ROUND-RETIREMENT: refusing to retire the ${gate} round at head ${head}: ${liveSentinels.length} reviewer sentinel(s) have no findings artifact newer than them, so their reviewers may still be running (${liveSentinels.sort().join(", ")}). Retiring now would orphan them.`,
        recovery: buildLiveRoundRecovery({ gate, headSha: head, tmpRoot, findingsDir: hasFindings ? findingsDir : null, repo, pr, roundId: await readBoundRoundId({ repo, pr, gate, headSha: head, planRoot: findingsTmpRoot, tmpRoot }) }),
      },
    };
  }
  // The ledger moves first: a crash before the retirement record is written leaves a round with no live ledger, which the next rebuild retires as an ordinary stale round that reruns every unit. Once the record holds the planned moves, the next call completes them and keeps the other units (GATE-EXEC-BODY-ONLY-RERUN).
  for (const { marker } of [...supersededBodies, ...supersededSpecs]) await claimRetainedRound(marker, await nextRetainedPath(marker));
  const reason = supersededBodies.length > 0
    ? `automatic: GATE-EXEC-BODY-ONLY-RERUN, every open act item the operator did not close is a PR-body item and the PR body changed (prBodySha256 ${shortDigest(supersededBodies[0].priorBody)} to ${shortDigest(currentPrBodySha256)}); the ledger is kept as a retained round`
    : supersededSpecs.length > 0
    ? `automatic: the posted verdict read a stale spec (specDigest ${shortDigest(supersededSpecs[0].priorSpec)} to ${shortDigest(currentSpecDigest)}); the ledger is kept as a retained round and the whole round reruns`
    : stopped
    ? `automatic: SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT stopped the round and the spec changed (specDigest ${shortDigest(stopped.pinnedDigest)} to ${[currentSpecDigest, ...otherSpecDigests].map(shortDigest).join(" or ")}); no verdict was posted`
    : "automatic: the gate context was rebuilt or the round re-emitted at the same head before any verdict was recorded";
  const distinctRecords = recordsTmpRoot !== tmpRoot && recordNames.some((n) => n.endsWith(suffix) && n.startsWith(recordPrefix));
  // A body-only round retires only the units that hold a body-reading angle or an angle of an open PR-body act item (GATE-EXEC-BODY-ONLY-RERUN): their sentinels, dispatch records and artifacts move; every other unit keeps its own.
  // `wholeRound` (a prefix change, or a changed PR body that is the spec, reruns every unit) skips the scoping: every sentinel, record and the findings dir move under an unscoped record.
  let scopedUnits: RoundUnit[] | null = null;
  if (supersededBodies.length > 0 && !wholeRound) {
    const itemAngles = new Set(supersededBodies.flatMap((body) => body.itemAngles));
    const itemUnits = units.filter((unit) => unit.angles.some((angle) => itemAngles.has(angleKey(angle))));
    // cast: a ledger is superseded here only when `wholeRound` or a non-empty `bodyReadingUnits` allowed the read, and `wholeRound` is false.
    scopedUnits = [...new Map([...bodyReadingUnits!, ...itemUnits].map((unit) => [unit.scope, unit])).values()];
  }
  const bodyOnlyScopes = scopedUnits?.map((unit) => unit.scope) ?? null;
  let findingsOpt: { findingsDir?: string; noFindingsArtifacts?: boolean; findingsFiles?: string[] } = hasFindings ? { findingsDir } : { noFindingsArtifacts: true };
  let scopedOpt = {};
  if (bodyOnlyScopes) {
    const artifacts = scopedUnits!.flatMap((unit) => unit.angles).map((angle) => path.join(findingsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`)); // cast: the scopes come from `scopedUnits`.
    const findingsFiles: string[] = [];
    for (const file of artifacts) if (await exists(file)) findingsFiles.push(file);
    findingsOpt = { noFindingsArtifacts: true, findingsFiles };
    scopedOpt = { scopes: bodyOnlyScopes };
  }
  let result: RetireOutcome = { noop: true };
  let recordsResult: RetireOutcome | null = null;
  if (await exists(tmpRoot)) {
    result = await retireGateRound({ // the findings dir may live under another root than the sentinels
      gate, headSha: head, tmpRoot, repo, pr, reason, ...findingsOpt, ...scopedOpt,
    });
    // The dispatch records follow --tmp-root, so a distinct records root retires them in a second audited move.
    if (distinctRecords) recordsResult = await retireGateRound({ gate, headSha: head, tmpRoot: recordsTmpRoot, reason, noFindingsArtifacts: true, ...scopedOpt });
  } else if (distinctRecords || hasFindings) {
    // The sentinel root is missing, so it holds no sentinels and retireGateRound would refuse it; retire the records and findings through the roots that hold them.
    result = await retireGateRound({ gate, headSha: head, tmpRoot: distinctRecords ? recordsTmpRoot : findingsTmpRoot, repo, pr, reason, ...findingsOpt, ...scopedOpt });
  }
  if (result.noop && !recordsResult) return { retiredRound: null, bodyOnlyScopes };
  const base = result.noop ? recordsResult! : result; // cast: a noop `result` reaches this line only with a `recordsResult`.
  // cast (the two `!` below): a result that moved a round carries its retirement directory; every result, also a no-op, carries the record list.
  return { bodyOnlyScopes, retiredRound: { retirementDir: path.resolve(base.retirementDir!), retired: result.retired, sentinels: result.sentinels, dispatchPromptRecords: [...result.dispatchPromptRecords!, ...(recordsResult?.dispatchPromptRecords ?? [])], findingsDirRetired: result.findingsDirRetired } };
}

/**
 * The round stopped at the human-spec-decision state and the spec has changed since: no findings log in any verdict root
 * (the verdict comment renders only from it), a judge plan whose spec-authority verdict holds a `spec_cannot_decide`
 * decision, and a plan-pinned spec digest that differs from `currentSpecDigest`. The plan must be newer than every sentinel and
 * dispatch record in `roundFiles`: a newer fan-out that has not replaced the plan yet leaves the stopped round's plan stale. Returns `{ pinnedDigest }` or null; any
 * missing or unreadable file is null, so the check never fails open.
 */
async function findSpecDecisionStop({ repo, pr, gate, head, verdictRoots, specDigests, roundFiles }: Omit<RoundKey, "headSha" | "tmpRoot"> & { head: string; verdictRoots: string[]; specDigests: unknown[]; roundFiles: string[] }) {
  for (const root of verdictRoots) {
    if (await exists(buildLogPath({ repo, pr, gate, headSha: head, tmpRoot: root }))) return null;
  }
  for (const root of verdictRoots) {
    try {
      const dir = buildGateArtifactPath({ repo, pr, gate, headSha: head, tmpRoot: root, dir: "gate-judge" });
      const planFile = path.join(dir, "judge-emit-plan.json");
      const plan = JSON.parse(await readFile(planFile, "utf8"));
      const planTime = (await stat(planFile)).mtimeMs;
      for (const file of roundFiles) if ((await stat(file)).mtimeMs >= planTime) return null;
      const pinnedDigest = plan?.workOrder?.authority?.specDigest;
      const outputRef = plan?.workOrder?.outputRefs?.find((ref: unknown) => path.basename(String(ref)) === "spec-authority-verdict.json");
      if (typeof pinnedDigest !== "string" || specDigests.includes(pinnedDigest) || typeof outputRef !== "string") continue;
      const verdict = JSON.parse(await readFile(outputRef, "utf8"));
      if (verdict.decisions.some((d: any) => d?.outcome === HUMAN_SPEC_DECISION_OUTCOME)) return { pinnedDigest };
    } catch { /* a missing or unreadable plan or verdict in this root proves nothing */ }
  }
  return null;
}

// The roundId that binds a retire command to the round the plan records now. Null (the unbound command) when the plan sits under a root other than the command's --tmp-root, because the tool reads the plan under --tmp-root and a bound command would refuse round_mismatch in a loop.
export async function readBoundRoundId({ repo, pr, gate, headSha, planRoot, tmpRoot }: RoundKey & { planRoot: string }) {
  if (path.resolve(planRoot) !== path.resolve(tmpRoot)) return null;
  const roundId = (await readEmitPlan({ repo, pr, gate, headSha, tmpRoot: planRoot }))?.roundId;
  return typeof roundId === "string" && roundId.trim() !== "" ? roundId : null;
}

/** The recovery for a round whose reviewers may still run: wait for their findings, re-emit the pending units (a crashed unit with --retry-crashed), and name `operator` before the retire command so no coordinator runs it unattended. */
export function buildLiveRoundRecovery({ gate, headSha, tmpRoot, findingsDir = null, repo, pr, roundId = null }: RoundKey & { findingsDir?: string | null; roundId?: string | null }) {
  return `wait for the running reviewers to write their findings, then run emit-fanout-dispatch.mjs --pending (it drops the units whose artifacts are newer than the context and whose pull receipt verifies); for a crashed unit, run emit-fanout-dispatch.mjs --pending with --retry-crashed and the unit name; for a rebuilt briefing, operator: run \`${buildRetireCommand({ gate, headSha, tmpRoot, findingsDir, repo, pr, roundId, reason: `operator confirmed the reviewers of ${headSha} are no longer running` })}\``;
}

// The angles fan-in consumed for one head, with the ledger's write time; an unreadable ledger consumed nothing.
async function readFaninConsumption({ repo, pr, gate, headSha, tmpRoot }: RoundKey) {
  try {
    const file = buildGateFaninLedgerPath({ repo, pr, gate, headSha, tmpRoot });
    return { angles: new Set(Object.keys(JSON.parse(await readSealed(file)).artifactDigests).map(sanitizeScopeSegment)), writtenMs: (await stat(file)).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * The sentinel file names (one gate, each stamped with its full head) whose reviewer has not finished: no valid artifact
 * for the unit is newer than the sentinel, and no newer fan-in ledger records a digest for each of its angles (that reviewer
 * finished, so an artifact damaged afterwards leaves the round retirable). A group unit finishes only when every angle the emit plan lists for it has one,
 * so another unit's artifact never counts, and a missing or unreadable plan or a unit absent from it leaves it unfinished.
 */
export async function findUnfinishedSentinels({ repo, pr, gate, tmpRoot, findingsTmpRoot = tmpRoot, names }: Omit<RoundKey, "headSha"> & { findingsTmpRoot?: string; names: string[] }) {
  const sentinelPrefix = `${CHECKPOINT_SENTINEL_PREFIX}${gateScopePrefix(gate)}`;
  const plans = new Map(); // the emit plan (or its sidecar) per head, read once and only when a group sentinel needs it
  const unfinished = [];
  for (const name of names) {
    const head = name.slice(0, -".json".length).split("-").at(-1)!; // cast: `split` returns at least one part.
    const segment = name.slice(sentinelPrefix.length, -`-${head}.json`.length);
    const findingsDir = buildGateReviewsDir({ repo, pr, gate, headSha: head, tmpRoot: findingsTmpRoot });
    let angles = [segment];
    if (segment.startsWith("group-")) {
      if (!plans.has(head)) plans.set(head, await readEmitPlan({ repo, pr, gate, headSha: head, tmpRoot: findingsTmpRoot }));
      const unit = plans.get(head)?.units?.find((u: any) => u?.scope === `${gateScopePrefix(gate)}${segment}`);
      angles = Array.isArray(unit?.angles) && unit.angles.length > 0 ? unit.angles.map(String) : [];
    }
    const fanin = await readFaninConsumption({ repo, pr, gate, headSha: head, tmpRoot: findingsTmpRoot });
    const consumed = angles.length > 0 && fanin !== null && angles.every((angle) => fanin.angles.has(sanitizeScopeSegment(angle)))
      && fanin.writtenMs >= (await stat(path.join(tmpRoot, name))).mtimeMs;
    const finished = consumed || (angles.length > 0 && (await Promise.all(angles.map((angle) => isFinishedArtifact({
      file: path.join(findingsDir, `${sanitizeScopeSegment(angle)}.json`), sentinelFile: path.join(tmpRoot, name), wantHead: head, sameAngle: (a: string) => sanitizeScopeSegment(a) === sanitizeScopeSegment(angle),
    })))).every(Boolean));
    if (!finished) unfinished.push(name);
  }
  return unfinished;
}
