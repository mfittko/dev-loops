// Reads and counts the closed rounds of a gate: the round ledgers, the open items of earlier rounds and the body-only rerun.
// The writer imports this module; this module never imports the writer.
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { ConfigInput } from "@dev-loops/core/config";
import { listOpenActItems, isFixerActItem, resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { clusterFindings, clustersFromStampedIds, dedupeActListByCluster } from "@dev-loops/core/loop/finding-cluster";
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mts";
import { buildGateContextPath, buildLogPath } from "./_gate-artifact-paths.mts";
import { prBodySha256, readGateContext, readsPrBody } from "./_gate-context-reader.mts";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { latestQuarantineMs, logWrittenMs } from "./_gate-quarantine-cutoff.mts";
import { bodyOnlySupersededDigest } from "./_stale-round-retirement.mts";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts } from "../loop/_repo-root-resolver.mts";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mts";
import { runGitCommand } from "../lib/git-delta.mts";

type RoundIdentity = { roundId?: unknown; judgeExecution?: unknown; completed?: unknown };
/** The round being asked about; `headSha` may be abbreviated. */
export type RoundQuery = { repo: string; pr: number | string; gate: string; headSha: string; tmpRoot?: string; roundIdentity?: RoundIdentity; prBody?: string | null; bodyOnlyRerun?: boolean };
/** The fields this module and the cap rule read of a ledger finding; the core helpers read more. */
type Finding = { clusterId?: unknown; judgeDisposition?: unknown; judgeTitle?: unknown; summary?: unknown; angle?: unknown; severity?: unknown; judgeRationale?: unknown; line?: unknown; remedyKind?: unknown; file?: unknown; files?: unknown; capClosed?: unknown };
/** The fields this module and the cap rule read of a closed round's ledger; the file holds more. */
export type RoundLog = { headSha: string; verdict?: unknown; loggedAt?: unknown; roundCause?: unknown; prBodySha256?: unknown; bodyOnlyRerun?: unknown; roundIdentity?: RoundIdentity; findings?: Finding[] };
type ReadOptions = { repoRoot: string; onUnreadable?: (name: string) => void; onOutOfBand?: (name: string) => void; onDirUnreadable?: () => void; includeRetainedCurrentHead?: boolean; includeLiveCurrentHead?: boolean; withPaths?: boolean };
export type Counting = { repoRoot: string; includeLiveCurrentHead?: boolean };

/**
 * The shared finished-round predicate. The writer stamps `roundIdentity: { roundId, judgeExecution, completed }` on each ledger (the emit-plan round id and the judge execution identity, `null` when absent; `completed: true` on a finished round).
 * A stamp without `completed: true` (an intermediate or aborted write) is always an in-round rewrite: replaced, not retained, not counted.
 * A completed stamp is a rewrite only against a completed `incoming` write (`incoming.completed === true`) that shares its non-null `roundId` or `judgeExecution` (a repeated write of one round);
 * for a reader or an identity-less incoming write it is a finished round that counts and is retained.
 * Only a ledger written before the stamp (no `roundIdentity`) uses the earlier shape: at least one finding and no `judgeDisposition`.
 * Every other closed ledger, including a clean one with `findings: []`, is a finished round.
 */
export function isInRoundRewrite(log: Pick<RoundLog, "roundIdentity" | "findings"> | null | undefined, incoming?: RoundIdentity | null): boolean {
  const stamp = log?.roundIdentity;
  if (stamp === undefined) return Array.isArray(log?.findings) && log.findings.length > 0 && !log.findings.some((f) => f?.judgeDisposition !== undefined);
  // An unfinished stamp (an intermediate or aborted unjudged write) is always replaced; the writer stamps `completed` on a finished round.
  if (stamp?.completed !== true) return true;
  const same = (a: unknown, b: unknown) => typeof a === "string" && a === b;
  return incoming?.completed === true && (same(stamp?.roundId, incoming.roundId) || same(stamp?.judgeExecution, incoming.judgeExecution));
}

