// The cap rule of one gate round: the cap decision, the operator grant and the recovery texts.
// The writer imports this module; this module never imports the writer.
import path from "node:path";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { isOpenActItem, isPastRoundCap, listOpenActItems, resolveFindingFile } from "@dev-loops/core/loop/gate-fanin";
import { FOCUS_FILE_SPENT_TEXT, OPERATOR_FOCUS_COMMANDS, ROUND_CAP_ONCE_RULE, decideCapRound, describeCapStop, describeGrantExit, isFocusFileSpent, isOperatorClearRound } from "@dev-loops/core/loop/review-round-cap";
import { readRoundGrant } from "@dev-loops/core/github/ask-merge-approval";
import { GATES } from "@dev-loops/core/loop/gates";
import { mapGateToConfigKey } from "./_gate-artifact-paths.mts";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { actFingerprintSet, completedRoundState, countCapRounds, countCompletedRounds, isBodyOnlyRerun, isStampedRerun, latestActFingerprints, listPriorActItems, readClosedPriorRoundLogs, readRoundBase, readWithLiveRound, type Counting, type RoundLog, type RoundQuery } from "./_gate-rounds.mts";
import { closedFingerprints, readOperatorFocusFile } from "../loop/_operator-focus.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { runGitCommand } from "../lib/git-delta.mts";

type FocusFileOption = { operatorFocusFile?: string };
type CapQuery = RoundQuery & FocusFileOption;
type GrantQuery = Pick<RoundQuery, "repo" | "pr" | "gate" | "headSha">;
type Grant = { granted: boolean; keyProblem: string | null; facts: GrantQuery & { round: number } };

/**
 * Round-cap state of the round being posted (GATE-EXEC-ROUND-CAP). This resolves the draft_gate cap only, so any
 * other gate is never past it; the pre_approval_gate cap lives in countCapRounds and decideCapRound (GATE-EXEC-CAP-BRAKES). One resolver for the judge pass, the ledger writer and the fixer emitter.
 * The round is a {@link countCapRounds} count, so a base-merge-forced round never counts. The PR base is `prBase`, else the base the head's gate-context artifact (under `contextTmpRoot`) recorded; with neither it refuses when a merge commit lies between the latest round and this head or the merge probe fails (an unknown head, a shallow clone, a timeout); `prBase: null` keeps the raw count.
 * @returns {Promise<{ pastCap: boolean, round: number, cap: number, lowFixCapped: boolean }>}
 */
export async function resolveDraftRoundCap(options: RoundQuery, { repoRoot, includeLiveCurrentHead = false, prBase, contextTmpRoot }: Counting & { prBase?: string | null; contextTmpRoot?: string }) {
  // GATE-EXEC-LOW-ROUND-FLOOR: a low defer floors at reject from round 2 on; pastCap only stops that floor and rejects an all-nit act. The pre_approval_gate round count is countCapRounds, not this resolver.
  if (options.gate !== "draft_gate") return { pastCap: false, round: 0, cap: 0, lowFixCapped: options.gate === "pre_approval_gate" };
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const cap = resolveGateConfig(config, GATES.draft_gate.settingsKey).maxReviewRounds;
  const base = prBase === undefined ? await readRoundBase(options, { repoRoot, contextTmpRoot }) : prBase;
  // Closed rounds already carry their cause. Only the current head needs git.
  let round;
  if (base === undefined) {
    const { count, fromHead: from } = await completedRoundState(options, { repoRoot, includeLiveCurrentHead });
    round = count;
    const head = String(options.headSha).trim().toLowerCase();
    const unresolved = (why: string) => new Error(`round_cap_base_unresolved: no gate-context artifact under --context-tmp-root, the ledger tmp root or the checkout tmp records the PR base, so a base-merge-forced round cannot be told from a real one${why}; pass --context-tmp-root (the tmp root that holds this head's gate-context artifact) (GATE-EXEC-ROUND-CAP).`);
    if (from && from !== head) {
      // Only exit 0 with empty stdout rules a merge out; a nonzero exit, a spawn error or a timeout (an unknown head, a shallow clone) is unresolved.
      const git = runGitCommand;
      const merges = await git(["rev-list", "--merges", "--max-count=1", `${from}..${head}`], { repoRoot, timeout: 30_000 }).catch((error) => ({ code: null, stdout: "", stderr: String(error?.message ?? error) }));
      if (merges.code !== 0) throw unresolved(` (the merge probe ${from}..${head} failed: ${String(merges.stderr ?? "").trim() || `exit ${merges.code}`}; fetch the missing commit)`);
      if (merges.stdout.trim().length > 0) throw unresolved("");
    }
  } else {
    round = await countCapRounds(options, { repoRoot, prBase: base, includeLiveCurrentHead });
  }
  const pastCap = isPastRoundCap(round, cap);
  // A low defer floors at reject from round 2 on (ADR 0339); pastCap only stops that floor and rejects an all-nit act.
  return { pastCap, round, cap, lowFixCapped: false };
}

