// Fixer emitter round authority, decided in memory: every fact arrives through a fake reader that logs its call, no process starts and no repository is built.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { decideFixerRoundAuthority } from "../../scripts/loop/_fixer-round-authority.mjs";
import { Refusal } from "../../scripts/loop/_fixer-admission.mjs";
import { WorkOrderRefusal } from "../../scripts/github/_work-order-protocol.mjs";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-surface.mjs";

const HEAD = "a".repeat(40);
const ORIGIN = "d".repeat(40);
const CAP_HEAD = "c".repeat(40);
const lp = (head) => `L:${head}`;
const withFp = (item) => ({ ...item, fingerprint: fingerprintFinding(item) });
const BASE = { angle: "correctness", summary: "null deref", file: "src/a.mjs", line: 3, judgeDisposition: "act" };
const MEDIUM = withFp({ ...BASE, severity: "medium", judgeFix: "guard the deref" });
// The fingerprint covers the file and the summary only, so each item below carries its own summary.
const QUESTION = withFp({ ...BASE, severity: "question", summary: "why this shape", judgeFix: "ask" });
const HIGH_FIXED = withFp({ ...BASE, severity: "high", summary: "which api shape", judgeFix: "guard the deref" });
const HIGH_BARE = withFp({ ...BASE, severity: "high", summary: "bare high" });
const ledgerOnly = (over) => ({ ...BASE, severity: "high", summary: "ledger-only high", judgeDisposition: "reject", judgeRationale: "decided", ...over });

const catches = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error("expected a rejection"); };
const decisions = (...items) => ({ items: items.map((fingerprint) => ({ fingerprint, decision: "Fix it in this PR" })) });
const inOrder = (ev, wanted) => {
  let at = -1;
  for (const want of wanted) {
    const next = ev.findIndex((e, i) => i > at && e === want);
    assert.notEqual(next, -1, `${want} is missing or out of order in ${JSON.stringify(ev)}`);
    at = next;
  }
};

// A reader set that logs each call. `rounds` is one count or [raw, base-adjusted]; `resolve(a)` answers resolveDraftRoundCap; `ledgers` and `ledgerErrors` key by ledger path.
function makeIo(o = {}) {
  const ev = [];
  const files = new Set(o.files ?? [lp(HEAD)]);
  const cap = "cap" in o ? o.cap : 2;
  const io = {
    ev,
    ledgerPath: lp,
    ledgerFileExists: (file) => { ev.push(`exists ${file}`); return files.has(file); },
    rawLedgerExists: (head) => { ev.push(`raw ${head}`); return (o.raw ?? [...files].map((f) => f.slice(2))).includes(head); },
    carryOriginHead: async () => { ev.push("carry"); return o.carry ?? null; },
    baseMergeCapHead: async () => { ev.push("baseMerge"); return o.baseMerge ?? null; },
    readVerdictMarkers: async (head) => { ev.push(`markers ${head}`); if (o.markersError) throw new Error(o.markersError); return o.markers ?? {}; },
    readBaseRefName: async () => { ev.push("base"); return "baseRef" in o ? o.baseRef : "main"; },
    maxReviewRounds: () => cap,
    countCapRounds: async (a) => {
      ev.push(`count ${a.head}${a.readPrBase ? " withBase" : ""}`);
      if (a.readPrBase) await a.readPrBase();
      return Array.isArray(o.rounds) ? o.rounds[a.readPrBase ? 1 : 0] : (o.rounds ?? 1);
    },
    resolveDraftRoundCap: async (a) => {
      ev.push(`resolve ${a.head} ${a.readPrBase ? "lazyBase" : `prBase=${a.prBase}`}`);
      if (a.readPrBase) await a.readPrBase();
      return o.resolve ? o.resolve(a) : { lowFixCapped: false, round: o.round ?? 1, cap: cap ?? 0 };
    },
    readClosedPriorRoundLogs: async ({ onUnreadable } = {}) => { ev.push(onUnreadable ? "closed onUnreadable" : "closed"); if (o.unreadable) onUnreadable?.(); return o.closed ?? []; },
    effectiveRounds: async (closed, prBase) => { ev.push(`effective ${prBase}`); if (o.effectiveError) throw new Error("unreadable round"); return o.effective ?? closed; },
    isBaseOnlyMergeSince: async (a) => { ev.push(`baseOnly ${a.fromHead} ${a.baseRefName}`); return o.baseOnly ?? false; },
    readFindingsLedger: async (file, errorFactory) => {
      ev.push(`read ${file}`);
      if (o.ledgerErrors?.[file]) throw errorFactory(o.ledgerErrors[file]);
      return { findings: o.ledgers?.[file] ?? [] };
    },
    missingCapLedgerRefusal: async (probeHead) => { ev.push(`missing ${probeHead}`); return o.missing; },
  };
  return io;
}
const args = (o = {}) => ({ gate: "draft_gate", headSha: HEAD, guardFile: "act.json", guardParsed: [MEDIUM], ciActFile: undefined, lowNitOnly: false, actSeverities: ["medium"], operatorFocusRaw: null, ...o });
const SOFT_CAP_ROUND = (cap, items) => `round_cap_reached (GATE-EXEC-SOFT-CAP): the cap round (cap ${cap}) composes blocked (${items}); the verdict is blocked and no fixer order follows it`;
const SOFT_CAP_GATE = (gate, cap, items) => `round_cap_reached (GATE-EXEC-SOFT-CAP): the ${gate} cap round (cap ${cap}) composes blocked (${items}); the verdict is blocked and no fixer order follows it`;
const SCOPED = (gate, cap, items) => `round_cap_reached (GATE-EXEC-SOFT-CAP): the ${gate} scoped ledger past the cap (cap ${cap}) composes blocked (${items}); the verdict is blocked and no fixer order follows it`;
const BRAKES = (gate, cap, undecided) => `round_cap_reached (GATE-EXEC-CAP-BRAKES): act list act.json belongs to a ${gate} round past the cap (${cap}) whose items go to the operator (a security high, or any item past round ${cap + 2}). Pass --operator-focus-file with an item holding a decision for each fingerprint: ${undecided}`;
const SECURITY_HIGH = withFp({ ...BASE, angle: "threat-model", severity: "high", summary: "forged approval", judgeFix: "verify the signer" });
const undecidedOf = (...acts) => acts.map((f) => `${f.fingerprint} ${JSON.stringify(f.summary)}`).join("; ");