/**
 * Discover the closed prior rounds of this gate on this PR: every
 * `<gate>-<fullSha>.json` findings-log ledger in the gate-findings directory
 * at a head other than `options.headSha` (either prefix direction, since
 * --head-sha may be abbreviated), plus, with `includeLiveCurrentHead`, the live
 * current-head ledger once it is a finished round (not an {@link isInRoundRewrite}). The ledgers live under the MAIN worktree
 * tmp/, so a re-gate inside a linked worktree still finds them; --tmp-root
 * still wins. Ordered oldest round first by the ledger's `loggedAt` (ties
 * by SHA) for resolvePriorDispositions' (write-gate-context.mjs) latest-wins fold.
 *
 * A retained same-head round (`<gate>-<sha>.round-<n>.json`, kept when a head is
 * re-written) is a closed round at any other head. At the current head it is read only
 * with `includeRetainedCurrentHead` (the round count and resolveCapRound in _gate-round-cap.mts), so the disposition and act-item
 * readers keep their pre-retention view of the current head.
 * `includeLiveCurrentHead` reads the live current-head ledger (`<gate>-<sha>.json`) only when the shared finished-round
 * predicate holds, so it counts exactly when the writer will retain it.
 *
 * Filename SHAs match case-insensitively. FAIL OPEN on a path-resolution
 * error (no prior rounds). Per ledger: an unparseable or non-object file is
 * dropped and reported through `onUnreadable`. FAIL CLOSED on identity: a ledger whose recorded headSha differs
 * from its filename SHA, or whose recorded repo/pr/gate is absent or differs
 * from this invocation, is dropped (mirrors resolve-angle-carry-forward.mjs's own
 * recordedHead guard). FAIL CLOSED on verdict eligibility: only a `clean` or
 * `findings_present` verdict is a CLOSED round whose reject/defer
 * dispositions are settled memory; a `blocked` verdict is skipped silently,
 * and a missing or unknown verdict (a truncated write, a hand-edited ledger)
 * is dropped and reported through `onUnreadable` when its identity matches. A
 * missing directory (first round) yields `[]`. A directory that cannot be read (any error but ENOENT) yields `[]` as well and calls `onDirUnreadable`. A sealed-ledger mismatch throws OUT_OF_BAND_WRITE, unless the caller passes `onOutOfBand`
 * (telemetry readers only): it receives the ledger file name and the read continues without that ledger.
 *
 * With `withPaths`, each round is `{ log, ledgerPath }`.
 */