export const CAP_STOP_RECOVERY = "stop: report_blocked with blockedOn operator_decision; the operator raises gates.<draft|preApproval>.maxReviewRounds (0 disables the ceiling) or retires the PR route (GATE-EXEC-CAP-BRAKES)";

/** The one closure-round fromHead derivation: the head of the latest closed ledger; throws when it is not a non-blank string. */
export function closureFromHeadOf(closed: readonly { headSha?: unknown }[]) {
  const last = closed.at(-1)?.headSha;
  if (typeof last !== "string" || last.trim().length === 0) {
    throw Object.assign(new Error("closure round reached but the latest closed prior round's head cannot be recovered (no closed round of this gate at another head is readable)"), {
      closureHeadUnrecoverable: true,
      recovery: CAP_STOP_RECOVERY,
    });
  }
  return last.trim().toLowerCase();
}

/**
 * The one past-cap closure round (GATE-EXEC-ROUND-CAP, GATE-EXEC-CAP-BRAKES): a round of `options.gate` whose cap-round count is cap+1 or cap+2.
 * Returns null for any other round; otherwise the head of the latest closed prior round (the fix delta starts there) and the prior act items to verify.
 */
export async function resolveClosureRound(options: RoundQuery, { repoRoot, cap, round }: { repoRoot: string; cap: number; round?: number }) {
  if (!(cap > 0)) return null;
  const count = round ?? await countCapRounds(options, { repoRoot });
  if (decideCapRound({ round: count, cap }).action !== "scoped_final_round") return null;
  const closed = await readClosedPriorRoundLogs(options, { repoRoot });
  // No readable closed round at another head and at least one at the current head: no fix delta to scope, so the round runs in full.
  if (closed.length === 0 && (await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead: true })).length > 0) return null;
  return { fromHead: closureFromHeadOf(closed), priorActItems: await listPriorActItems(options, { repoRoot }) };
}

// The direct emitter command covers a merged head with no ledger of its own, where gate coordination can name no fixer step.
export const emptyClosureDeltaRecovery = ({ repo, pr, gate, headSha, closureRound }: GrantQuery & { closureRound: { fromHead: string } }) =>
  `rerun loop gate-coordination --repo ${repo} --pr ${pr} to route the act items of ${closureRound.fromHead} to the fixer; if it names no fixer step, run dev-loops-run scripts/loop/emit-fixer-work-order.mjs --harness <claude|pi|codex> --phase full --repo ${repo} --pr ${pr} --gate ${gate} --head-sha ${headSha} --act-list-file <judge-pass --out of the ${closureRound.fromHead} round>; or operator: close them with --operator-focus-file <path> (GATE-EXEC-CAP-BRAKES)`;

/** The fingerprints the operator deferred or rejected in `options.operatorFocusFile`. */
export const readOperatorClosed = async (options: FocusFileOption, repoRoot: string) => closedFingerprints(await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined));