// No guard

test("a call with no act-list file, or a gate other than draft_gate and pre_approval_gate, reads nothing and keeps the head", async () => {
  const none = makeIo();
  assert.deepEqual(await decideFixerRoundAuthority(args({ guardFile: undefined, guardParsed: undefined }), none), { capRoundHead: HEAD });
  assert.deepEqual(none.ev, []);
  const other = makeIo();
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "other_gate" }), other), { capRoundHead: HEAD });
  assert.deepEqual(other.ev, []);
});

// blocked_without_findings (GATE-COMMENT-BLOCKED-BY)

test("a posted verdict blocked with no findings cause refuses blocked_without_findings and names the operator step of each cause", async () => {
  const cases = [
    ["pre_approval_gate", ["unticked_checkboxes", "ci"], "tick the verified PR-body checkboxes; wait for CI"],
    ["draft_gate", ["size_budget", "ci"], "approve the merge at this head for a size escalate (MERGE-ASK-APPROVAL), or fix the size evidence for a size block; wait for CI"],
  ];
  for (const [gate, blockedBy, steps] of cases) {
    const io = makeIo({ markers: { [gate]: { blockedBy } } });
    const error = await catches(decideFixerRoundAuthority(args({ gate }), io));
    assert.ok(error instanceof WorkOrderRefusal);
    assert.equal(error.refusal, "blocked_without_findings");
    assert.equal(error.message, `blocked_without_findings (GATE-COMMENT-BLOCKED-BY): the posted ${gate} verdict is blocked by ${blockedBy.join(", ")} with no findings; no fixer order follows it. Operator step: ${steps}`);
    assert.ok(!io.ev.some((e) => e.startsWith("count")), "the refusal comes before any round count");
  }
});

test("a posted verdict blocked by findings, blocked by nothing or posted for another gate passes", async () => {
  for (const markers of [{ draft_gate: { blockedBy: ["findings", "ci"] } }, { draft_gate: { blockedBy: [] } }, { draft_gate: {} }, {}, { pre_approval_gate: { blockedBy: ["ci"] } }]) {
    assert.deepEqual(await decideFixerRoundAuthority(args(), makeIo({ markers, cap: 0 })), { capRoundHead: HEAD }, JSON.stringify(markers));
  }
});

test("an unreadable verdict read fails open for an act-list source and refuses verdict_not_posted for a ci source", async () => {
  const open = makeIo({ markersError: "rate limited", cap: 0 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ ciActFile: undefined }), open), { capRoundHead: HEAD });
  const closed = makeIo({ markersError: "rate limited", cap: 0 });
  const error = await catches(decideFixerRoundAuthority(args({ ciActFile: "act.json" }), closed));
  assert.ok(error instanceof Refusal);
  assert.equal(error.refusal, "verdict_not_posted");
  assert.equal(error.recovery, undefined);
  assert.equal(error.message, `verdict_not_posted: could not read the PR's posted draft_gate verdicts at ${HEAD} (rate limited); the blocked_without_findings check needs them, so re-run once the read succeeds`);
});

// The guard head: the ledger-less carry and base-merge seams

test("a head with its own ledger reads the verdict at the head and asks neither seam", async () => {
  const io = makeIo({ carry: ORIGIN, baseMerge: CAP_HEAD, cap: 0 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "pre_approval_gate" }), io), { capRoundHead: HEAD });
  assert.deepEqual(io.ev, [`exists ${lp(HEAD)}`, `markers ${HEAD}`]);
});

test("a ledger-less head follows the carry origin first and the base-merge cap head second, for the verdict read and the returned head", async () => {
  const viaCarry = makeIo({ files: [], carry: ORIGIN, baseMerge: CAP_HEAD, cap: 0 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "pre_approval_gate" }), viaCarry), { capRoundHead: ORIGIN });
  assert.deepEqual(viaCarry.ev, [`exists ${lp(HEAD)}`, "carry", `markers ${ORIGIN}`]);
  const viaMerge = makeIo({ files: [], baseMerge: CAP_HEAD, cap: 0 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "pre_approval_gate" }), viaMerge), { capRoundHead: CAP_HEAD });
  assert.deepEqual(viaMerge.ev, [`exists ${lp(HEAD)}`, "carry", "baseMerge", `markers ${CAP_HEAD}`]);
  const neither = makeIo({ files: [], cap: 0 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "pre_approval_gate" }), neither), { capRoundHead: HEAD });
});

