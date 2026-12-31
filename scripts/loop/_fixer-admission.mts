/**
 * Fixer emitter admission rules: which sources and which act items reach the fixer.
 * The decisions take every fact through the injected `io` readers, so the module reads no git, GitHub or file.
 * The emitter calls them in rule order: admitFixerSources, then decideFixerRoundAuthority, then admitFixerItems.
 */
import { VALID_SEVERITIES, hasSeverityText, normalizeSeverity } from "@dev-loops/core/loop/gate-fanin";
import { isDeltaBodyItem, operatorFocusActItems } from "@dev-loops/core/loop/fixer-disposition";
import { WorkOrderRefusal } from "../github/_work-order-protocol.mts";
import { GATE_NAMES } from "../github/_gate-names.mts";
import { fingerprintFinding } from "../github/_gate-finding-text.mts";
import { collectFingerprints, parseFindingMarker } from "../github/_finding-markers.mts";
import { HUMAN_DECISION_RECOVERY } from "@dev-loops/core/loop/spec-authority";
import { OperatorFocusRefusal, UNBOUND_FOCUS_RECOVERY, bindOperatorFocusItems, closedFingerprints, type OperatorFocus } from "./_operator-focus.mts";

type Json = any; // parsed JSON: a CI result, act list, threads capture, round log or ledger finding
type LedgerIo = {
  ledgerPath(head: string): string;
  ledgerFileExists(file: string): boolean;
  carryOriginHead(): Promise<string | null | undefined>;
  readFindingsLedger(file: string, errorFactory: (message: string) => Error): Promise<{ findings: Json[] }>;
  readRoundLogs(): Promise<Json[]>;
};

export class Refusal extends Error {
  declare refusal?: string;
  declare recovery?: string;
  constructor(message: string, refusal?: string, recovery?: string) { super(message); if (refusal) this.refusal = refusal; if (recovery) this.recovery = recovery; }
}

export const CI_ACT_RETRY = "Re-run dev-loops-run scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <n> --head-sha <sha> --harness <claude|pi|codex> --phase full --ci-file <wait-pr-checks JSON> --act-list-file <judge-pass --out> --gate <gate> with valid inputs (issue 3420).";

/**
 * Shape checks of the CI and act-list sources, the act-item filter, the cluster severities and the low-or-nit-only flag.
 * `sourceParsed` is the parsed primary source; `actListFile` is already cleared when the act list rides a --ci-file source (`ciActFile`).
 * Readers: `checkSmokeOnlyRerun({ ci, next })` (the live CI run read, after the CI shape checks), `readCiActList()` (the parsed act list of a ci source)
 * and `pinCiActList(act)` (pins its copy, returns the required read).
 * Returns { guardFile, guardParsed, actSeverities, lowNitOnly, ciActRead, ciActParsed }.
 */