/** Whether the direct operator focus file (`options.operatorFocusFile`) holds an operator focus decision for each act fingerprint `last` of the latest closed round. An issued fixer plan decides nothing. */
export async function operatorDecidedLatestRound(options: FocusFileOption, { repoRoot, last }: { repoRoot: string; last: string[] }) {
  const focus = await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined) as { items?: { decision?: unknown; fingerprint?: string }[] } | null | undefined;
  const decided = new Set((focus?.items ?? []).filter((item) => item.decision !== undefined).map((item) => item.fingerprint));
  return last.length > 0 && last.every((fp) => decided.has(fp));
}

/**
 * GATE-EXEC-CAP-BRAKES: the one operator-clear predicate of the cap stops. Whether the direct operator focus file covers every act fingerprint of the latest of the closed `logs`.
 * The decision names the round's own act items by fingerprint; nothing else is read, so a rerun at the same head gives the same answer.
 */
export const operatorClearsCapStop = (options: FocusFileOption, { repoRoot, logs }: { repoRoot: string; logs: RoundLog[] }) => operatorDecidedLatestRound(options, { repoRoot, last: actFingerprintSet(logs.at(-1)!) });

/**
 * The grant facts of `round` (a countCapRounds value) of the gate and head in `options`, and whether the operator granted that round.
 * A grant binds repo, PR, gate, round and head, so a rerun at the same head reads it again and the next round or head does not.
 */
export function readOperatorRoundGrant(options: GrantQuery, { round, env = process.env }: { round: number; env?: NodeJS.ProcessEnv }): Grant {
  const facts = { gate: options.gate, round, repo: options.repo, pr: options.pr, headSha: String(options.headSha).trim().toLowerCase() };
  return { ...readRoundGrant(facts, env), facts };
}

/** The `recovery` of a `round_cap_reached` refusal past the ceiling: the open act fingerprints of the latest closed round, the commands that take the operator focus file, and (with `grant`) the grant question filled with every fact. */
export function roundCapRecovery(fingerprints: string[], focusFileSpent = false, grant: Grant | null = null) {
  const stop = "stop: report_blocked with blockedOn operator_decision (round_cap_reached)";
  const items = `the open act fingerprints of the latest closed round are ${fingerprints.join(", ") || "none recorded"}`;
  const focusFileCleared = !focusFileSpent && fingerprints.length > 0;
  const filled = grant ? ` ${describeGrantExit({ ...grant.facts, keyProblem: grant.keyProblem, focusFile: focusFileCleared })}` : "";
  if (!focusFileCleared) {
    return `${stop}; ${FOCUS_FILE_SPENT_TEXT}; ${items}. Commands accepting --operator-focus-file: ${OPERATOR_FOCUS_COMMANDS} (GATE-EXEC-CAP-BRAKES)${filled}`;
  }
  return `${stop}; ${items}; the operator passes --operator-focus-file <path> to ${OPERATOR_FOCUS_COMMANDS}; ${ROUND_CAP_ONCE_RULE} (GATE-EXEC-CAP-BRAKES)${filled}`;
}

/** Appends the grant and keyless exits of `grant` to the recovery of an unrecoverable closure head, next to the config key. */
function addGrantExit(error: unknown, grant: Grant) {
  const stop = error as { closureHeadUnrecoverable?: boolean; recovery?: string } | undefined;
  if (stop?.closureHeadUnrecoverable) stop.recovery = `${stop.recovery} ${describeGrantExit({ ...grant.facts, keyProblem: grant.keyProblem })}`;
  return error;
}

function closureFromHeadOrGrantExit(closed: RoundLog[], grant: Grant) {
  try {
    return closureFromHeadOf(closed);
  } catch (error) {
    throw addGrantExit(error, grant);
  }
}

/**
 * The operator clear of the one round past the ceiling (GATE-EXEC-CAP-BRAKES). The latest closed round's act items count as cleared when the direct
 * operator focus file holds a decision for each fingerprint of a nonempty act list. `grant` is the ungranted grant read of this round.
 * Returns the scoped round input `{ fromHead, priorActItems }`, or null.
 */