export function readClosedPriorRoundLogs(options: RoundQuery, how: ReadOptions & { withPaths: true }): Promise<{ log: RoundLog; ledgerPath: string }[]>;
export function readClosedPriorRoundLogs(options: RoundQuery, how: ReadOptions): Promise<RoundLog[]>;
export async function readClosedPriorRoundLogs(options: RoundQuery, { repoRoot, onUnreadable, onOutOfBand, onDirUnreadable, includeRetainedCurrentHead = false, includeLiveCurrentHead = false, withPaths = false }: ReadOptions) {
  let ledgerDir;
  try {
    const sampleLogPath = buildLogPath({
      repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha,
      tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot),
    });
    ledgerDir = path.resolve(repoRoot, path.dirname(sampleLogPath));
  } catch {
    return [];
  }
  const names = (await readdir(ledgerDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") onDirUnreadable?.();
    return [];
  })).sort();
  const head = String(options.headSha).trim().toLowerCase();
  const namePrefix = `${options.gate}-`;
  const repo = options.repo.trim().toLowerCase();
  const gate = options.gate.trim().toLowerCase();
  const rounds: { sha: string; loggedAt: string; round: number; log: RoundLog; ledgerPath: string }[] = [];
  for (const name of names) {
    if (!name.startsWith(namePrefix) || !name.endsWith(".json")) continue;
    const retained = /\.round-\d+\.json$/.test(name);
    const sha = name.slice(namePrefix.length, -".json".length).replace(/\.round-\d+$/, "").toLowerCase();
    if (!FULL_HEAD_SHA_RE.test(sha) || ((retained ? !includeRetainedCurrentHead : !includeLiveCurrentHead) && (sha.startsWith(head) || head.startsWith(sha)))) continue;
    let log;
    try {
      log = JSON.parse(await readSealed(path.join(ledgerDir, name)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === OUT_OF_BAND_WRITE) {
        if (!onOutOfBand) throw err;
        onOutOfBand(name);
        continue;
      }
      onUnreadable?.(name);
      continue;
    }
    if (!log || typeof log !== "object") {
      onUnreadable?.(name);
      continue;
    }
    const recordedHead = typeof log.headSha === "string" ? log.headSha.trim().toLowerCase() : null;
    const recordedRepo = typeof log.repo === "string" ? log.repo.trim().toLowerCase() : null;
    const recordedGate = typeof log.gate === "string" ? log.gate.trim().toLowerCase() : null;
    // An absent field fails closed: the repo slug in the ledger path is not injective.
    const identityMismatch =
      recordedHead !== sha
      || recordedRepo !== repo
      || recordedGate !== gate
      || log.pr === undefined || log.pr === null || Number(log.pr) !== Number(options.pr);
    if (identityMismatch) continue;
    const verdict = typeof log.verdict === "string" ? log.verdict.trim() : "";
    // A readable `blocked` ledger is a well-formed unclosed round: neither completed nor unreadable.
    if (verdict === "blocked") continue;
    if (verdict !== "clean" && verdict !== "findings_present") {
      onUnreadable?.(name);
      continue;
    }
    // A stamped ledger that never finished (an aborted or intermediate write) is no round at any head, current or earlier.
    if (log.roundIdentity !== undefined && log.roundIdentity?.completed !== true) continue;
    if (!retained && (sha.startsWith(head) || head.startsWith(sha)) && isInRoundRewrite(log, options.roundIdentity)) continue;
    // Rounds order by loggedAt, then head, then retained number; the live ledger (Infinity) sorts last among rounds of equal loggedAt and head.
    const retainedNumber = /\.round-(\d+)\.json$/.exec(name);
    rounds.push({ sha, loggedAt: typeof log.loggedAt === "string" ? log.loggedAt : "", round: retainedNumber ? Number(retainedNumber[1]) : Infinity, log, ledgerPath: path.join(ledgerDir, name) });
  }
  const cmp = <T extends string | number>(x: T, y: T) => (x < y ? -1 : x > y ? 1 : 0);
  rounds.sort((a, b) => cmp(a.loggedAt, b.loggedAt) || cmp(a.sha, b.sha) || cmp(a.round, b.round));
  return rounds.map((round) => (withPaths ? { log: round.log, ledgerPath: round.ledgerPath } : round.log));
}

const logHead = (log: RoundLog) => String(log.headSha).trim().toLowerCase();
const sameHead = (log: RoundLog, head: string) => logHead(log).startsWith(head) || head.startsWith(logHead(log));
// GATE-EXEC-BODY-ONLY-RERUN: a rerun is no cap round; the superseded round itself counts. A rerun is a ledger the emitter stamped `bodyOnlyRerun` that has an earlier
// ledger of its head, or an unstamped ledger right after a same-head round whose open act items are all PR-body items. The count never reads the operator focus file.
export const isStampedRerun = (logs: RoundLog[], i: number) => logs[i].bodyOnlyRerun === true && logs.slice(0, i).some((prior) => logHead(prior) === logHead(logs[i]));
const isRerunRound = (logs: RoundLog[], i: number) => isStampedRerun(logs, i) || (i > 0 && logHead(logs[i - 1]) === logHead(logs[i]) && bodyOnlySupersededDigest(logs[i - 1], logs[i].prBodySha256) !== null);

