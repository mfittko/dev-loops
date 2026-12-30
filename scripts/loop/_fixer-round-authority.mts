/**
 * Fixer emitter round authority: whether the round of an act list still has a fixer.
 * It decides blocked_without_findings, the cap-round count (a base-only merge after the cap round is not a round), the cap-round ledger read,
 * the round_cap_reached brakes and the low_floor refusal. Every fact comes through the injected `io` readers; the module reads no git, GitHub or file.
 */
import { BLOCKED_BY_OPERATOR_STEPS, normalizeSeverity, pastCapBlockers } from "@dev-loops/core/loop/gate-fanin";
import { decideCapRound } from "@dev-loops/core/loop/review-round-cap";
import { WorkOrderRefusal } from "../github/_work-order-protocol.mts";
import { closureFromHeadOf } from "../github/_gate-round-cap.mts";
import { Refusal } from "./_fixer-admission.mts";

type CapRound = { round: number; cap: number };
/** The injected readers; see `decideFixerRoundAuthority`. */
interface RoundReaders {
  ledgerPath(head: string): string;
  ledgerFileExists(file: string): boolean;
  rawLedgerExists(head: string): boolean;
  carryOriginHead(): Promise<string | null | undefined>;
  baseMergeCapHead(): Promise<string | null | undefined>;
  readVerdictMarkers(head: string): Promise<any>;
  readBaseRefName(): Promise<string | null | undefined>;
  maxReviewRounds(): number;
  countCapRounds(query: { head: string; readPrBase?: () => Promise<string | null | undefined> }): Promise<number>;
  resolveDraftRoundCap(query: { head: string; prBase?: string | null; readPrBase?: () => Promise<string | null> }): Promise<CapRound & { lowFixCapped?: unknown }>;
  readClosedPriorRoundLogs(options: { onUnreadable: () => void }): Promise<any[]>;
  isBaseOnlyMergeSince(query: { fromHead: string; baseRefName: string }): Promise<boolean>;
  readFindingsLedger(file: string, errorFactory: (message: string) => Error): Promise<{ findings: any[] }>;
  missingCapLedgerRefusal(probeHead: string): Promise<string | undefined>;
}

/** The cap-round ledger findings at ledgerFile: a missing ledger skips only the round being posted (io.missingCapLedgerRefusal decides), an unreadable one fails closed. */
async function readCapRoundLedger(ledgerFile: string, probeHead: string, gate: string, io: RoundReaders): Promise<any[]> {
  if (!io.ledgerFileExists(ledgerFile)) {
    const refusal = await io.missingCapLedgerRefusal(probeHead);
    if (refusal !== undefined) throw new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-ROUND-CAP): the ${gate} findings log ${ledgerFile} does not exist${refusal}; failing closed at the cap round`);
    return [];
  }
  return (await io.readFindingsLedger(ledgerFile, (m: string) => new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-ROUND-CAP): ${m}; failing closed at the cap round`))).findings;
}

/**
 * Readers: `ledgerPath(head)`,`ledgerFileExists(file)`, `rawLedgerExists(head)` (the ledger path built from the raw tmp root), `carryOriginHead()`, `baseMergeCapHead()`, `readVerdictMarkers(head)`, `readBaseRefName()`,
 * `maxReviewRounds()`, `countCapRounds({ head, readPrBase })`, `resolveDraftRoundCap({ head, prBase, readPrBase })` (-> { lowFixCapped, round, cap }; `readPrBase` is read after the repo root resolves),
 * `readClosedPriorRoundLogs({ onUnreadable })`, `isBaseOnlyMergeSince({ fromHead, baseRefName })`,
 * `readFindingsLedger(file, errorFactory)` (the ledger's { findings }) and `missingCapLedgerRefusal(probeHead)` (undefined when the head is the round being posted, else the refusal suffix).
 * The cap-round ledger findings come from one read: a missing ledger skips only the round being posted, an unreadable one fails closed with round_cap_reached.
 * Returns { capRoundHead }: the head whose ledger and posted verdict the act list belongs to.
 */