test("a ledger-less pre_approval_gate head under an accepted carry seam is counted at the carry origin head, under a cap above 0", async () => {
  const io = makeIo({ files: [], carry: ORIGIN, rounds: 1, cap: 2 });
  assert.deepEqual(await decideFixerRoundAuthority(args(PRE), io), { capRoundHead: ORIGIN });
  assert.ok(io.ev.includes(`count ${ORIGIN}`) && !io.ev.includes(`count ${HEAD}`));
});

test("a blocked verdict is read at the carry origin head of a ledger-less head", async () => {
  const io = makeIo({ files: [], carry: ORIGIN, markers: { draft_gate: { blockedBy: ["ci"] } } });
  const error = await catches(decideFixerRoundAuthority(args(), io));
  assert.equal(error.refusal, "blocked_without_findings");
  assert.ok(io.ev.includes(`markers ${ORIGIN}`) && !io.ev.includes(`markers ${HEAD}`));
});

// pre_approval_gate: the cap brakes (GATE-EXEC-SOFT-CAP, GATE-EXEC-CAP-BRAKES)

const PRE = { gate: "pre_approval_gate" };

test("pre_approval_gate below the cap round counts the rounds once, reads no ledger and passes", async () => {
  const io = makeIo({ rounds: 1 });
  assert.deepEqual(await decideFixerRoundAuthority(args(PRE), io), { capRoundHead: HEAD });
  assert.deepEqual(io.ev, [`exists ${lp(HEAD)}`, `markers ${HEAD}`, `count ${HEAD}`]);
});

test("a cap of zero counts no round and reads no ledger", async () => {
  const io = makeIo({ cap: 0, rounds: 9 });
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [HIGH_BARE] }), io), { capRoundHead: HEAD });
  assert.ok(!io.ev.some((e) => e.startsWith("count") || e.startsWith("read")));
});

test("the raw round count reaching the cap is counted again with the PR base read after it", async () => {
  const io = makeIo({ rounds: [2, 1] });
  assert.deepEqual(await decideFixerRoundAuthority(args(PRE), io), { capRoundHead: HEAD });
  inOrder(io.ev, [`count ${HEAD}`, `count ${HEAD} withBase`, "base"]);
  assert.ok(!io.ev.some((e) => e.startsWith("read")), "the base-adjusted count falls below the cap, so no ledger is read");
});

test("pre_approval_gate at the cap round reaches the fixer with a medium or question act item and an empty or act-only ledger", async () => {
  for (const [findings, parsed] of [[[], [MEDIUM]], [[{ ...MEDIUM }], [MEDIUM, QUESTION]], [[], [HIGH_FIXED]]]) {
    const io = makeIo({ rounds: 2, ledgers: { [lp(HEAD)]: findings } });
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: parsed }), io), { capRoundHead: HEAD });
    inOrder(io.ev, [`count ${HEAD} withBase`, `read ${lp(HEAD)}`]);
  }
});

test("pre_approval_gate at the cap round reaches the fixer with a high act item, with or without a judgeFix, a security high included", async () => {
  for (const item of [HIGH_BARE, HIGH_FIXED, SECURITY_HIGH]) {
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [item] }), makeIo({ rounds: 2 })), { capRoundHead: HEAD }, item.summary);
  }
});

test("pre_approval_gate at the cap round refuses a ledger-only high the judge deferred or rejected, and a failOpen finding", async () => {
  for (const [closed, label] of [[ledgerOnly({ judgeDisposition: "defer" }), "[high] ledger-only high (severity_disagreement)"], [ledgerOnly({ judgeDisposition: "reject" }), "[high] ledger-only high (severity_disagreement)"],
    [ledgerOnly({ severity: "low", summary: "fail open", failOpen: true }), "[low] fail open (severity_disagreement)"]]) {
    const io = makeIo({ rounds: 2, ledgers: { [lp(HEAD)]: [{ ...MEDIUM }, closed] } });
    const error = await catches(decideFixerRoundAuthority(args(PRE), io));
    assert.equal(error.refusal, "round_cap_reached");
    assert.equal(error.message, SOFT_CAP_GATE("pre_approval_gate", 2, label));
  }
});

test("pre_approval_gate scoped rounds cap+1 and cap+2 reach the fixer with no focus file, except a security high, which needs a decision by fingerprint", async () => {
  for (const rounds of [3, 4]) {
    const io = makeIo({ rounds });
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, HIGH_BARE, QUESTION] }), io), { capRoundHead: HEAD }, `round ${rounds}`);
    inOrder(io.ev, [`count ${HEAD} withBase`, `read ${lp(HEAD)}`]);
    const error = await catches(decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, SECURITY_HIGH] }), makeIo({ rounds })));
    assert.equal(error.refusal, "round_cap_reached");
    assert.equal(error.message, BRAKES("pre_approval_gate", 2, undecidedOf(SECURITY_HIGH)));
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, SECURITY_HIGH], operatorFocusRaw: decisions(SECURITY_HIGH.fingerprint) }), makeIo({ rounds })), { capRoundHead: HEAD });
  }
});