export async function admitFixerSources<A extends { parsed: Json }, R>(
  { ciFile, ciActFile, actListFile, gate, headSha, operatorFocusFile, sourceParsed }: { ciFile?: string; ciActFile?: string; actListFile?: string; gate?: string; headSha: string; operatorFocusFile?: string; sourceParsed: Json },
  io: { checkSmokeOnlyRerun(run: { ci: Json; next: string }): Promise<unknown>; readCiActList(): Promise<A>; pinCiActList(act: A): Promise<R> },
) {
  if (ciFile) {
    const ci = sourceParsed, next = "run scripts/github/wait-pr-checks.mjs on the PR head and pass its JSON";
    // The act-list retry names inputs only the combined --ci-file plus --act-list-file path has.
    const recover = (lead = next) => ciActFile ? `${next}, then ${CI_ACT_RETRY}` : `${lead}, then re-run dev-loops-run scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <n> --head-sha <sha> --harness <claude|pi|codex> --phase full --ci-file <that JSON>`;
    if (ci?.ok !== true || ci.status !== "failure" || ci.ciStatus !== "failure") throw new Refusal(`ci file ${ciFile} is not a red wait-pr-checks result (status ${JSON.stringify(ci?.status)}, ciStatus ${JSON.stringify(ci?.ciStatus)}); a green, pending or failed read has nothing to fix; ${next}`, undefined, ciActFile || ci?.ciStatus !== "success" ? recover() : "CI is green at this head: re-run gate coordination (detect-pr-gate-coordination-state.mjs); there is nothing to fix.");
    if (ci.headSha !== headSha) throw new Refusal(`ci file ${ciFile} is for headSha ${JSON.stringify(ci.headSha)}, not --head-sha ${headSha}; ${next}`, undefined, recover());
    if (!Array.isArray(ci.failedChecks) || ci.failedChecks.length === 0 || !ci.failedChecks.every((check: Json) => typeof check?.name === "string" && check.name.trim() !== "")) throw new Refusal(`ci file ${ciFile} has no non-empty failedChecks[].name; ${next}`, undefined, recover());
    await io.checkSmokeOnlyRerun({ ci, next });
  }
  const isActItem = (f: Json) => f?.judgeDisposition === "act" && (gate === "draft_gate" ? hasSeverityText(f) : typeof f.severity === "string" && VALID_SEVERITIES.has(f.severity)) && typeof f.summary === "string" && f.summary.trim() !== "";
  let ciActRead, ciActParsed;
  if (ciActFile) {
    const act = await io.readCiActList();
    // cast: an undefined gate is in no list, so it refuses here.
    if (!GATE_NAMES.includes(gate!) || !(Array.isArray(act.parsed) && act.parsed.length > 0 && act.parsed.every(isActItem))) throw new Refusal(`act list ${ciActFile} is not a non-empty judge-pass --out array of { judgeDisposition: "act", severity, summary } findings for --gate ${GATE_NAMES.join("|")}`, "invalid_act_list", "Pass the round's judge-pass --out file and its --gate.");
    ciActRead = await io.pinCiActList(act);
    ciActParsed = act.parsed;
  }
  const guardFile = actListFile ?? ciActFile, guardParsed = actListFile ? sourceParsed : ciActParsed;
  // An empty list is allowed with an operator focus file, whose item must then bind a round-ledger finding in admitFixerItems.
  if (actListFile && !(Array.isArray(sourceParsed) && (sourceParsed.length > 0 || operatorFocusFile) && sourceParsed.every(isActItem))) {
    throw new Refusal(`act list ${actListFile} is not a non-empty judge-pass --out array of { judgeDisposition: "act", severity, summary } findings`);
  }
  // A low act list reaches the fixer at every gate and round.
  // A nit-only list is fixable in draft round 1 only; any other round, and any gate without a round count, refuses it (the judge pass would have rejected it).
  // A deduped cluster carries every member severity in `clusterSeverities`; the guard reads those, not the representative's.
  const badCluster = guardFile ? guardParsed.find((f: Json) => f.clusterSeverities !== undefined && !(Array.isArray(f.clusterSeverities) && f.clusterSeverities.length > 0 && f.clusterSeverities.every((s: Json) => VALID_SEVERITIES.has(s)))) : undefined;
  if (badCluster) throw new WorkOrderRefusal("invalid_cluster_severities", `invalid_cluster_severities: act item ${JSON.stringify(badCluster.summary)} has clusterSeverities that is not a non-empty array of known severities; re-run judge-pass to regenerate the act list`);
  const actSeverities: Json[] = guardFile ? guardParsed.flatMap((f: Json) => (Array.isArray(f.clusterSeverities) && f.clusterSeverities.length > 0 ? f.clusterSeverities : [f.severity])) : [];
  // cast: isActItem admits only string severities, and each clusterSeverities member is checked against VALID_SEVERITIES.
  const lowNitOnly = actSeverities.every((s) => ["low", "nit"].includes(normalizeSeverity(s) as string));
  return { guardFile, guardParsed, actSeverities, lowNitOnly, ciActRead, ciActParsed };
}