/** Every round of the gate, live ledgers included, and the index of the live ledger of `options.headSha` (-1: none). */
export async function readWithLiveRound(options: RoundQuery, repoRoot: string) {
  const rounds = await readClosedPriorRoundLogs({ ...options, roundIdentity: undefined }, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead: true, withPaths: true });
  const head = String(options.headSha).trim().toLowerCase();
  return { logs: rounds.map((round) => round.log), live: rounds.findIndex((round) => !/\.round-\d+\.json$/.test(round.ledgerPath) && sameHead(round.log, head)) };
}

/** Closed rounds plus the current round. Unreadable ledgers count conservatively. `options.bodyOnlyRerun` is the emit-plan stamp of a current round that has no ledger yet. */
export async function completedRoundState(options: RoundQuery, { repoRoot, includeLiveCurrentHead = false }: Counting) {
  let unreadable = 0;
  const closed = await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead, onUnreadable: () => { unreadable += 1; } });
  // A caller counts the current round as the `+ 1`, unless that round is a rerun: its plan carries the stamp, or (for a caller that reads no live ledgers) its live ledger is one.
  const head = String(options.headSha).trim().toLowerCase();
  let current = options.bodyOnlyRerun === true && closed.some((log) => sameHead(log, head)) ? 0 : 1;
  if (current === 1 && !includeLiveCurrentHead) {
    const { logs, live } = await readWithLiveRound(options, repoRoot);
    if (live !== -1 && isRerunRound(logs, live)) current = 0;
  }
  const count = effectiveRounds(closed.filter((_, i) => !isRerunRound(closed, i))).length + unreadable + current;
  return { count, fromHead: closed.at(-1)?.headSha?.trim().toLowerCase() };
}

export async function countCompletedRounds(options: RoundQuery, context: Counting): Promise<number> {
  return (await completedRoundState(options, context)).count;
}

/** The cap and the persisted cause must select the same context across checkouts. */
export async function readRoundBase(options: RoundQuery, { repoRoot, contextTmpRoot }: { repoRoot: string; contextTmpRoot?: string }): Promise<string | undefined> {
  for (const root of new Set([contextTmpRoot, options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot), undefined])) {
    const recorded = ((await readGateContext({ ...options, tmpRoot: root }, { repoRoot }).catch(() => null))?.baseFreshness as { base?: unknown } | undefined)?.base;
    if (typeof recorded === "string" && recorded) return recorded;
  }
}

/** Act items of the closed prior rounds as `{ fingerprint, file, line, title }`, one per fingerprint. */
export async function listPriorActItems(options: RoundQuery, { repoRoot }: { repoRoot: string }) {
  const items = new Map();
  for (const log of await readClosedPriorRoundLogs(options, { repoRoot })) {
    for (const f of listOpenActItems(log.findings)) {
      const fingerprint = fingerprintFinding(f);
      if (!items.has(fingerprint)) items.set(fingerprint, { fingerprint, file: resolveFindingFile(f) ?? null, line: Number.isInteger(f.line) ? f.line : null, title: f.judgeTitle ?? f.summary });
    }
  }
  return [...items.values()];
}

/**
 * `head` is reached from `fromHead` by merges only (no non-merge commit outside the base), so a conflicted merge resolution is a forced round too.
 * A git error answers false, like a "no", and calls `onUnread`; `merge-base` says "no" with exit 1.
 */
export async function isBaseMergeRound({ fromHead, head, mainRef, repoRoot, onUnread }: { fromHead?: string | null; head?: string | null; mainRef: string; repoRoot: string; onUnread?: () => void }): Promise<boolean> {
  if (!fromHead || !head || fromHead === head) return false;
  const git = { repoRoot, timeout: 30_000 };
  const answer = async (args: string[]) => {
    const result = await runGitCommand(args, git);
    if (result.code !== 0 && (result.code !== 1 || args[0] !== "merge-base")) onUnread?.();
    return result;
  };
  const ancestor = await answer(["merge-base", "--is-ancestor", fromHead, head]);
  if (ancestor.code !== 0) return false;
  // The range must advance the merged base: a merge-base already reachable from fromHead means no new base content.
  const base = await answer(["merge-base", head, mainRef]);
  if (base.code !== 0) return false;
  const merged = await answer(["merge-base", "--is-ancestor", base.stdout.trim(), fromHead]);
  if (merged.code !== 1) return false;
  const nonMerges = await answer(["rev-list", "--no-merges", "--count", `${fromHead}..${head}`, `^${mainRef}`]);
  return nonMerges.code === 0 && nonMerges.stdout.trim() === "0";
}