test("a security high behind a non-security representative of its cluster needs a decision past the cap, as the representative alone would not", async () => {
  // The act list keeps the first member of a cluster (holistic high); its threat-model sibling is read from the ledger at the same clusterId.
  const representative = withFp({ ...BASE, angle: "holistic", severity: "high", summary: "shared defect", judgeFix: "fix it", clusterId: 3 });
  const sibling = { ...BASE, angle: "threat-model", severity: "high", summary: "shared defect, security view", judgeFix: "fix it", clusterId: 3 };
  const unrelated = { ...BASE, angle: "threat-model", severity: "high", summary: "other cluster", judgeFix: "fix it", clusterId: 4 };
  for (const rounds of [3, 4]) {
    const ledgers = { [lp(HEAD)]: [representative, sibling] };
    const error = await catches(decideFixerRoundAuthority(args({ ...PRE, guardParsed: [representative] }), makeIo({ rounds, ledgers })));
    assert.equal(error.refusal, "round_cap_reached");
    assert.equal(error.message, BRAKES("pre_approval_gate", 2, undecidedOf(representative)));
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [representative], operatorFocusRaw: decisions(representative.fingerprint) }), makeIo({ rounds, ledgers })), { capRoundHead: HEAD });
    // A security high of another cluster leaves the representative with the fixer.
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [representative] }), makeIo({ rounds, ledgers: { [lp(HEAD)]: [representative, unrelated] } })), { capRoundHead: HEAD });
  }
});

test("pre_approval_gate past the ceiling sends every act item to the operator and names each undecided fingerprint", async () => {
  const io = makeIo({ rounds: 5 });
  const error = await catches(decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, HIGH_BARE] }), io));
  assert.equal(error.refusal, "round_cap_reached");
  assert.equal(error.message, BRAKES("pre_approval_gate", 2, undecidedOf(MEDIUM, HIGH_BARE)));
  // Past the cap the cap-round blocker set no longer applies: the high act item meets the focus rule, not the soft cap.
  assert.ok(!error.message.includes("GATE-EXEC-SOFT-CAP"));
  inOrder(io.ev, [`count ${HEAD} withBase`, `read ${lp(HEAD)}`]);
});

test("pre_approval_gate past the ceiling passes only when a decision names each act item by fingerprint", async () => {
  const wrong = await catches(decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: decisions("0".repeat(16)) }), makeIo({ rounds: 5 })));
  assert.equal(wrong.refusal, "round_cap_reached");
  assert.match(wrong.message, /GATE-EXEC-CAP-BRAKES/);
  const noDecision = await catches(decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: { items: [{ fingerprint: MEDIUM.fingerprint }] } }), makeIo({ rounds: 5 })));
  assert.match(noDecision.message, /GATE-EXEC-CAP-BRAKES/);
  const partial = await catches(decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, QUESTION], operatorFocusRaw: decisions(MEDIUM.fingerprint) }), makeIo({ rounds: 5 })));
  assert.equal(partial.message, BRAKES("pre_approval_gate", 2, undecidedOf(QUESTION)));
  const roundOnly = await catches(decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: { round: "note" } }), makeIo({ rounds: 5 })));
  assert.match(roundOnly.message, /GATE-EXEC-CAP-BRAKES/);
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM, QUESTION], operatorFocusRaw: decisions(MEDIUM.fingerprint, QUESTION.fingerprint) }), makeIo({ rounds: 5 })), { capRoundHead: HEAD });
  // A defer or reject: decision is a decision too.
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: { items: [{ fingerprint: MEDIUM.fingerprint, decision: "defer" }] } }), makeIo({ rounds: 5 })), { capRoundHead: HEAD });
});

test("pre_approval_gate past the cap round refuses a ledger-only blocker that no focus decision clears, and ignores a ledger act item", async () => {
  const io = () => makeIo({ rounds: 3, ledgers: { [lp(HEAD)]: [{ ...MEDIUM }, ledgerOnly({ judgeDisposition: "reject" })] } });
  const error = await catches(decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: decisions(MEDIUM.fingerprint) }), io()));
  assert.equal(error.message, SCOPED("pre_approval_gate", 2, "[high] ledger-only high (severity_disagreement)"));
  const actHigh = makeIo({ rounds: 3, ledgers: { [lp(HEAD)]: [{ ...HIGH_BARE }] } });
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, operatorFocusRaw: decisions(MEDIUM.fingerprint) }), actHigh), { capRoundHead: HEAD }, "a ledger act item is not a ledger-only blocker");
});

test("pre_approval_gate at or past the cap with a lowered base-adjusted count follows the adjusted count", async () => {
  const io = makeIo({ rounds: [3, 2], ledgers: { [lp(HEAD)]: [] } });
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...PRE, guardParsed: [MEDIUM] }), io), { capRoundHead: HEAD }, "round 3 lowered to the cap round needs no focus decision");
});

// draft_gate: the scoped round past the cap read in the first block

const DRAFT_ROUND = (round, over = {}) => ({ round, resolve: () => ({ lowFixCapped: false, round, cap: 2 }), ...over });

test("draft_gate scoped rounds reach the fixer with no focus file, and a round past the ceiling reads the scoped ledger in the first block and needs a decision per act item", async () => {
  for (const round of [3, 4]) {
    assert.deepEqual(await decideFixerRoundAuthority(args(), makeIo({ rounds: round, ...DRAFT_ROUND(round) })), { capRoundHead: HEAD }, `round ${round}`);
  }
  const io = makeIo({ rounds: 5, ...DRAFT_ROUND(5) });
  const error = await catches(decideFixerRoundAuthority(args(), io));
  assert.equal(error.message, BRAKES("draft_gate", 2, undecidedOf(MEDIUM)));
  inOrder(io.ev, [`count ${HEAD} withBase`, `read ${lp(HEAD)}`]);
  const wrong = await catches(decideFixerRoundAuthority(args({ operatorFocusRaw: decisions("0".repeat(16)) }), makeIo({ rounds: 5, ...DRAFT_ROUND(5) })));
  assert.equal(wrong.message, error.message, "a decision on another fingerprint keeps the cap refusal");
  const decided = makeIo({ rounds: 5, ...DRAFT_ROUND(5) });
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), decided), { capRoundHead: HEAD });
});