/** True for a github-sourced `capture-review-threads --unresolved --bodies` capture of `repo`#`pr`. */
export function isThreadsCapture(parsed: Json, repo: string, pr: number | string) {
  const src = parsed?.source;
  return Boolean(parsed?.ok === true && src?.type === "github" && src.repo === repo && Number(src.pr) === Number(pr) && Array.isArray(parsed.threads)
    && parsed.threads.every((thread: Json) => Array.isArray(thread?.bodies) && thread.bodies.length > 0 && thread.bodies.every((b: Json) => typeof b === "string")));
}

/**
 * Fingerprints pending a human spec decision. The newest round log that names a fingerprint decides, across gates.
 * A mark stays open only while its log read the newest specDigest any log holds: another digest means the operator changed the spec.
 */
async function openPendingFingerprints(io: Pick<LedgerIo, "readRoundLogs">) {
  const at = (log: Json) => String(log.loggedAt ?? "");
  const logs = [...await io.readRoundLogs()].sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
  const current = logs.map((log) => log.specAuthority?.specDigest).filter(Boolean).at(-1);
  const pending = new Set();
  for (const log of logs) {
    const stale = log.specAuthority?.specDigest !== undefined && log.specAuthority.specDigest !== current;
    for (const f of Array.isArray(log.findings) ? log.findings : []) pending[f.pendingHumanDecision && !stale ? "add" : "delete"](fingerprintFinding(f));
  }
  return pending;
}

/**
 * The act items admitted to the fixer: the carried act list's round binding (stale_act_list), the fingerprint check, the binding of operator focus items,
 * and the empty-list, body-only, operator-focus-source, threads-shape and zero-thread refusals.
 * Readers: `ledgerPath(head)`, `ledgerFileExists(file)`, `carryOriginHead()`, `readFindingsLedger(file, errorFactory)` (the ledger's { findings }), `readRoundLogs()`
 * and `pinSourceCopy(fileName, { source, parsed })` (pins the focus-extended act list or the filtered threads, returns the source).
 * Returns { source, operatorFocus }.
 */