export async function decideFixerRoundAuthority({ gate, headSha, guardFile, guardParsed, ciActFile, lowNitOnly, actSeverities, operatorFocusRaw }: { gate: string; headSha: string; guardFile?: string | null; guardParsed: any[]; ciActFile?: unknown; lowNitOnly?: boolean; actSeverities: string[]; operatorFocusRaw?: any }, io: RoundReaders) {
  let capRoundHead = headSha;
  if ((gate === "pre_approval_gate" || gate === "draft_gate") && guardFile) {
    // A posted blocked verdict whose causes hold no findings entry has no fix round, except a --ci-file order that also carries --act-list-file and is blocked by ci alone; each cause names its next step from BLOCKED_BY_OPERATOR_STEPS.
    // A ledger-less head carries the origin head's round and verdict (the carry seam), so both reads follow the origin head.
    const guardHead = (!io.ledgerFileExists(io.ledgerPath(headSha)) && (await io.carryOriginHead() || await io.baseMergeCapHead())) || headSha;
    capRoundHead = guardHead; // the posted-verdict probe of the emitter reads the cap-round head, not the ledgerless merged head
    // A failed read fails open only for an --act-list-file source, whose verdict_not_posted check reads the same markers; a --ci-file source has no such check, so it refuses.
    const blockedBy: string[] = (await io.readVerdictMarkers(guardHead).catch((error: any) => {
      // cast: the Refusal class of the admission module types no optional argument yet.
      if (ciActFile) throw new (Refusal as unknown as new (message: string, code: string) => Error)(`verdict_not_posted: could not read the PR's posted ${gate} verdicts at ${guardHead} (${error?.message ?? error}); the blocked_without_findings check needs them, so re-run once the read succeeds`, "verdict_not_posted");
      return null;
    }))?.[gate]?.blockedBy;
    // A --ci-file order after a verdict blocked only by ci is the ci_red fixer route that the ci step names (ADR 4119), so it is admitted.
    const ciRedRoute = Boolean(ciActFile) && blockedBy?.length === 1 && blockedBy[0] === "ci";
    if (blockedBy?.length > 0 && !blockedBy.includes("findings") && !ciRedRoute) {
      // RECOVERY-COMMAND-REQUIRED: the merge approval of a size_budget cause is the operator's step, so it carries the `operator: ` marker.
      const steps = blockedBy.map((cause) => `${cause === "size_budget" ? "operator: " : ""}${BLOCKED_BY_OPERATOR_STEPS[cause as keyof typeof BLOCKED_BY_OPERATOR_STEPS]}`).join("; "); // cast: the marker parser keeps known causes only, and the test above excludes `findings`.
      throw new WorkOrderRefusal("blocked_without_findings", `blocked_without_findings (GATE-COMMENT-BLOCKED-BY): the posted ${gate} verdict is blocked by ${blockedBy.join(", ")} with no findings; no fixer order follows it. Next step: ${steps}`, false, steps);
    }
    // The act list of a round past the cap reaches the fixer; an item of the security floor, or any item of a round past the ceiling, needs an operator focus decision by fingerprint.
    const preCap = io.maxReviewRounds();
    // The PR base (a gh read) is read only when the raw count reaches the cap, where base-only merges can lower it.
    let preRounds = preCap > 0 ? await io.countCapRounds({ head: guardHead }) : 0;
    if (preCap > 0 && preRounds >= preCap) preRounds = await io.countCapRounds({ head: guardHead, readPrBase: io.readBaseRefName });
    // One ledger read at guardHead (pre_approval_gate from its cap round on, draft_gate at its scoped round; the draft cap round reads its ledger below): ledger-only blockers (a judge-deferred or judge-rejected high, a failOpen closed finding) never ride the act list, yet the poster composes blocked from them.
    // A missing ledger skips only the round being posted (as on draft_gate); an unreadable one fails closed.
    let ledgerFindings: any[] = [];
    if (preCap > 0 && (gate === "pre_approval_gate" ? preRounds >= preCap : preRounds > preCap)) {
      ledgerFindings = await readCapRoundLedger(io.ledgerPath(guardHead), guardHead, gate, io);
    }
    // At the pre_approval_gate cap round the cap-round blocker set stops the fixer; draft_gate checks its cap round below.
    if (gate === "pre_approval_gate" && preCap > 0 && preRounds === preCap) {
      const blockers = pastCapBlockers([...ledgerFindings, ...guardParsed], { round: preRounds, cap: preCap });
      if (blockers.length > 0) throw new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-SOFT-CAP): the ${gate} cap round (cap ${preCap}) composes blocked (${blockers.map((b) => b.item).join("; ")}); the verdict is blocked and no fixer order follows it`);
    }
    if (preCap > 0 && preRounds > preCap) {
      // The scoped ledger's findings that are no act item (a judge-rejected high) have no focus decision to clear them: the poster composes blocked from them.
      const blockers = pastCapBlockers(ledgerFindings.filter((f) => f.judgeDisposition !== "act"), { round: preCap, cap: preCap });
      if (blockers.length > 0) throw new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-SOFT-CAP): the ${gate} scoped ledger past the cap (cap ${preCap}) composes blocked (${blockers.map((b) => b.item).join("; ")}); the verdict is blocked and no fixer order follows it`);
      // Rounds cap+1 and cap+2 reach the fixer with no focus file, except an act item of the security floor; the act list of a round past cap+2 needs a decision for each item.
      const decided = new Set((operatorFocusRaw?.items ?? []).filter((item: any) => item.decision !== undefined).map((item: any) => item.fingerprint));
      // The act list keeps one finding per cluster, so a security high behind a non-security representative is read from the ledger's act members of the same cluster.
      const isFloorItem = (f: any) => pastCapBlockers([f], { round: preRounds, cap: preCap }).length > 0;
      const needsDecision = (f: any) => decideCapRound({ round: preRounds, cap: preCap }).reason === "round_cap_reached" || isFloorItem(f)
        || (Number.isInteger(f.clusterId) && ledgerFindings.some((l) => l.clusterId === f.clusterId && l.judgeDisposition === "act" && isFloorItem(l)));
      const undecided = guardParsed.filter((f) => needsDecision(f) && !decided.has(f.fingerprint)).map((f) => `${f.fingerprint} ${JSON.stringify(f.summary)}`);
      if (undecided.length > 0) throw new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-CAP-BRAKES): act list ${guardFile} belongs to a ${gate} round past the cap (${preCap}) whose items go to the operator (a security high, or any item past round ${preCap + 2}). Pass --operator-focus-file with an item holding a decision for each fingerprint: ${undecided.join("; ")}`);
    }
  }
  if (guardFile && (gate === "draft_gate" || lowNitOnly)) {
    // A ledger-less head counts the current round provisionally: the block below reads a base-only merge of the cap round as round cap+1.
    const roundBase = io.ledgerFileExists(io.ledgerPath(headSha)) ? await io.readBaseRefName() : undefined;
    let { round, cap } = await io.resolveDraftRoundCap({ head: headSha, prBase: roundBase ?? null });
    // When the carry seam accepts, the act list belongs to the origin head's round, so the round and cap are counted there, not one round late at the ledger-less head.
    let seamCounted = false; // the round is already counted at the origin head, so the base-only rewrite below must not reinterpret it
    if (gate === "draft_gate" && !io.ledgerFileExists(io.ledgerPath(headSha)) && await io.carryOriginHead()) {
      ({ round, cap } = await io.resolveDraftRoundCap({ head: await io.carryOriginHead() as string, /* cast: tested on the line above */readPrBase: async () => await io.readBaseRefName() ?? null }));
      seamCounted = true;
    }
    // A base-only merge after the cap round neither counts as a round nor consumes the closure round. The head with no ledger of its own,
    // whose changes since the cap-round head are merges of the PR base with an unchanged PR-own patch, is still the cap round: the cap-round ledger and posted verdict are read at the cap-round head.
    if (!seamCounted && cap > 0 && round === cap + 1 && !io.rawLedgerExists(headSha)) {
      try {
        let unreadable = 0;
        const fromHead = closureFromHeadOf(await io.readClosedPriorRoundLogs({ onUnreadable: () => { unreadable += 1; } }));
        // An unreadable ledger counts toward the cap but is dropped above, so the cap-round authority could be an earlier round: fail closed.
        if (unreadable > 0) throw new Error("unreadable prior ledger");
        const baseRefName = await io.readBaseRefName();
        const baseOnly = typeof baseRefName === "string" && Boolean(baseRefName) && Boolean(fromHead) && fromHead !== headSha
          && await io.isBaseOnlyMergeSince({ fromHead, baseRefName });
        if (baseOnly) {
          round = cap;
          capRoundHead = fromHead;
        }
      } catch { /* an unreadable cap-round head or base fails closed: the cap refusal above stands */ }
    }
    // At the cap round the current-head round can still compose blocked (a failOpen or high closed finding naming a human decision): no fixer order follows a blocked verdict. An unreadable ledger fails closed.
    if (cap > 0 && round === cap) {
      // A head with no ledger of its own reads the origin head's ledger (the act list's round) when the carry seam accepts that head.
      let ledgerFile = io.ledgerPath(capRoundHead);
      if (!io.ledgerFileExists(ledgerFile)) { const origin = await io.carryOriginHead(); if (origin) ledgerFile = io.ledgerPath(origin); }
      // A missing ledger skips the refusal only for the round being posted; a posted blocked verdict has its ledger, so ledger-only blockers still apply.
      const ledgerFindings = await readCapRoundLedger(ledgerFile, capRoundHead, gate, io);
      const blockers = pastCapBlockers([...ledgerFindings, ...guardParsed], { round, cap });
      if (blockers.length > 0) {
        throw new WorkOrderRefusal("round_cap_reached", `round_cap_reached (GATE-EXEC-SOFT-CAP): the cap round (cap ${cap}) composes blocked (${blockers.map((b) => b.item).join("; ")}); the verdict is blocked and no fixer order follows it`);
      }
    }
    // ADR 4083: a low reaches the fixer in every round; only an all-nit list is refused outside draft round 1 (pre_approval_gate counts round 0).
    if (lowNitOnly && actSeverities.length > 0 && actSeverities.every((s) => normalizeSeverity(s) === "nit") && round !== 1) {
      throw new WorkOrderRefusal("low_floor", `low_floor (GATE-EXEC-LOW-ROUND-FLOOR): act list ${guardFile} holds only nit items outside draft_gate round 1; nit findings no longer reach the fixer`);
    }
  }
  return { capRoundHead };
}