test("draft_gate scoped round refuses a ledger-only high even with an operator focus decision, and passes once the ledger drops it", async () => {
  const ledgers = { [lp(HEAD)]: [{ ...MEDIUM }, ledgerOnly({ judgeDisposition: "reject" })] };
  const error = await catches(decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), makeIo({ rounds: 3, ...DRAFT_ROUND(3), ledgers })));
  assert.equal(error.message, SCOPED("draft_gate", 2, "[high] ledger-only high (severity_disagreement)"));
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), makeIo({ rounds: 3, ...DRAFT_ROUND(3), ledgers: { [lp(HEAD)]: [{ ...MEDIUM }] } })), { capRoundHead: HEAD });
});

test("draft_gate at the cap round reads no ledger in the first block", async () => {
  const io = makeIo({ rounds: 2, ...DRAFT_ROUND(1) });
  await decideFixerRoundAuthority(args(), io);
  assert.ok(!io.ev.some((e) => e.startsWith("read")));
});

// The cap-round blocker check of the second block (GATE-EXEC-ROUND-CAP)

const CAP_ROUND = DRAFT_ROUND(2);

test("draft_gate at the cap round emits for a medium act item with a judgeFix, a question and a high with a judgeFix", async () => {
  for (const parsed of [[MEDIUM], [QUESTION], [HIGH_FIXED], [MEDIUM, QUESTION]]) {
    const io = makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: parsed.map((f) => ({ ...f })) } });
    assert.deepEqual(await decideFixerRoundAuthority(args({ guardParsed: parsed }), io), { capRoundHead: HEAD });
  }
});

test("a cap-round act item of any severity text except an unjudged high without a fix reaches the fixer", async () => {
  for (const severity of ["critical", "HIGH", "medium", "low", "nice-to-have"]) {
    const item = withFp({ ...BASE, severity, judgeFix: "guard the deref" });
    const io = makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: [{ ...item }] } });
    assert.deepEqual(await decideFixerRoundAuthority(args({ guardParsed: [item], actSeverities: [severity] }), io), { capRoundHead: HEAD }, severity);
  }
});

test("draft_gate at the cap round sends a high act item without a judgeFix to the fixer, and refuses a failOpen finding the judge rejected", async () => {
  assert.deepEqual(await decideFixerRoundAuthority(args({ guardParsed: [HIGH_BARE] }), makeIo({ rounds: 2, ...CAP_ROUND })), { capRoundHead: HEAD });
  const failOpen = { severity: "low", angle: "x", summary: "fail open", judgeDisposition: "reject", judgeReason: "n/a", failOpen: true };
  const open = await catches(decideFixerRoundAuthority(args(), makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: [{ ...MEDIUM }, failOpen] } })));
  assert.equal(open.message, SOFT_CAP_ROUND(2, "[low] fail open (severity_disagreement)"));
  const closedHigh = await catches(decideFixerRoundAuthority(args(), makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: [ledgerOnly({ judgeDisposition: "defer", followUpIssueNumber: 99 })] } })));
  assert.equal(closedHigh.message, SOFT_CAP_ROUND(2, "[high] ledger-only high (severity_disagreement)"));
  // A medium defer or reject without failOpen never blocks.
  const mediumClosed = makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: [{ ...MEDIUM }, ledgerOnly({ severity: "medium", judgeDisposition: "defer" })] } });
  assert.deepEqual(await decideFixerRoundAuthority(args(), mediumClosed), { capRoundHead: HEAD });
});

test("an unreadable or malformed cap-round ledger refuses round_cap_reached under GATE-EXEC-ROUND-CAP", async () => {
  for (const message of ["Unexpected token in JSON", "findings ledger is malformed: a finding has no severity", "ENOENT: no such file"]) {
    const io = makeIo({ rounds: 2, ...CAP_ROUND, ledgerErrors: { [lp(HEAD)]: message } });
    const error = await catches(decideFixerRoundAuthority(args(), io));
    assert.ok(error instanceof WorkOrderRefusal);
    assert.equal(error.refusal, "round_cap_reached");
    assert.equal(error.message, `round_cap_reached (GATE-EXEC-ROUND-CAP): ${message}; failing closed at the cap round`);
    assert.ok(!io.ev.some((e) => e.startsWith("missing")), "an existing ledger never reaches the missing-ledger decision");
  }
});

test("the cap-round ledger existence is decided once, and a ledger that vanishes after it refuses and never reads as no findings", async () => {
  const io = makeIo({ rounds: 2, ...CAP_ROUND, ledgerErrors: { [lp(HEAD)]: "ENOENT: no such file" } });
  const error = await catches(decideFixerRoundAuthority(args(), io));
  assert.equal(error.refusal, "round_cap_reached");
  assert.deepEqual(io.ev.slice(-2), [`exists ${lp(HEAD)}`, `read ${lp(HEAD)}`], "the read follows the one existence decision with no second check");
  assert.equal(io.ev.filter((e) => e === `read ${lp(HEAD)}`).length, 1);
  assert.ok(!io.ev.some((e) => e.startsWith("missing")));
  // The scoped read of the first block goes through the same one reader.
  const scoped = makeIo({ rounds: 3, ...DRAFT_ROUND(3), ledgerErrors: { [lp(HEAD)]: "ENOENT: no such file" } });
  const scopedError = await catches(decideFixerRoundAuthority(args(), scoped));
  assert.equal(scopedError.message, "round_cap_reached (GATE-EXEC-ROUND-CAP): ENOENT: no such file; failing closed at the cap round");
  assert.deepEqual(scoped.ev.slice(-2), [`exists ${lp(HEAD)}`, `read ${lp(HEAD)}`]);
});