/** Both gates discount a current base merge when the PR base is available. */
export async function countCapRounds(options: RoundQuery, { repoRoot, prBase, includeLiveCurrentHead = false, onUnread }: Counting & { prBase?: string | null; onUnread?: () => void }): Promise<number> {
  const { count, fromHead } = await completedRoundState(options, { repoRoot, includeLiveCurrentHead });
  if (!prBase) return count;
  const head = String(options.headSha).trim().toLowerCase();
  return await isBaseMergeRound({ fromHead, head, mainRef: `origin/${prBase}`, repoRoot, onUnread }) ? count - 1 : count;
}

/** Sorted fingerprints of the acted clusters of one round ledger: the act list's unit (capRoundActList), the only fingerprints the emitter binds a focus item to. */
export const actFingerprintSet = (log: Pick<RoundLog, "findings" | "headSha">) => capRoundActList(log.findings, log.headSha).map((a) => a.fingerprint).sort();

/** Old and unstamped ledgers keep their recorded history. */
export function effectiveRounds<T extends { roundCause?: unknown }>(closed: T[]): T[] {
  return closed.filter((log) => log.roundCause !== "base_refresh");
}

/** The act fingerprints of the latest closed round: the items a past-ceiling refusal names for the operator decision. */
export async function latestActFingerprints(options: RoundQuery, { repoRoot, includeLiveCurrentHead = false }: Counting) {
  const latest = (await readClosedPriorRoundLogs(options, { repoRoot, includeLiveCurrentHead, includeRetainedCurrentHead: true })).at(-1);
  return latest ? actFingerprintSet(latest) : [];
}

/**
 * Whether the head's latest ledger (live, or retained once the automatic retirement moved it) is a round of PR-body act items that read a PR body other than `bodySha256` (default: `options.prBody`'s digest; GATE-EXEC-BODY-ONLY-RERUN).
 * With a `config` (issue 3667) it also requires a body-reading angle in the head's gate context `resolvedAngles`, read from the writer's checkout tmp or the ledger tmp root; a missing or unreadable context, or a non-array `resolvedAngles`, gives false. A false after a context that exists but is unreadable also calls `onUnread`.
 */
export async function isBodyOnlyRerun(options: RoundQuery, { repoRoot, bodySha256 = prBodySha256(options.prBody), includeLiveCurrentHead = true, config = null, operatorClosed = new Set<string>(), onUnread }: Counting & { bodySha256?: string | null; config?: ConfigInput; operatorClosed?: Set<string>; onUnread?: () => void }): Promise<boolean> {
  if (typeof bodySha256 !== "string") return false;
  const head = String(options.headSha).trim().toLowerCase();
  const closed = await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead });
  const latest = closed.filter((log) => String(log.headSha).trim().toLowerCase().startsWith(head)).at(-1);
  if (!latest || bodyOnlySupersededDigest(latest, bodySha256, operatorClosed) === null) return false;
  if (config === null) return true;
  // The emitter retires only when a unit holds a body-reading angle (issue 3667); a missing or unreadable context keeps the earlier routing.
  // shortcut: reads the context's resolvedAngles, not the pending units after carry; upgrade if carried-only rounds matter.
  // The worktree-local live context wins: the writer keeps it under the tmp of the checkout it ran in, while the ledger is main-anchored, so probe every checkout's tmp and then the ledger tmp root.
  const contextPaths = [
    ...resolveLedgerCheckouts(repoRoot).map((root: string) => path.resolve(root, buildGateContextPath({ ...options, tmpRoot: options.tmpRoot || "tmp" }))),
    path.resolve(repoRoot, buildGateContextPath({ ...options, tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot) })),
  ];
  let unread = false;
  for (const contextPath of new Set(contextPaths)) {
    try {
      const { resolvedAngles } = JSON.parse(await readFile(contextPath, "utf8"));
      return Array.isArray(resolvedAngles) && resolvedAngles.some((angle: string) => readsPrBody(angle, config));
    } catch (error) {
      // Absent or unreadable at this root: try the next.
      // cast: fs and parse errors are Error objects; only a missing file carries ENOENT.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread = true;
    }
  }
  if (unread) onUnread?.();
  return false;
}

