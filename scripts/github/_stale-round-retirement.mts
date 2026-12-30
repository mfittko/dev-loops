import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { shellQuote } from "@dev-loops/core/cli/primitives";
import { baseAngleName, listOpenActItems, validateAngleResult } from "@dev-loops/core/loop/gate-fanin";
import { isDeltaBodyItem } from "@dev-loops/core/loop/fixer-disposition";
import { claimRetainedRound, nextRetainedPath, readSealed } from "./_gate-artifact-seal.mts";
import { readEmitPlan, retireGateRound } from "./retire-gate-round.mts";
import { CHECKPOINT_SENTINEL_PREFIX } from "./verify-fresh-review-context.mts";
import { gateScopePrefix } from "./_gate-names.mts";
import { sanitizeScopeSegment } from "./_dispatch-units.mts";
import { HUMAN_SPEC_DECISION_OUTCOME } from "@dev-loops/core/loop/spec-authority";
import { buildGateArtifactPath, buildGateFaninLedgerPath, buildGateReviewsDir, buildLogPath } from "./_gate-artifact-paths.mts";

// Only a missing path is absent. Any other error (EACCES, ENOTDIR, EIO) could hide a verdict or a live round, so it propagates and the caller fails closed.
/** One emitted reviewer unit of a round. */
interface RoundUnit { scope: string; angles: string[] }
interface RoundKey { repo: string; pr: number | string; gate: string; headSha: unknown; tmpRoot: string }
/** The fields of a retire-gate-round result that this module reads. */
type RetireOutcome = { noop?: boolean; retirementDir?: string; retired?: unknown; sentinels?: unknown; dispatchPromptRecords?: unknown[]; findingsDirRetired?: unknown };
type Retire = (args: Record<string, unknown>) => Promise<RetireOutcome>;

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
export async function isFinishedArtifact({ file, sentinelFile, wantHead, sameAngle }: { file: string; sentinelFile: string; wantHead: string; sameAngle: (parsedAngle: string) => boolean }) {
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
const shortDigest = (digest: unknown) =>String(digest).replace(/^sha256:/, "").slice(0, 12);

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
 * Retire the undispatched or finished round of one gate at one head, through retire-gate-round's logic, so a rebuilt
 * context or a re-emission mints a fresh round (GATE-EXEC-ROUND-RETIREMENT). A round with a posted verdict (a findings
 * log at that head) is never retired, except a round whose open act items are all `remedyKind: pr_body` and whose PR body digest changed (issue 3604): it retires through the scoped body-reading retirement when the caller passes a non-empty `bodyReadingUnits` list and `currentPrBodySha256`; it also retires each of the caller's `units` that holds an angle of an open PR-body act item. A whole-round call (`wholeRound`) also retires such a round without a `bodyReadingUnits` list and reruns every unit, and retires a posted round whose recorded spec digest differs from the loaded digests. Any other posted round gets a refusal with a `recovery` field. So does a round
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

const angleKey = (angle: unknown) =>baseAngleName(String(angle)).toLowerCase();

/**
 * `{ priorBody, itemAngles }` of a posted ledger whose round is superseded by a PR-body edit (issue 3604): the ledger has at least one open act item,
 * every one a PR-body item, and its `prBodySha256` is a digest that differs from `currentPrBodySha256`. `itemAngles` are the angle keys of those items. Null otherwise, and for an unreadable ledger, so every other case keeps the refusal.
 */
async function readBodyOnlySuperseded(ledgerPath: string, currentPrBodySha256: string | null) {
  try {
    const log = JSON.parse(await readSealed(ledgerPath));
    const priorBody = bodyOnlySupersededDigest(log, currentPrBodySha256);
    return priorBody === null ? null : { priorBody, itemAngles: listOpenActItems(log.findings).map((item) => angleKey(item.angle)) };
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

/** The {@link readBodyOnlySuperseded} condition over a parsed ledger. The context writer, the detector and the retirement all read the condition here. */
export function bodyOnlySupersededDigest(log: any, currentPrBodySha256: unknown): string | null {
  if (!/^[0-9a-f]{64}$/.test(String(currentPrBodySha256)) || !/^[0-9a-f]{64}$/.test(String(log?.prBodySha256)) || log.prBodySha256 === currentPrBodySha256) return null;
  const open = listOpenActItems(log.findings);
  return open.length > 0 && open.every(isDeltaBodyItem) ? log.prBodySha256 : null;
}

type StaleRoundArgs = RoundKey & {
  verdictRoots?: string[]; findingsTmpRoot?: string; recordsTmpRoot?: string; liveOnly?: boolean;
  currentSpecDigest?: string | null; otherSpecDigests?: string[]; specDecisionOnly?: boolean; currentPrBodySha256?: string | null;
  bodyReadingUnits?: RoundUnit[] | null; units?: RoundUnit[]; wholeRound?: boolean;
};

// `otherSpecDigests` are further digests the spec source could have; the stop needs the pinned digest to differ from all of them and from `currentSpecDigest`.
async function retireStaleRoundProbed({ repo, pr, gate, headSha, tmpRoot, verdictRoots = [tmpRoot], findingsTmpRoot = tmpRoot, recordsTmpRoot = tmpRoot, liveOnly = false, currentSpecDigest = null, otherSpecDigests = [], specDecisionOnly = false, currentPrBodySha256 = null, bodyReadingUnits = null, units = [], wholeRound = false }: StaleRoundArgs) {
  const head = String(headSha).trim().toLowerCase();
  if (!FULL_SHA_RE.test(head)) return { retiredRound: null };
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
      const superseded = wholeRound || (Array.isArray(bodyReadingUnits) && bodyReadingUnits.length > 0) ? await readBodyOnlySuperseded(marker, currentPrBodySha256) : null;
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
  // The ledger moves first: a crash after it leaves a round with no live ledger, which the next rebuild retires as an ordinary stale round that reruns every unit (GATE-EXEC-BODY-ONLY-RERUN).
  for (const { marker } of [...supersededBodies, ...supersededSpecs]) await claimRetainedRound(marker, await nextRetainedPath(marker));
  const reason = supersededBodies.length > 0
    ? `automatic: GATE-EXEC-BODY-ONLY-RERUN, every open act item is a PR-body item and the PR body changed (prBodySha256 ${shortDigest(supersededBodies[0].priorBody)} to ${shortDigest(currentPrBodySha256)}); the ledger is kept as a retained round`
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
  // cast (each call below): retire-gate-round types neither its arguments nor its result yet, and each call passes the keys it reads.
  // cast (`as unknown as Retire`): the command has no option types yet; its slice adds them.
  if (await exists(tmpRoot)) {
    result = await (retireGateRound as unknown as Retire)({// the findings dir may live under another root than the sentinels
      gate, headSha: head, tmpRoot, repo, pr, reason, ...findingsOpt, ...scopedOpt,
    });
    // The dispatch records follow --tmp-root, so a distinct records root retires them in a second audited move.
    if (distinctRecords) recordsResult = await (retireGateRound as unknown as Retire)({ gate, headSha: head, tmpRoot: recordsTmpRoot, reason, noFindingsArtifacts: true, ...scopedOpt });
  } else if (distinctRecords || hasFindings) {
    // The sentinel root is missing, so it holds no sentinels and retireGateRound would refuse it; retire the records and findings through the roots that hold them.
    result = await (retireGateRound as unknown as Retire)({ gate, headSha: head, tmpRoot: distinctRecords ? recordsTmpRoot : findingsTmpRoot, repo, pr, reason, ...findingsOpt, ...scopedOpt });
  }
  if (result.noop && !recordsResult) return { retiredRound: null, bodyOnlyScopes };
  const base = result.noop ? recordsResult! : result; // cast: a noop `result` reaches this line only with a `recordsResult`.
  // cast (the two `!` below): a result that moved a round carries its retirement directory and record list.
  return { bodyOnlyScopes, retiredRound: { retirementDir: path.resolve(base.retirementDir!), retired: result.retired, sentinels: result.sentinels, dispatchPromptRecords: [...result.dispatchPromptRecords!,...(recordsResult?.dispatchPromptRecords ?? [])], findingsDirRetired: result.findingsDirRetired } };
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
      const outputRef = plan?.workOrder?.outputRefs?.find((ref: unknown) =>path.basename(String(ref)) === "spec-authority-verdict.json");
      if (typeof pinnedDigest !== "string" || specDigests.includes(pinnedDigest) || typeof outputRef !== "string") continue;
      const verdict = JSON.parse(await readFile(outputRef, "utf8"));
      if (verdict.decisions.some((d: any) =>d?.outcome === HUMAN_SPEC_DECISION_OUTCOME)) return { pinnedDigest };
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
      file: path.join(findingsDir, `${sanitizeScopeSegment(angle)}.json`), sentinelFile: path.join(tmpRoot, name), wantHead: head, sameAngle: (a: string) =>sanitizeScopeSegment(a) === sanitizeScopeSegment(angle),
    })))).every(Boolean));
    if (!finished) unfinished.push(name);
  }
  return unfinished;
}