test("a missing cap-round ledger skips the check only for the round being posted, and refuses with the reader's suffix otherwise", async () => {
  const posted = makeIo({ files: [], rounds: 2, ...CAP_ROUND, missing: undefined });
  assert.deepEqual(await decideFixerRoundAuthority(args({ guardParsed: [HIGH_FIXED] }), posted), { capRoundHead: HEAD });
  assert.ok(posted.ev.includes(`missing ${HEAD}`));
  assert.ok(!posted.ev.some((e) => e.startsWith("read")), "a missing ledger is never read");
  // The unposted round's own high act item reaches the fixer: a high without a judgeFix is no blocker.
  assert.deepEqual(await decideFixerRoundAuthority(args({ guardParsed: [HIGH_BARE] }), makeIo({ files: [], rounds: 2, ...CAP_ROUND })), { capRoundHead: HEAD });
  for (const suffix of ["", " or a prior ledger is unreadable", " or the blocked-verdict probe failed", " under an explicit --tmp-root that differs from the main-anchored root, which the cap-round decision reads"]) {
    const error = await catches(decideFixerRoundAuthority(args(), makeIo({ files: [], rounds: 2, ...CAP_ROUND, missing: suffix })));
    assert.ok(error instanceof WorkOrderRefusal);
    assert.equal(error.refusal, "round_cap_reached");
    assert.equal(error.message, `round_cap_reached (GATE-EXEC-ROUND-CAP): the draft_gate findings log ${lp(HEAD)} does not exist${suffix}; failing closed at the cap round`);
  }
});

test("the same missing-ledger decision guards the scoped ledger read of the first block and probes the guard head", async () => {
  const io = makeIo({ files: [], carry: ORIGIN, rounds: 3, ...DRAFT_ROUND(3), missing: " or a prior ledger is unreadable" });
  const error = await catches(decideFixerRoundAuthority(args(), io));
  assert.equal(error.message, `round_cap_reached (GATE-EXEC-ROUND-CAP): the draft_gate findings log ${lp(ORIGIN)} does not exist or a prior ledger is unreadable; failing closed at the cap round`);
  assert.ok(io.ev.includes(`missing ${ORIGIN}`));
});

test("a head with no ledger reads the carry origin ledger at the cap round, and a head with one never asks the carry seam there", async () => {
  const origin = makeIo({ files: [lp(ORIGIN)], carry: ORIGIN, rounds: 2, ...CAP_ROUND, ledgers: { [lp(ORIGIN)]: [ledgerOnly({ judgeDisposition: "defer" })] } });
  const error = await catches(decideFixerRoundAuthority(args(), origin));
  assert.equal(error.message, SOFT_CAP_ROUND(2, "[high] ledger-only high (severity_disagreement)"));
  assert.ok(origin.ev.includes(`read ${lp(ORIGIN)}`) && !origin.ev.some((e) => e === `read ${lp(HEAD)}`));
  const own = makeIo({ rounds: 2, ...CAP_ROUND, carry: ORIGIN });
  await decideFixerRoundAuthority(args(), own);
  assert.ok(!own.ev.includes("carry"));
});

// Round resolution of the second block

test("the round is resolved at the head with the PR base read first when the head has a ledger", async () => {
  const io = makeIo({ rounds: 1, round: 1, cap: 4 });
  await decideFixerRoundAuthority(args({ guardFile: "act.json" }), io);
  inOrder(io.ev, [`exists ${lp(HEAD)}`, "base", `resolve ${HEAD} prBase=main`]);
});

test("a ledger-less head resolves its raw round with no PR base, so a base-only merge of the cap round still reads as cap+1", async () => {
  const io = makeIo({ files: [], rounds: 1, round: 1, cap: 4 });
  await decideFixerRoundAuthority(args(), io);
  assert.ok(io.ev.includes(`resolve ${HEAD} prBase=null`));
  assert.ok(!io.ev.includes("base"), "the PR base is not read for a raw count");
});

// low_floor (GATE-EXEC-LOW-ROUND-FLOOR)

const LOW_NIT = { lowNitOnly: true, actSeverities: ["nit"], guardParsed: [withFp({ ...BASE, severity: "nit", summary: "rename the local" })] };
const LOW_FLOOR = (where) => `low_floor (GATE-EXEC-LOW-ROUND-FLOOR): act list act.json holds only low or nit items ${where}; low and nit findings no longer reach the fixer`;

test("a nit-only act list below the cap is fixed in draft round 1 and refused in any later round", async () => {
  for (const severity of ["nit", " nit", " nit "]) {
    const round1 = makeIo({ rounds: 1, round: 1, cap: 4 });
    assert.deepEqual(await decideFixerRoundAuthority(args({ ...LOW_NIT, actSeverities: [severity] }), round1), { capRoundHead: HEAD }, severity);
    const round2 = makeIo({ rounds: 2, round: 2, cap: 4 });
    const error = await catches(decideFixerRoundAuthority(args({ ...LOW_NIT, actSeverities: [severity] }), round2));
    assert.equal(error.refusal, "low_floor", severity);
    assert.equal(error.message, LOW_FLOOR("outside draft_gate round 1"));
  }
});