/**
 * The act refs of a ledger's open act items, as the fixer act list yields them: clusters reduce as judge-pass.mjs does (the stamped grouping only when
 * every finding is stamped, else clusterFindings), dedupeActListByCluster keeps one finding per cluster, and a repeated
 * fingerprint gets a numeric suffix from its second occurrence. Returns a Map from each open act finding (every cluster member) to its cluster's ref.
 */
function capRoundActSet(findings: Finding[] | undefined, headSha: string) {
  const all = Array.isArray(findings) ? findings : [];
  const clusters: { memberIndices?: number[] }[] = all.every((f) => Number.isInteger(f?.clusterId)) ? clustersFromStampedIds(all) : clusterFindings(all, { headSha }).clusters;
  const act: Finding[] = all.filter(isFixerActItem);
  const kept: Finding[] = dedupeActListByCluster(act, clusters, all);
  const counts = new Map<string, number>();
  const refs = kept.map((f) => { const fp: string = fingerprintFinding(f), n = (counts.get(fp) ?? 0) + 1; counts.set(fp, n); return n > 1 ? `${fp}#${n}` : fp; });
  return { all, clusters, act, kept, refs };
}

function capRoundActRefs(findings: Finding[] | undefined, headSha: string) {
  const { all, clusters, act, refs } = capRoundActSet(findings, headSha);
  // kept follows first appearance of each cluster in act order; unresolvable membership stays one entry per finding.
  const clusterOf = new Map<Finding, number>();
  clusters.forEach((c, ci) => c.memberIndices?.forEach((m) => clusterOf.set(all[m]!, ci)));
  const slotOfCluster = new Map<number, number>();
  const out = new Map<Finding, string | undefined>();
  let slot = 0;
  for (const f of act) {
    const ci = clusterOf.get(f);
    if (ci === undefined) { out.set(f, refs[slot++]); continue; }
    if (!slotOfCluster.has(ci)) slotOfCluster.set(ci, slot++);
    out.set(f, refs[slotOfCluster.get(ci)!]);
  }
  return out;
}

/**
 * The cap round's open act list in the fixer act-list shape: one entry per acted cluster, its `ref` the same cluster ref capRoundActRefs yields.
 * Remediation scope fields are left out: there is no fixer plan or coverage record.
 */
export function capRoundActList(findings: Finding[] | undefined, headSha: string) {
  const { kept, refs } = capRoundActSet(findings, headSha);
  return kept.map((f, i) => ({
    ref: refs[i], fingerprint: fingerprintFinding(f), judgeDisposition: "act", angle: f.angle, severity: f.severity, summary: f.judgeTitle ?? f.summary,
    judgeRationale: f.judgeRationale, file: resolveFindingFile(f) ?? undefined, line: f.line,
    ...(f.remedyKind ? { remedyKind: f.remedyKind } : {}),
  }));
}

/**
 * A clean cap round (ADR 0250): the ledger verdict is `clean` and it holds no open act ref. `capClosed` residue (a past-cap judge defer or reject) does not make a round unclean.
 */
export const isCleanCapRound = (capRound?: { log?: RoundLog & { verdict?: unknown } } | null): boolean => capRound?.log?.verdict === "clean" && capRoundActRefs(capRound.log.findings, capRound.log.headSha).size === 0;