export async function admitFixerItems<S extends { parsed: Json }>(
  { repo, pr, gate, actListFile, ciActFile, threadsFile, source, ciActParsed, guardFile, guardParsed, capRoundHead, operatorFocusRaw }: { repo: string; pr: number | string; gate?: string; actListFile?: string; ciActFile?: string; threadsFile?: string; source: S | null; ciActParsed: Json; guardFile?: string; guardParsed: Json; capRoundHead: string; operatorFocusRaw: OperatorFocus | null },
  io: LedgerIo & { pinSourceCopy(fileName: string, pinned: { source: S; parsed: Json }): Promise<S> },
) {
  // A carried act list is bound to this head's round: its findings ledger must exist here (or at the carry origin), so an older-head or foreign list refuses.
  if (ciActFile) {
    const staleRecovery = "re-run judge-pass at the PR head, then re-run dev-loops-run scripts/loop/emit-fixer-work-order.mjs --repo <owner/name> --pr <n> --head-sha <sha> --harness <claude|pi|codex> --phase full --ci-file <wait-pr-checks JSON> --act-list-file <judge-pass --out> --gate <gate>";
    let ledgerFile = io.ledgerPath(capRoundHead);
    if (!io.ledgerFileExists(ledgerFile)) { const origin = await io.carryOriginHead(); if (origin) ledgerFile = io.ledgerPath(origin); }
    if (!io.ledgerFileExists(ledgerFile)) throw new Refusal(`stale_act_list: no ${gate} findings ledger exists for this head (${io.ledgerPath(capRoundHead)}); act list ${ciActFile} is not this head's round; ${staleRecovery}`, "stale_act_list", staleRecovery);
    // Existence alone does not bind the list to the round: every carried act item must be an act finding of that ledger.
    const { findings: roundFindings } = await io.readFindingsLedger(ledgerFile, (m) => new Refusal(`stale_act_list: ${m}; ${staleRecovery}`, "stale_act_list", staleRecovery));
    const roundRefs = new Set(roundFindings.filter((f) => f.judgeDisposition === "act").map(fingerprintFinding));
    const foreign = ciActParsed.find((f: Json) => !roundRefs.has(fingerprintFinding(f)));
    if (foreign) throw new Refusal(`stale_act_list: act item ${JSON.stringify(foreign.summary)} is not an act finding of the ${gate} findings ledger ${ledgerFile}; act list ${ciActFile} is not this head's round; ${staleRecovery}`, "stale_act_list", staleRecovery);
  }
  // Declines, site coverage and the fixed-act close match act items by fingerprint, so a missing or wrong one would miss its gate thread.
  const badFingerprint = guardFile ? guardParsed.find((f: Json) => f.fingerprint !== fingerprintFinding(f)) : undefined;
  if (badFingerprint) {
    throw new Refusal(`act list ${guardFile} has an act item (${JSON.stringify(badFingerprint.summary)}) whose fingerprint is ${badFingerprint.fingerprint === undefined ? "missing" : "not the canonical fingerprintFinding value"}; re-run judge-pass to regenerate it`);
  }
  // An operator focus item that names by fingerprint, with a decision, any finding of the act list's round ledger (any round, any judge disposition; at a cap round a cap-round blocker refuses round_cap_reached before this binding runs) binds, except a finding with an open pendingHumanDecision mark, which refuses human_decision_pending (SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT),
  // and the emitter adds that finding to the fixer act list (the operator decided to fix it in this PR); a defer or reject: decision closes the item and adds nothing. A fingerprint in no finding of that ledger still refuses at the binding below.
  if (actListFile && operatorFocusRaw?.items) {
    // cast, here and at each later `source!` or source object: the emitter reads a source for every act list and threads file.
    const listed = new Set(source!.parsed.map((item: Json) => item.fingerprint));
    const closed = closedFingerprints(operatorFocusRaw);
    const unlisted = operatorFocusRaw.items.filter((item) => item.fingerprint !== undefined && item.decision !== undefined && !closed.has(item.fingerprint) && !listed.has(item.fingerprint));
    let roundLedger = [];
    if (unlisted.length > 0) {
      let ledgerFile = io.ledgerPath(capRoundHead);
      if (!io.ledgerFileExists(ledgerFile)) { const origin = await io.carryOriginHead(); if (origin) ledgerFile = io.ledgerPath(origin); }
      const ledgerRecovery = "restore the round ledger (re-run judge-pass at the PR head), then re-run emit-fixer-work-order.mjs with the same --operator-focus-file";
      if (io.ledgerFileExists(ledgerFile)) roundLedger = (await io.readFindingsLedger(ledgerFile, (m) => new Refusal(`GATE-EXEC-OPERATOR-FOCUS: round ledger ${ledgerFile} is unreadable or malformed: ${m}`, "operator_focus_ledger_unreadable", ledgerRecovery))).findings;
    }
    const extra = unlisted.flatMap((item) => roundLedger.filter((f) => fingerprintFinding(f) === item.fingerprint).slice(0, 1).map((f) => ({ ...f, judgeDisposition: "act", fingerprint: item.fingerprint })));
    const open = extra.some((f) => f.pendingHumanDecision) ? await openPendingFingerprints(io) : null;
    // cast: `open` is null only when no item of `extra` has the mark.
    const held = extra.find((f) => f.pendingHumanDecision && open!.has(f.fingerprint));
    if (held) throw new Refusal(`SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT: operator focus item ${held.fingerprint} names a finding that is pending a human spec decision; it never reaches the fixer`, "human_decision_pending", HUMAN_DECISION_RECOVERY);
    if (extra.length > 0) source = await io.pinSourceCopy("act-list-focus.json", { source, parsed: [...source!.parsed, ...extra] } as { source: S; parsed: Json });
  }
  if (actListFile && source!.parsed.length === 0) throw new Refusal(`act list ${actListFile} is empty and no operator focus item bound a round-ledger finding (GATE-EXEC-OPERATOR-FOCUS): pass a non-empty judge-pass --out array of { judgeDisposition: "act", severity, summary } findings`, undefined, `${UNBOUND_FOCUS_RECOVERY} An empty act list has no fixer work: with no item left other than \`defer\` or \`reject:\` items (keep those), re-run gate coordination (detect-pr-gate-coordination-state.mjs).`);
  // An all-body act list has no fixer commit: its exit is the body-only converged post, so refuse before any work order is written.
  if (actListFile && source!.parsed.every(isDeltaBodyItem)) {
    const refs = source!.parsed.map((item: Json, i: number) => item?.ref ?? item?.fingerprint ?? `act-${i + 1}`).join(", ");
    throw new WorkOrderRefusal("delta_body_only_act_set", `delta_body_only_act_set: every act item is a PR-body item (remedyKind pr_body; items: ${refs}), so no fixer commit applies. Edit the PR body through scripts/github/edit-pr.mjs, then post the body-only converged verdict (upsert-checkpoint-verdict.mjs --converged-json with bodyOnly: true) at any draft_gate round (ADR 0332).`);
  }
  if (operatorFocusRaw?.items && !actListFile && !threadsFile) throw new OperatorFocusRefusal("GATE-EXEC-OPERATOR-FOCUS: operator focus items need an --act-list-file or --threads-file source");
  let boundFocus = operatorFocusRaw;
  // The only threads source is a bound capture-review-threads --unresolved --bodies file; a capture holds trusted unresolved threads only.
  if (threadsFile) {
    const { parsed } = source!;
    if (!isThreadsCapture(parsed, repo, pr)) {
      throw new Refusal(`threads file ${threadsFile} is not a github-sourced capture-review-threads --unresolved --bodies file for ${repo}#${pr}`, undefined, `dev-loops-run scripts/github/capture-review-threads.mjs --repo ${repo} --pr ${pr} --unresolved --bodies --output <path>`);
    }
    // The gate thread of a pending human decision stays open but is no fixer work.
    const pending = await openPendingFingerprints(io);
    const threads = parsed.threads.filter((thread: Json) => {
      const fps = new Set([parseFindingMarker(thread.bodies[0])?.fp]);
      collectFingerprints(thread.bodies[0], fps);
      return ![...fps].some((fp) => pending.has(fp));
    });
    if (threads.length < parsed.threads.length) {
      if (threads.length === 0 && !operatorFocusRaw?.round) throw new Refusal(`SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT: every unresolved thread of ${threadsFile} is pending a human spec decision; nothing was written`, "human_decision_pending", HUMAN_DECISION_RECOVERY);
      source = await io.pinSourceCopy("threads-decidable.json", { source, parsed: { ...parsed, threads } } as { source: S; parsed: Json });
    }
    // An item keyed by a thread id is an operator thread disposition that apply-thread-judge.mjs already applied, so the fixer drops it.
    if (operatorFocusRaw?.items) {
      const threadIds = new Set([...parsed.threads.map((thread: Json) => thread.threadId), ...(Array.isArray(parsed.declinedThreadIds) ? parsed.declinedThreadIds : [])]);
      const { items, ...rest } = operatorFocusRaw;
      const other = items.filter((item) => !threadIds.has(item.fingerprint));
      if (other.length > 0) throw new OperatorFocusRefusal("GATE-EXEC-OPERATOR-FOCUS: operator focus items bind by fingerprint on an --act-list-file source; a --threads-file source takes only a round and items that name its thread ids");
      boundFocus = Object.keys(rest).length > 0 ? rest : null;
    }
  }
  const operatorFocus = bindOperatorFocusItems(boundFocus, actListFile ? source!.parsed : undefined);
  // A zero-thread emission needs the operator focus round as its work; without one the order has nothing to fix.
  if (threadsFile && source!.parsed.threads.length === 0 && operatorFocusActItems(operatorFocus).length === 0) throw new Refusal(`--threads-file source with no unresolved thread needs an --operator-focus-file with a round: with neither there is nothing to fix; nothing was written`, undefined, "Pass --operator-focus-file with a round naming the work, or re-run gate coordination (detect-pr-gate-coordination-state.mjs) for the live state.");
  return { source, operatorFocus };
}