test("a low act item, a mixed list and an empty severity list are not refused by the floor in round 2", async () => {
  for (const actSeverities of [["low"], ["nit", "medium"], ["low", "nit"]]) {
    const outcome = await decideFixerRoundAuthority(args({ ...LOW_NIT, actSeverities }), makeIo({ rounds: 2, round: 2, cap: 4 })).then(() => "emits", (e) => e.refusal);
    // Only an all-nit list trips the round floor; a low item is fixed in every draft round.
    assert.equal(outcome, "emits", JSON.stringify(actSeverities));
  }
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...LOW_NIT, actSeverities: [] }), makeIo({ rounds: 2, round: 2, cap: 4 })), { capRoundHead: HEAD });
  assert.deepEqual(await decideFixerRoundAuthority(args({ lowNitOnly: false, actSeverities: ["nit"] }), makeIo({ rounds: 2, round: 2, cap: 4 })), { capRoundHead: HEAD }, "the floor reads only a low-or-nit-only list");
});

test("a low-fix-capped round refuses a low or nit list with the pre_approval_gate wording, and only for a low-or-nit-only list", async () => {
  const capped = (over) => makeIo({ rounds: 1, cap: 4, resolve: () => ({ lowFixCapped: true, round: 1, cap: 4 }), ...over });
  for (const [gate, severity] of [["pre_approval_gate", "low"], ["pre_approval_gate", "nit"], ["draft_gate", "low"]]) {
    const error = await catches(decideFixerRoundAuthority(args({ ...LOW_NIT, gate, actSeverities: [severity] }), capped()));
    assert.equal(error.refusal, "low_floor");
    assert.equal(error.message, LOW_FLOOR("at pre_approval_gate"));
  }
  assert.deepEqual(await decideFixerRoundAuthority(args({ gate: "pre_approval_gate", actSeverities: ["medium"] }), capped()), { capRoundHead: HEAD });
});

test("a nit-only act list at the cap round is refused outside round 1 and a low list reaches the fixer", async () => {
  const atCap = (over) => makeIo({ rounds: 2, ...CAP_ROUND, ledgers: { [lp(HEAD)]: [] }, ...over });
  const nit = await catches(decideFixerRoundAuthority(args({ ...LOW_NIT }), atCap()));
  assert.equal(nit.refusal, "low_floor");
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...LOW_NIT, actSeverities: ["low"] }), atCap()), { capRoundHead: HEAD });
});

// The carry seam counts the act list at the origin round

test("a ledger-less head under an accepted carry seam is counted at the origin head, so a round-1 nit-only list is accepted", async () => {
  const resolve = (a) => (a.head === ORIGIN ? { lowFixCapped: false, round: 1, cap: 4 } : { lowFixCapped: false, round: 2, cap: 4 });
  const seam = makeIo({ files: [], carry: ORIGIN, rounds: 1, cap: 4, resolve });
  assert.deepEqual(await decideFixerRoundAuthority(args({ ...LOW_NIT }), seam), { capRoundHead: ORIGIN });
  inOrder(seam.ev, [`resolve ${HEAD} prBase=null`, "carry", `resolve ${ORIGIN} lazyBase`, "base"]);
  // Without the seam the same list is counted at the merged head (round 2) and refused.
  const noSeam = makeIo({ files: [], rounds: 1, cap: 4, resolve });
  const error = await catches(decideFixerRoundAuthority(args({ ...LOW_NIT }), noSeam));
  assert.equal(error.refusal, "low_floor");
  assert.ok(!noSeam.ev.some((e) => e.startsWith(`resolve ${ORIGIN}`)));
});

test("the carry seam recount is for draft_gate only and runs only for a ledger-less head", async () => {
  const resolve = (a) => (a.head === ORIGIN ? { lowFixCapped: false, round: 1, cap: 4 } : { lowFixCapped: false, round: 2, cap: 4 });
  const preApproval = makeIo({ files: [], carry: ORIGIN, rounds: 1, cap: 4, resolve });
  const error = await catches(decideFixerRoundAuthority(args({ ...LOW_NIT, gate: "pre_approval_gate" }), preApproval));
  assert.equal(error.refusal, "low_floor", "pre_approval_gate counts the carried head's round in its own first block only");
  assert.ok(!preApproval.ev.includes(`resolve ${ORIGIN} lazyBase`));
  const own = makeIo({ carry: ORIGIN, rounds: 1, cap: 4, resolve });
  assert.equal((await catches(decideFixerRoundAuthority(args({ ...LOW_NIT }), own))).refusal, "low_floor");
  assert.ok(!own.ev.includes("carry"));
});

// A base-only merge after the cap round (ADR 0197)

const CLOSED = ["1", "2", CAP_HEAD].map((c) => ({ headSha: c.repeat(c.length === 1 ? 40 : 1) }));
const MERGED = (over = {}) => makeIo({ files: [], rounds: 3, cap: 2, round: 3, closed: CLOSED, baseOnly: true, ...over });