/**
 * List the durable gate-findings-log heads for THIS gate at a head DIFFERENT
 * from the current one. A prior-round log is the deterministic signal that this
 * is not the gate's first round — independent of whether the driver passed
 * `--prev-head`, so a driver cannot evade the carry-forward step by omitting the
 * flag (the exact defect GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED prevents). Only draft_gate / pre_approval_gate
 * need the resolver plan: a standalone review carries through the plan of the context builder (ADR 2149), so the caller guards this to
 * those gates. The result also holds blocked and unfinished rounds; the current
 * head is a re-gate only when one of these heads has a closed prior round.
 *
 * FAIL-CLOSED on the scan: ENOENT (the findings-log directory does not exist)
 * genuinely means "no prior round" and returns the empty set. Any OTHER readdir
 * error (EACCES, ENOTDIR, …) is NOT proof of a first round — this is an
 * enforcement chokepoint, so it rethrows rather than fail-open to "not a re-gate"
 * and silently skipping the guard.
 * @returns {Promise<Set<string>>} lowercased full SHAs of prior findings-logs
 */
export async function listPriorFindingsLogHeads({ repo, pr, gate, headSha, tmpRoot }: RoundQuery & { tmpRoot: string }): Promise<Set<string>> {
  const dir = path.dirname(buildLogPath({ repo, pr, gate, headSha, tmpRoot }));
  const want = String(headSha).trim().toLowerCase();
  const prefix = `${gate}-`;
  const heads = new Set<string>();
  const cutoff = await latestQuarantineMs({ repo, pr, gate, tmpRoot });
  let entries;
  try {
    entries = (await readdir(dir)).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return heads;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".json")) continue;
    // A retained `<gate>-<sha>.round-<n>.json` counts too: a stop after a retirement leaves only that copy.
    const sha = entry.slice(prefix.length, -".json".length).replace(/\.round-\d+$/, "").toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(sha) || sha === want) continue;
    // Do NOT trust the filename alone: a stale or arbitrary `<gate>-<sha>.json`
    // in this directory must not count as a real prior round (that would let a
    // fabricated carry-forward marker naming a bogus prevHead satisfy the guard).
    // Require the file to be a genuine keyed findings-log whose OWN recorded
    // headSha matches the filename before counting it. A non-ENOENT read error
    // rethrows (fail-closed, like the readdir above); a missing/malformed/
    // identity-mismatched file is simply not a valid prior round and is skipped.
    let log;
    try {
      log = JSON.parse(await readSealed(path.join(dir, entry)));
      // A log written at or before the latest quarantine of this PR+gate no longer counts
      // (GATE-EXEC-FINDINGS-LOG-QUARANTINE): fail-safe, more review, never less.
      if (cutoff !== null && logWrittenMs(log, (await stat(path.join(dir, entry))).mtimeMs) <= cutoff) continue;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code && code !== "ENOENT") throw err;
      continue;
    }
    // Validate the FULL ledger identity, not just headSha===filename: a foreign
    // or mislabeled findings-log whose recorded repo/pr/gate belongs to another
    // ledger must not count as a prior round for THIS invocation (its head could
    // otherwise satisfy a marker's prevHead membership check). A field that is
    // present must match; an absent field is tolerated (older ledger shape), and
    // the directory itself already segregates by repo/pr.
    if (!log || typeof log !== "object") continue;
    const recordedHead = typeof log.headSha === "string" ? log.headSha.trim().toLowerCase() : null;
    const recordedGate = typeof log.gate === "string" ? log.gate.trim() : null;
    const recordedRepo = typeof log.repo === "string" ? log.repo.trim().toLowerCase() : null;
    const recordedPr = log.pr;
    const identityOk = recordedHead === sha
      && (recordedGate === null || recordedGate === gate)
      && (recordedRepo === null || recordedRepo === String(repo).trim().toLowerCase())
      && (recordedPr === undefined || recordedPr === null || String(recordedPr) === String(pr));
    if (identityOk) heads.add(sha);
  }
  return heads;
}