async function resolveOperatorClearedRound(options: CapQuery, { repoRoot, includeLiveCurrentHead = false, grant }: Counting & { grant: Grant }) {
  const last = await latestActFingerprints(options, { repoRoot, includeLiveCurrentHead });
  if (!(await operatorDecidedLatestRound(options, { repoRoot, last }))) return null;
  // The latest completed review authorizes the rebuild. The delta still starts at the preceding distinct head.
  const closed = await readClosedPriorRoundLogs(options, { repoRoot });
  return { fromHead: closureFromHeadOrGrantExit(closed, grant), priorActItems: await listPriorActItems(options, { repoRoot }) };
}

/**
 * Whether `round` of a gate with cap `cap` is past the ceiling (cap+2) and not cleared by the operator (GATE-EXEC-CAP-BRAKES): the shared refusal
 * of the draft_gate poster and detector, so the scoped rounds cap+1 and cap+2 are never refused. A clear opens round cap+3 only. `round` is a {@link countCapRounds} count.
 */
export async function refusesPastScopedRound(options: CapQuery, { repoRoot, cap, round, includeLiveCurrentHead = false, bodySha256 = null, env = process.env }: Counting & { cap: number; round: number; bodySha256?: string | null; env?: NodeJS.ProcessEnv }) {
  // A poster passes the digest the rerun read: the retained round it superseded makes the post a body-only rerun, which is no cap round (GATE-EXEC-BODY-ONLY-RERUN).
  let bodyOnlyRerun = await isBodyOnlyRerun(options, { repoRoot, bodySha256, includeLiveCurrentHead });
  // The finished rerun of a mixed list: the poster reads no live ledger, so the stamp of the live ledger proves the rerun (never a later operator decision).
  if (!bodyOnlyRerun && !includeLiveCurrentHead) {
    const { logs, live } = await readWithLiveRound(options, repoRoot);
    bodyOnlyRerun = live !== -1 && isStampedRerun(logs, live);
  }
  const decision = decideCapRound({ round, cap, bodyOnlyRerun });
  if (decision.reason !== "round_cap_reached") return false;
  // The operator grant of exactly this round is checked before the cap+3 focus-file clear.
  const grant = readOperatorRoundGrant(options, { round, env });
  return !grant.granted && !(isOperatorClearRound(round, cap) && await resolveOperatorClearedRound(options, { repoRoot, includeLiveCurrentHead, grant }));
}

/**
 * The scoped final round of a draft_gate or pre_approval_gate (GATE-EXEC-CAP-BRAKES): the one cap decision of the context writer.
 * Returns `{ fromHead, priorActItems }` for the scoped round, null for a full round, and throws the policy reason (with a `recovery` stop route) when the round goes to the operator.
 */
export async function resolveScopedFinalRound(options: CapQuery, { repoRoot, prBase, config, env = process.env }: { repoRoot: string; prBase?: string | null; config: Parameters<typeof resolveGateConfig>[0]; env?: NodeJS.ProcessEnv }) {
  const cap = resolveGateConfig(config, mapGateToConfigKey(options.gate)).maxReviewRounds;
  if (!(cap > 0)) return null;
  const round = await countCapRounds(options, { repoRoot, prBase, includeLiveCurrentHead: true });
  // Issue 3604: the same-head rerun after a PR-body edit of a round of PR-body act items is no cap round and has no fix to budget.
  if (await isBodyOnlyRerun(options, { repoRoot, operatorClosed: await readOperatorClosed(options, repoRoot) })) return null;
  const decision = decideCapRound({ round, cap });
  if (decision.action === "operator") {
    // GATE-EXEC-CAP-BRAKES: a granted round past the ceiling is a full round, checked before the focus-file clear.
    const grant = readOperatorRoundGrant(options, { round, env });
    if (decision.reason === "round_cap_reached" && grant.granted) return null;
    // An operator clear of the latest round's act items opens exactly one more scoped round (round cap+3); a later round is refused again.
    const cleared = isOperatorClearRound(round, cap) ? await resolveOperatorClearedRound(options, { repoRoot, includeLiveCurrentHead: true, grant }) : null;
    if (cleared) return cleared;
    // The refusal names the open act items of the latest closed round, every command that takes the operator focus file and the grant question.
    const fingerprints = await latestActFingerprints(options, { repoRoot, includeLiveCurrentHead: true });
    const named = fingerprints.length > 0 ? ` Open act items: ${fingerprints.join(", ")}.` : "";
    throw Object.assign(new Error(`${describeCapStop(decision)}.${named} Report blocked with blockedOn operator_decision.`), { recovery: roundCapRecovery(fingerprints, isFocusFileSpent(round, cap), grant) });
  }
  if (decision.action !== "scoped_final_round") return null;
  try {
    return await resolveClosureRound(options, { repoRoot, cap, round });
  } catch (error) {
    if (!(error as { closureHeadUnrecoverable?: boolean } | undefined)?.closureHeadUnrecoverable) throw error;
    // Round cap+1 or cap+2 whose closure head cannot be recovered: a grant of this round runs it in full, else the refusal names the grant question next to the config key.
    const grant = readOperatorRoundGrant(options, { round, env });
    if (grant.granted) return null;
    throw addGrantExit(error, grant);
  }
}