test("a ledger-less head whose changes since the cap-round head are base-only merges is the cap round at the cap-round head", async () => {
  const io = MERGED();
  const result = await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), io);
  assert.deepEqual(result, { capRoundHead: CAP_HEAD });
  inOrder(io.ev, [`raw ${HEAD}`, "closed onUnreadable", "base", `baseOnly ${CAP_HEAD} main`, `exists ${lp(CAP_HEAD)}`, `missing ${CAP_HEAD}`]);
  assert.ok(io.ev.includes(`missing ${CAP_HEAD}`), "the cap-round ledger is read at the cap-round head");
});

test("a base-only merge of the cap round still gets the cap-round blocker check at the cap-round head", async () => {
  const io = MERGED({ ledgers: { [lp(CAP_HEAD)]: [ledgerOnly({ judgeDisposition: "defer" })] }, files: [lp(CAP_HEAD)] });
  const error = await catches(decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), io));
  assert.equal(error.message, SOFT_CAP_ROUND(2, "[high] ledger-only high (severity_disagreement)"));
});

test("a merged head that is no base-only merge, an unreadable prior ledger, an unknown base or a head equal to the cap-round head keeps the head and the past-cap round", async () => {
  const focus = { operatorFocusRaw: decisions(MEDIUM.fingerprint) };
  for (const [name, over] of [["PR-own change", { baseOnly: false }], ["unreadable ledger", { unreadable: true }], ["no base name", { baseRef: undefined }], ["head is the cap-round head", { closed: [{ headSha: HEAD }] }], ["no closed round", { closed: [] }], ["raw ledger exists", { raw: [HEAD] }]]) {
    const io = MERGED(over);
    assert.deepEqual(await decideFixerRoundAuthority(args(focus), io), { capRoundHead: HEAD }, name);
    assert.ok(!io.ev.some((e) => e.startsWith("read ")), `${name}: the cap-round ledger is not read`);
  }
});

test("the base-only merge check never runs when the head has a raw ledger or the carry seam counted the round", async () => {
  const raw = MERGED({ raw: [HEAD] });
  await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), raw);
  assert.ok(!raw.ev.some((e) => e.startsWith("closed onUnreadable")) && !raw.ev.some((e) => e.startsWith("baseOnly")));
  // The carry half: the seam counts the round at ORIGIN (cap+1), so the base-only rewrite must not reinterpret it.
  const carried = makeIo({ files: [], carry: ORIGIN, rounds: 3, cap: 2, resolve: () => ({ lowFixCapped: false, round: 3, cap: 2 }), baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), carried), { capRoundHead: ORIGIN });
  assert.ok(!carried.ev.some((e) => e.startsWith("baseOnly")), "the carry seam counted the round: no base-only read");
});

test("an earlier base-merge-forced round is dropped from the raw count of a ledger-less head before the cap+1 test", async () => {
  // Raw count 4 holds a base-merge-forced round: the effective round is 3 = cap+1, which the base-only merge turns into the cap round.
  const closed = CLOSED;
  const io = makeIo({ files: [], rounds: 3, cap: 2, resolve: () => ({ lowFixCapped: false, round: 4, cap: 2 }), closed, effective: closed.slice(1), baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), io), { capRoundHead: CAP_HEAD });
  inOrder(io.ev, [`resolve ${HEAD} prBase=null`, "base", "closed", "effective main", "closed onUnreadable", `baseOnly ${CAP_HEAD} main`]);
  // Without the adjustment the round stays 4 and the head is no cap round.
  const kept = makeIo({ files: [], rounds: 3, cap: 2, resolve: () => ({ lowFixCapped: false, round: 4, cap: 2 }), closed, effective: closed, baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), kept), { capRoundHead: HEAD });
});

test("an unreadable round or a missing PR base keeps the raw count instead of failing", async () => {
  const resolve = () => ({ lowFixCapped: false, round: 4, cap: 2 });
  const focus = { operatorFocusRaw: decisions(MEDIUM.fingerprint) };
  const failing = makeIo({ files: [], rounds: 3, cap: 2, resolve, closed: CLOSED, effectiveError: true, baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args(focus), failing), { capRoundHead: HEAD });
  const noBase = makeIo({ files: [], rounds: 3, cap: 2, resolve, closed: CLOSED, baseRef: undefined, baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args(focus), noBase), { capRoundHead: HEAD });
  assert.ok(!noBase.ev.includes("closed"), "no PR base: the closed rounds are not read for the adjustment");
});

test("a head with a ledger skips the raw-count adjustment: its round is the resolved round", async () => {
  const io = makeIo({ rounds: 3, cap: 2, resolve: () => ({ lowFixCapped: false, round: 4, cap: 2 }), closed: CLOSED, effective: [], baseOnly: true });
  assert.deepEqual(await decideFixerRoundAuthority(args({ operatorFocusRaw: decisions(MEDIUM.fingerprint) }), io), { capRoundHead: HEAD });
  assert.ok(!io.ev.includes("closed") && !io.ev.some((e) => e.startsWith("effective")));
});

// The past-cap round at an origin head under an accepted seam (no ADR 0197 rewrite)

test("an origin head past the ceiling under an accepted carry seam stays refused without a decision", async () => {
  const io = makeIo({ files: [], carry: ORIGIN, rounds: 5, cap: 2, resolve: () => ({ lowFixCapped: false, round: 5, cap: 2 }) });
  const error = await catches(decideFixerRoundAuthority(args(), io));
  assert.equal(error.refusal, "round_cap_reached");
  assert.match(error.message, /GATE-EXEC-CAP-BRAKES/);
  assert.ok(io.ev.includes(`markers ${ORIGIN}`));
});