/**
 * The cap round of a draft_gate (ADR 0208): the last closed ledger when the completed rounds reached the cap (the count includes a finished live ledger at the current head; an unfinished or in-rewrite ledger never counts) and
 * that ledger is `findings_present` or `clean` (ADR 0250: a clean cap round has no act ref; its `residue` holds only `capClosed` items). Returns `{ log, residue }` or null. `residue` is the cap round's act items and `capClosed` items as
 * `{ fingerprint, file, line, title, disposition }`, the input `pre_approval_gate` receives.
 * `onFailClosed()` is called, with no argument, for an unreadable or missing ledger. The ledger reader returns only clean and findings_present ledgers, so a blocked ledger never reaches it: it does not count toward the cap.
 * The candidate set is the closed prior rounds plus the retained rounds of the current head. A finished live ledger at the current head counts and can be the cap round
 * (a PR-body-only edit leaves the head unchanged), the same count the coordination detector uses (`includeLiveCurrentHead`).
 */
export async function resolveCapRound(options: Omit<RoundQuery, "gate">, { repoRoot, onFailClosed = () => {} }: { repoRoot: string; onFailClosed?: () => void }) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const cap = resolveGateConfig(config, GATES.draft_gate.settingsKey).maxReviewRounds ?? 0;
  const draft = { ...options, gate: "draft_gate" };
  // The findings ledger is main-anchored: never read it from a relocated --tmp-root.
  const ledger = { ...draft, tmpRoot: undefined };
  if (!(cap > 0) || await countCompletedRounds(ledger, { repoRoot, includeLiveCurrentHead: true }) - 1 < cap) return null;
  // An unreadable ledger counts toward the cap but readClosedPriorRoundLogs drops it, so the cap-round authority could be an earlier round: fail closed.
  let unreadable = 0;
  const picked = (await readClosedPriorRoundLogs(ledger, { repoRoot, includeLiveCurrentHead: true, includeRetainedCurrentHead: true, withPaths: true, onUnreadable: () => { unreadable += 1; } })).at(-1);
  const log = picked?.log;
  // The persisted severity verdict can read `clean` for judge-act mediums whose posted review composes findings_present: an open act item makes the round a cap round too.
  if (unreadable > 0 || !log) { onFailClosed(); return null; }
  if (log.verdict !== "findings_present" && log.verdict !== "clean" && listOpenActItems(log.findings).length === 0) { onFailClosed(); return null; }
  const residue = (Array.isArray(log.findings) ? log.findings : []).filter((f) => isOpenActItem(f) || f?.capClosed).map((f) => ({
    fingerprint: fingerprintFinding(f), file: resolveFindingFile(f) ?? null, line: Number.isInteger(f.line) ? f.line : null, title: f.judgeTitle ?? f.summary, disposition: isOpenActItem(f) ? "act" : "cap_closed",
  }));
  return { log, residue, ledgerPath: picked.ledgerPath, round: cap };
}
