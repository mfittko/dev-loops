// Fixer emitter admission rules, decided in memory: every fact arrives through a fake reader, no process starts and no repository is built.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { CI_ACT_RETRY, Refusal, admitFixerItems, admitFixerSources } from "../../scripts/loop/_fixer-admission.mts";
import { buildFindingMarker } from "../../scripts/github/_gate-finding-surface.mts";
import { HUMAN_DECISION_RECOVERY } from "@dev-loops/core/loop/spec-authority";
import { OperatorFocusRefusal } from "../../scripts/loop/_operator-focus.mts";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-surface.mts";

const REPO = "o/r";
const PR = 7;
const HEAD = "a".repeat(40);
const withFp = (item) => ({ ...item, fingerprint: fingerprintFinding(item) });
const ACT = withFp({ severity: "high", angle: "correctness", summary: "null deref", file: "src/a.mjs", line: 3, judgeDisposition: "act" });
const medium = (over = {}) => withFp({ ...ACT, severity: "medium", judgeFix: "guard the deref", ...over });
const bodyItem = withFp({ severity: "high", angle: "docs", summary: "PR body claims pending status", judgeDisposition: "act", remedyKind: "pr_body" });
const fileless = withFp({ severity: "high", angle: "docs", summary: "PR body omits the rollout note", judgeDisposition: "act" });

const catches = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error("expected a rejection"); };
const sourceIo = (over = {}) => {
  const calls = [];
  return { calls, checkSmokeOnlyRerun: async (a) => { calls.push(["smoke", a]); }, readCiActList: async () => { calls.push(["readCiActList"]); throw new Error("not read"); }, pinCiActList: async (act) => { calls.push(["pin", act]); return { path: "pinned.json" }; }, ...over };
};
const redCi = (over = {}) => ({ ok: true, status: "failure", ciStatus: "failure", settled: true, headSha: HEAD, failedChecks: [{ name: "build (24)", conclusion: "failure" }], ...over });
const sources = (over = {}) => ({ ciFile: undefined, ciActFile: undefined, actListFile: undefined, gate: "draft_gate", headSha: HEAD, operatorFocusFile: undefined, sourceParsed: undefined, ...over });

// admitFixerSources: the ci source

test("a ci result that is not a red wait-pr-checks read refuses with a recovery that names the wait-pr-checks run", async () => {
  for (const bad of [{ ok: false }, { status: "success", ciStatus: "success" }, { status: "pending", ciStatus: "pending" }, { ciStatus: "pending" }]) {
    const io = sourceIo();
    const error = await catches(admitFixerSources(sources({ ciFile: "ci.json", sourceParsed: redCi(bad) }), io));
    assert.ok(error instanceof Refusal);
    assert.match(error.message, /ci file ci\.json is not a red wait-pr-checks result .*nothing to fix; run scripts\/github\/wait-pr-checks\.mjs/);
    assert.equal(error.refusal, undefined);
    if (bad.ciStatus === "success") assert.match(error.recovery, /CI is green at this head: re-run gate coordination \(detect-pr-gate-coordination-state\.mjs\); there is nothing to fix\./);
    else assert.match(error.recovery, /^run scripts\/github\/wait-pr-checks\.mjs on the PR head and pass its JSON, then re-run dev-loops-run scripts\/loop\/emit-fixer-work-order\.mjs .* --ci-file <that JSON>$/);
    assert.ok(!error.recovery.includes("--act-list-file"));
    assert.deepEqual(io.calls, [], "no live CI read after a shape refusal");
  }
});

test("a green ci result with a ci-carried act list keeps the act-list retry recovery", async () => {
  const error = await catches(admitFixerSources(sources({ ciFile: "ci.json", ciActFile: "act.json", sourceParsed: redCi({ status: "success", ciStatus: "success" }) }), sourceIo()));
  assert.match(error.recovery, /^run scripts\/github\/wait-pr-checks\.mjs on the PR head and pass its JSON, then Re-run dev-loops-run scripts\/loop\/emit-fixer-work-order\.mjs .* --act-list-file <judge-pass --out> --gate <gate>/);
  assert.ok(error.recovery.includes(CI_ACT_RETRY));
});

test("a ci result for another head refuses with the head mismatch text and the plain or combined recovery", async () => {
  const other = redCi({ headSha: "d".repeat(40) });
  const plain = await catches(admitFixerSources(sources({ ciFile: "ci.json", sourceParsed: other }), sourceIo()));
  assert.match(plain.message, new RegExp(`ci file ci\\.json is for headSha "${"d".repeat(40)}", not --head-sha ${HEAD}; run scripts/github/wait-pr-checks\\.mjs`));
  assert.match(plain.recovery, /wait-pr-checks/);
  assert.ok(!plain.recovery.includes("--act-list-file"));
  const combined = await catches(admitFixerSources(sources({ ciFile: "ci.json", ciActFile: "act.json", sourceParsed: other }), sourceIo({ readCiActList: async () => ({ parsed: [ACT] }) })));
  assert.ok(combined.recovery.includes("--act-list-file"));
});

test("a ci result with no usable failedChecks names refuses", async () => {
  for (const failedChecks of [undefined, [], [{ name: "" }], [{ name: " " }], [{ name: 7 }], [{ name: "ok" }, {}]]) {
    const error = await catches(admitFixerSources(sources({ ciFile: "ci.json", sourceParsed: redCi({ failedChecks }) }), sourceIo()));
    assert.match(error.message, /has no non-empty failedChecks\[\]\.name; run scripts\/github\/wait-pr-checks\.mjs/, JSON.stringify(failedChecks));
    assert.match(error.recovery, /wait-pr-checks/);
  }
});

test("a red ci result reaches the smoke-only re-run check once with the result and the next-step text, and a refusal there stops the admission", async () => {
  const io = sourceIo();
  const ci = redCi();
  const out = await admitFixerSources(sources({ ciFile: "ci.json", sourceParsed: ci }), io);
  assert.deepEqual(io.calls, [["smoke", { ci, next: "run scripts/github/wait-pr-checks.mjs on the PR head and pass its JSON" }]]);
  assert.deepEqual(out, { guardFile: undefined, guardParsed: undefined, actSeverities: [], lowNitOnly: true, ciActRead: undefined, ciActParsed: undefined });
  const smoke = new Refusal("smoke only", undefined, "rerun");
  const error = await catches(admitFixerSources(sources({ ciFile: "ci.json", sourceParsed: ci, ciActFile: "act.json" }), sourceIo({ checkSmokeOnlyRerun: async () => { throw smoke; }, readCiActList: async () => { throw new Error("the act list must be read after the smoke check"); } })));
  assert.equal(error, smoke);
});

// admitFixerSources: the act list that rides a ci source

test("a ci-carried act list is read after the ci checks, pinned and returned with its severities", async () => {
  const act = { parsed: [ACT, medium({ clusterSeverities: ["low", "nit"] })], read: { path: "act.json" } };
  const io = sourceIo({ readCiActList: async () => { io.calls.push(["readCiActList"]); return act; } });
  const out = await admitFixerSources(sources({ ciFile: "ci.json", ciActFile: "act.json", sourceParsed: redCi() }), io);
  assert.deepEqual(io.calls.map((c) => c[0]), ["smoke", "readCiActList", "pin"]);
  assert.equal(io.calls[2][1], act);
  assert.deepEqual(out.ciActRead, { path: "pinned.json" });
  assert.equal(out.ciActParsed, act.parsed);
  assert.equal(out.guardFile, "act.json");
  assert.equal(out.guardParsed, act.parsed);
  assert.deepEqual(out.actSeverities, ["high", "low", "nit"]);
  assert.equal(out.lowNitOnly, false);
});

test("a ci-carried act list refuses invalid_act_list with the judge-pass recovery for a bad gate, an empty list or a non-act item", async () => {
  const cases = [["draft_gate", []], ["draft_gate", "x"], ["not_a_gate", [ACT]], [undefined, [ACT]], ["draft_gate", [{ ...ACT, judgeDisposition: "defer" }]], ["draft_gate", [{ ...ACT, summary: " " }]], ["draft_gate", [ACT, null]]];
  for (const [gate, parsed] of cases) {
    const io = sourceIo({ readCiActList: async () => ({ parsed, read: {} }) });
    const error = await catches(admitFixerSources(sources({ ciFile: "ci.json", ciActFile: "act.json", gate, sourceParsed: redCi() }), io));
    assert.equal(error.refusal, "invalid_act_list", JSON.stringify([gate, parsed]));
    assert.match(error.message, /^act list act\.json is not a non-empty judge-pass --out array of \{ judgeDisposition: "act", severity, summary \} findings for --gate /);
    assert.equal(error.recovery, "Pass the round's judge-pass --out file and its --gate.");
    assert.ok(!io.calls.some((c) => c[0] === "pin"), "nothing is pinned for a refused list");
  }
});

// admitFixerSources: the act-list source

test("an act-list source holds a non-empty array of act items; an empty list passes only with an operator focus file", async () => {
  for (const parsed of [undefined, {}, [], [{ ...ACT, judgeDisposition: "defer" }], [{ ...ACT, summary: "" }], [ACT, { ...ACT, severity: undefined }]]) {
    const error = await catches(admitFixerSources(sources({ actListFile: "act.json", sourceParsed: parsed }), sourceIo()));
    assert.ok(error instanceof Refusal);
    assert.equal(error.message, 'act list act.json is not a non-empty judge-pass --out array of { judgeDisposition: "act", severity, summary } findings');
    assert.notEqual(error.refusal, "delta_body_only_act_set", "a malformed list refuses with the act-list error before the body-only check");
  }
  const deferred = await catches(admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [{ ...ACT, judgeDisposition: "defer" }] }), sourceIo()));
  assert.match(deferred.message, /judgeDisposition/);
  const out = await admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [], operatorFocusFile: "focus.json" }), sourceIo());
  assert.deepEqual(out, { guardFile: "act.json", guardParsed: [], actSeverities: [], lowNitOnly: true, ciActRead: undefined, ciActParsed: undefined });
});

test("the draft_gate matcher takes any non-blank severity text and refuses a blank one", async () => {
  for (const [severity, admitted] of [["critical", true], ["HIGH", true], ["nice-to-have", true], [" nit ", true], ["", false], ["  ", false], [undefined, false]]) {
    const run = admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [{ ...ACT, severity }] }), sourceIo());
    if (admitted) assert.equal((await run).guardFile, "act.json", String(severity));
    else assert.match((await catches(run)).message, /is not a non-empty judge-pass --out array/, String(severity));
  }
});

test("the pre_approval_gate matcher keeps VALID_SEVERITIES: critical, HIGH, must-fix and a padded medium refuse, medium and question pass", async () => {
  for (const [severity, admitted] of [["critical", false], ["HIGH", false], ["must-fix", false], [" medium ", false], ["medium", true], ["low", true], ["question", true]]) {
    const run = admitFixerSources(sources({ gate: "pre_approval_gate", actListFile: "act.json", sourceParsed: [{ ...ACT, severity }] }), sourceIo());
    if (admitted) assert.equal((await run).guardFile, "act.json", severity);
    else assert.match((await catches(run)).message, /is not a non-empty judge-pass --out array/, severity);
  }
});

test("an act item whose clusterSeverities is empty, not an array or holds an unknown severity is refused (invalid_cluster_severities)", async () => {
  for (const bad of [[], "low", ["low", "critical"], [1]]) {
    const error = await catches(admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [{ ...ACT, severity: "low", clusterSeverities: bad }] }), sourceIo()));
    assert.equal(error.refusal, "invalid_cluster_severities", JSON.stringify(bad));
    assert.match(error.message, /^invalid_cluster_severities: act item "null deref" has clusterSeverities that is not a non-empty array of known severities; re-run judge-pass to regenerate the act list$/);
  }
});

test("a deduped cluster reports every member severity, and the low-or-nit-only flag reads those, not the representative's", async () => {
  const pick = async (severity, clusterSeverities) => admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [{ ...ACT, severity, clusterSeverities }] }), sourceIo());
  const nitLow = await pick("nit", ["nit", "low"]);
  assert.deepEqual(nitLow.actSeverities, ["nit", "low"]);
  assert.equal(nitLow.lowNitOnly, true);
  const lowMedium = await pick("low", ["low", "medium"]);
  assert.deepEqual(lowMedium.actSeverities, ["low", "medium"]);
  assert.equal(lowMedium.lowNitOnly, false);
  const plain = await pick("high", undefined);
  assert.deepEqual(plain.actSeverities, ["high"]);
  assert.equal(plain.lowNitOnly, false);
  const padded = await admitFixerSources(sources({ actListFile: "act.json", sourceParsed: [{ ...ACT, severity: " nit " }] }), sourceIo());
  assert.equal(padded.lowNitOnly, true, "a padded nit counts as a nit");
});

// admitFixerItems

const ledgerFinding = (over = {}) => withFp({ ...ACT, ...over });
const itemsIo = (over = {}) => {
  const calls = [];
  const files = over.files ?? new Set();
  return {
    calls,
    ledgerPath: (head) => { calls.push(["ledgerPath", head]); return `/ledgers/draft_gate-${head}.json`; },
    ledgerFileExists: (file) => { calls.push(["exists", file]); return files.has(file); },
    carryOriginHead: async () => { calls.push(["carry"]); return over.origin ?? null; },
    readFindingsLedger: async (file, errorFactory) => { calls.push(["read", file]); if (over.ledgerError) throw errorFactory(over.ledgerError); return { findings: over.findings ?? [] }; },
    readRoundLogs: async () => over.roundLogs ?? [],
    pinSourceCopy: async (name, { source, parsed }) => { calls.push(["pinExtended", Array.isArray(parsed) ? parsed.map((p) => p.fingerprint) : parsed.threads.map((t) => t.threadId)]); return { ...source, parsed, read: { path: name } }; },
    ...over.io,
  };
};
const items = (over = {}) => ({ repo: REPO, pr: PR, gate: "draft_gate", actListFile: "act.json", ciActFile: undefined, threadsFile: undefined, source: { parsed: [ACT], read: { path: "act.json" } }, ciActParsed: undefined, guardFile: "act.json", guardParsed: [ACT], capRoundHead: HEAD, operatorFocusRaw: null, ...over });
const ledgerAt = (head) => `/ledgers/draft_gate-${head}.json`;
const READ_NOTHING = ["ledgerPath", "exists", "read", "carry", "pinExtended"];
const kinds = (io) => io.calls.map((c) => c[0]);

test("a plain act list with canonical fingerprints is admitted untouched and reads no ledger", async () => {
  const io = itemsIo();
  const source = { parsed: [ACT], read: { path: "act.json" } };
  const out = await admitFixerItems(items({ source }), io);
  assert.equal(out.source, source);
  assert.equal(out.operatorFocus, null);
  assert.ok(!kinds(io).some((k) => READ_NOTHING.includes(k)), JSON.stringify(io.calls));
});

test("an act item with a missing or non-canonical fingerprint refuses", async () => {
  const { fingerprint, ...unfingerprinted } = ACT;
  for (const [bad, text] of [[unfingerprinted, "missing"], [{ ...ACT, fingerprint: "0123456789abcdef" }, "not the canonical fingerprintFinding value"]]) {
    const error = await catches(admitFixerItems(items({ guardParsed: [bad], source: { parsed: [bad] } }), itemsIo()));
    assert.ok(error instanceof Refusal);
    assert.equal(error.message, `act list act.json has an act item ("null deref") whose fingerprint is ${text}; re-run judge-pass to regenerate it`);
  }
});

test("an explicitly body-only act list refuses and a fileless code item is admitted", async () => {
  const error = await catches(admitFixerItems(items({ source: { parsed: [bodyItem] }, guardParsed: [bodyItem] }), itemsIo()));
  assert.equal(error.refusal, "delta_body_only_act_set");
  assert.match(error.message, new RegExp(`every act item is a PR-body item \\(remedyKind pr_body; items: ${bodyItem.fingerprint}\\)`));
  assert.match(error.message, /edit-pr\.mjs/);
  assert.doesNotMatch(error.message, /delta review/);
  const mixed = { parsed: [fileless, bodyItem] };
  assert.equal((await admitFixerItems(items({ source: mixed, guardParsed: mixed.parsed }), itemsIo())).source, mixed);
});

test("an empty act list with no operator focus item that binds a ledger finding refuses, and the ledger is not read without a decided unlisted item", async () => {
  const io = itemsIo();
  const empty = { parsed: [] };
  const noFocus = await catches(admitFixerItems(items({ source: empty, guardParsed: [] }), io));
  assert.match(noFocus.message, /^act list act\.json is empty and no operator focus item bound a round-ledger finding \(GATE-EXEC-OPERATOR-FOCUS\): pass a non-empty judge-pass --out array/);
  assert.equal(noFocus.refusal, undefined);
  const roundOnly = await catches(admitFixerItems(items({ source: empty, guardParsed: [], operatorFocusRaw: { round: "note" } }), io));
  assert.match(roundOnly.message, /is empty and no operator focus item bound/);
  assert.match(roundOnly.recovery, /detect-pr-gate-coordination-state\.mjs/);
  assert.match(roundOnly.recovery, /no item left other than `defer` or `reject:` items \(keep those\)/);
  // A focus file that normalizes to null (`{}`) reaches the refusal without operatorFocusRaw.
  assert.equal(noFocus.recovery, roundOnly.recovery);
  assert.ok(!kinds(io).includes("read"));
});

// admitFixerItems: operator focus binding

const escalated = withFp({ severity: "medium", angle: "correctness", summary: "escalated guard", file: "src/b.mjs", line: 9, judgeDisposition: "act", judgeFix: "guard it" });
const rejected = withFp({ severity: "medium", angle: "correctness", summary: "rejected guard", file: "src/b.mjs", line: 9, judgeDisposition: "reject", judgeRationale: "not a defect" });
const focusOf = (...entries) => ({ items: entries.map(([fingerprint, decision]) => ({ fingerprint, decision })) });

test("an operator focus decision on a round-ledger finding the list lacks adds it to the act list as an act item and pins the extended list", async () => {
  const sibling = medium();
  const io = itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [{ ...sibling, judgeDisposition: "act" }, escalated, rejected] });
  const source = { parsed: [sibling], read: { path: "act.json" } };
  const out = await admitFixerItems(items({ source, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, "Fix it in this PR"], [rejected.fingerprint, "fix it"]) }), io);
  assert.deepEqual(out.source.parsed.map((f) => f.fingerprint), [sibling.fingerprint, escalated.fingerprint, rejected.fingerprint]);
  assert.equal(out.source.parsed[2].judgeDisposition, "act", "a judge-rejected finding becomes an act item once the operator decides");
  assert.equal(out.source.read.path, "act-list-focus.json");
  assert.deepEqual(out.operatorFocus.items.map((i) => i.fingerprint), [escalated.fingerprint, rejected.fingerprint]);
  assert.deepEqual(io.calls.map((c) => c[0]), ["ledgerPath", "exists", "exists", "read", "pinExtended"]);
  assert.equal(io.calls.find((c) => c[0] === "read")[1], ledgerAt(HEAD));
});

test("an empty act list is bound by the operator focus decision alone", async () => {
  const io = itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated] });
  const out = await admitFixerItems(items({ source: { parsed: [], read: {} }, guardParsed: [], operatorFocusRaw: focusOf([escalated.fingerprint, "Fix it in this PR"]) }), io);
  assert.deepEqual(out.source.parsed.map((f) => f.fingerprint), [escalated.fingerprint]);
});

test("a decision that names an item the list holds, or a defer or reject: decision, adds nothing and reads no ledger", async () => {
  const sibling = medium();
  for (const decision of ["defer", "reject: out of scope"]) {
    const io = itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated] });
    const out = await admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, decision]) }), io);
    assert.deepEqual(out.source.parsed, [sibling], decision);
    assert.equal(out.operatorFocus, null, "the closed item is dropped from the focus: the act list lacks it, and no round text remains");
    assert.ok(!kinds(io).includes("read") && !kinds(io).includes("pinExtended"));
  }
  const io = itemsIo();
  const listed = await admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([sibling.fingerprint, "pick B"]) }), io);
  assert.equal(listed.operatorFocus.items[0].summary, "null deref");
  assert.ok(!kinds(io).includes("read"));
});

test("a round 2 focus file keeps the listed item and drops a closed item the act list lacks", async () => {
  const focus = focusOf(["0000000000000001", "defer"], ["0000000000000002", "reject: keep Closes"], [ACT.fingerprint, "Use remedy B"]);
  const out = await admitFixerItems(items({ operatorFocusRaw: focus }), itemsIo());
  assert.deepEqual(out.operatorFocus.items.map((item) => item.fingerprint), [ACT.fingerprint]);
});

test("a closed decision on an empty act list refuses with the empty-list text", async () => {
  for (const decision of ["defer", "reject: out of scope"]) {
    const error = await catches(admitFixerItems(items({ source: { parsed: [] }, guardParsed: [], operatorFocusRaw: focusOf([escalated.fingerprint, decision]) }), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated] })));
    assert.match(error.message, /is empty and no operator focus item bound a round-ledger finding \(GATE-EXEC-OPERATOR-FOCUS\)/);
  }
});

test("a decision on a fingerprint in no ledger finding refuses at the binding with the not-in-the-act-list text", async () => {
  const sibling = medium();
  const error = await catches(admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf(["0123456789abcdef", "Fix it in this PR"]) }), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated] })));
  assert.ok(error instanceof OperatorFocusRefusal);
  assert.equal(error.message, "GATE-EXEC-OPERATOR-FOCUS: operator focus item 0123456789abcdef is not in the act list");
  const emptyError = await catches(admitFixerItems(items({ source: { parsed: [] }, guardParsed: [], operatorFocusRaw: focusOf(["0123456789abcdef", "x"]) }), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated] })));
  assert.match(emptyError.message, /is empty and no operator focus item bound a round-ledger finding/);
});

test("a missing round ledger binds nothing; the carry origin ledger is read when the head has none", async () => {
  const sibling = medium();
  const noLedger = itemsIo({ origin: "d".repeat(40) });
  const error = await catches(admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, "fix"]) }), noLedger));
  assert.match(error.message, /is not in the act list/);
  assert.deepEqual(kinds(noLedger), ["ledgerPath", "exists", "carry", "ledgerPath", "exists"]);
  const origin = "d".repeat(40);
  const io = itemsIo({ files: new Set([ledgerAt(origin)]), origin, findings: [escalated] });
  const out = await admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, "fix"]) }), io);
  assert.deepEqual(out.source.parsed.map((f) => f.fingerprint), [sibling.fingerprint, escalated.fingerprint]);
  assert.equal(io.calls.find((c) => c[0] === "read")[1], ledgerAt(origin));
  assert.deepEqual(kinds(io).slice(0, 4), ["ledgerPath", "exists", "carry", "ledgerPath"]);
});

test("an unreadable or malformed round ledger refuses operator_focus_ledger_unreadable with the judge-pass recovery", async () => {
  const sibling = medium();
  const io = itemsIo({ files: new Set([ledgerAt(HEAD)]), ledgerError: "bad json" });
  const error = await catches(admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, "fix"]) }), io));
  assert.ok(error instanceof Refusal);
  assert.equal(error.refusal, "operator_focus_ledger_unreadable");
  assert.equal(error.message, `GATE-EXEC-OPERATOR-FOCUS: round ledger ${ledgerAt(HEAD)} is unreadable or malformed: bad json`);
  assert.match(error.recovery, /^restore the round ledger \(re-run judge-pass at the PR head\), then re-run emit-fixer-work-order\.mjs with the same --operator-focus-file$/);
});

test("only the first ledger finding of a fingerprint is added", async () => {
  const sibling = medium();
  const io = itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [escalated, { ...escalated }] });
  const out = await admitFixerItems(items({ source: { parsed: [sibling] }, guardParsed: [sibling], operatorFocusRaw: focusOf([escalated.fingerprint, "fix"]) }), io);
  assert.equal(out.source.parsed.filter((f) => f.fingerprint === escalated.fingerprint).length, 1);
});

// admitFixerItems: the ci-carried act list

const ciItems = (over = {}) => items({ actListFile: undefined, ciActFile: "act.json", source: { parsed: { ok: true } }, ciActParsed: [ACT], guardParsed: [ACT], ...over });

test("a ci-carried act list with no ledger at the cap-round head or the carry origin refuses stale_act_list with the judge-pass recovery", async () => {
  const io = itemsIo();
  const error = await catches(admitFixerItems(ciItems(), io));
  assert.equal(error.refusal, "stale_act_list");
  assert.equal(error.message, `stale_act_list: no draft_gate findings ledger exists for this head (${ledgerAt(HEAD)}); act list act.json is not this head's round; ${error.recovery}`);
  assert.match(error.recovery, /^re-run judge-pass at the PR head, then re-run dev-loops-run scripts\/loop\/emit-fixer-work-order\.mjs .* --ci-file <wait-pr-checks JSON> --act-list-file <judge-pass --out> --gate <gate>$/);
  assert.deepEqual(kinds(io).slice(0, 3), ["ledgerPath", "exists", "carry"]);
});

test("a ci-carried act list matches the act findings of the head's ledger, or of the carry origin's ledger", async () => {
  const atHead = itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [{ ...ACT }] });
  assert.equal((await admitFixerItems(ciItems(), atHead)).operatorFocus, null);
  assert.ok(!kinds(atHead).includes("carry"), "a head with its own ledger never asks the carry seam");
  const origin = "d".repeat(40);
  const atOrigin = itemsIo({ files: new Set([ledgerAt(origin)]), origin, findings: [{ ...ACT }] });
  await admitFixerItems(ciItems(), atOrigin);
  assert.equal(atOrigin.calls.find((c) => c[0] === "read")[1], ledgerAt(origin));
});

test("a ci-carried act item that is no act finding of the ledger refuses stale_act_list naming the item and the ledger", async () => {
  for (const findings of [[withFp({ ...ACT, summary: "an older head's finding" })], [{ ...ACT, judgeDisposition: "reject" }], []]) {
    const error = await catches(admitFixerItems(ciItems(), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings })));
    assert.equal(error.refusal, "stale_act_list");
    assert.match(error.message, new RegExp(`^stale_act_list: act item "null deref" is not an act finding of the draft_gate findings ledger ${ledgerAt(HEAD)}; act list act\\.json is not this head's round; `));
    assert.match(error.recovery, /^re-run judge-pass at the PR head/);
  }
});

test("a corrupt ledger behind a ci-carried act list refuses stale_act_list with the judge-pass recovery", async () => {
  const error = await catches(admitFixerItems(ciItems(), itemsIo({ files: new Set([ledgerAt(HEAD)]), ledgerError: "not json" })));
  assert.equal(error.refusal, "stale_act_list");
  assert.match(error.message, /^stale_act_list: not json; re-run judge-pass at the PR head/);
  assert.match(error.recovery, /judge-pass/);
});

// admitFixerItems: the operator focus source rules and the threads source

const THREADS = { ok: true, source: { type: "github", repo: REPO, pr: PR }, threads: [{ threadId: "T1", path: "src/a.mjs", line: 3, isOutdated: false, bodies: ["fix"] }] };
const threadItems = (over = {}) => items({ actListFile: undefined, threadsFile: "threads.json", source: { parsed: THREADS }, guardFile: undefined, guardParsed: undefined, ...over });

test("operator focus items need an act-list or threads source", async () => {
  const error = await catches(admitFixerItems(items({ actListFile: undefined, threadsFile: undefined, source: { parsed: { ok: true } }, operatorFocusRaw: focusOf([ACT.fingerprint, "x"]) }), itemsIo()));
  assert.ok(error instanceof OperatorFocusRefusal);
  assert.equal(error.message, "GATE-EXEC-OPERATOR-FOCUS: operator focus items need an --act-list-file or --threads-file source");
});

test("a fingerprint item on a threads source refuses, a round alone or an empty items array does not", async () => {
  const error = await catches(admitFixerItems(threadItems({ operatorFocusRaw: focusOf([ACT.fingerprint, "x"]) }), itemsIo()));
  assert.ok(error instanceof OperatorFocusRefusal);
  assert.equal(error.message, "GATE-EXEC-OPERATOR-FOCUS: operator focus items bind by fingerprint on an --act-list-file source; a --threads-file source takes only a round and items that name its thread ids");
  const dropped = await admitFixerItems(threadItems({ operatorFocusRaw: focusOf(["T1", "reject: no"]) }), itemsIo());
  assert.equal(dropped.operatorFocus, null);
  const round = await admitFixerItems(threadItems({ operatorFocusRaw: { round: "check the null guard" } }), itemsIo());
  assert.equal(round.operatorFocus.round, "check the null guard");
  const emptyItems = await admitFixerItems(threadItems({ operatorFocusRaw: { round: "x", items: [] } }), itemsIo());
  assert.equal(emptyItems.operatorFocus.round, "x");
});

test("a threads source that is no github capture for this repo and pr refuses with the capture recovery", async () => {
  const bad = [{ ...THREADS, source: { type: "github", repo: REPO, pr: PR + 1 } }, { ...THREADS, source: { type: "github", repo: "x/y", pr: PR } }, { ...THREADS, source: { type: "input", inputPath: "in.json" } }, { ...THREADS, source: { type: "stdin" } },
    { ...THREADS, ok: false }, { ...THREADS, threads: "T1" }, { ...THREADS, threads: [{ threadId: "T1" }] }, { ...THREADS, threads: [{ threadId: "T1", bodies: [] }] }, { ...THREADS, threads: [{ threadId: "T1", bodies: [1] }] }, []];
  for (const parsed of bad) {
    const error = await catches(admitFixerItems(threadItems({ source: { parsed } }), itemsIo()));
    assert.ok(error instanceof Refusal);
    assert.equal(error.message, `threads file threads.json is not a github-sourced capture-review-threads --unresolved --bodies file for ${REPO}#${PR}`, JSON.stringify(parsed));
    assert.equal(error.recovery, `dev-loops-run scripts/github/capture-review-threads.mjs --repo ${REPO} --pr ${PR} --unresolved --bodies --output <path>`);
  }
});

test("a threads source with a string pr (the CLI form) is admitted", async () => {
  const out = await admitFixerItems(threadItems({ pr: String(PR) }), itemsIo());
  assert.equal(out.source.parsed, THREADS);
});

test("a zero-thread capture needs an operator focus round; with one it is admitted", async () => {
  const empty = { ...THREADS, threads: [] };
  const error = await catches(admitFixerItems(threadItems({ source: { parsed: empty } }), itemsIo()));
  assert.ok(error instanceof Refusal);
  assert.match(error.message, /^--threads-file source with no unresolved thread needs an --operator-focus-file with a round: with neither there is nothing to fix; nothing was written$/);
  assert.match(error.recovery, /^Pass --operator-focus-file with a round naming the work/);
  const blankRound = await catches(admitFixerItems(threadItems({ source: { parsed: empty }, operatorFocusRaw: { round: "   " } }), itemsIo()));
  assert.match(blankRound.message, /needs an --operator-focus-file with a round/);
  const out = await admitFixerItems(threadItems({ source: { parsed: empty }, operatorFocusRaw: { round: "tighten the cap-round summary wording" } }), itemsIo());
  assert.equal(out.operatorFocus.round, "tighten the cap-round summary wording");
});

const HELD = ledgerFinding({ summary: "undecidable", pendingHumanDecision: true });
const gateThread = (threadId, finding) => ({ threadId, bodies: [buildFindingMarker({ fp: finding.fingerprint, severity: "high", angle: "correctness", round: 1 })] });

test("3056: a threads source never carries the thread of a pending human decision", async () => {
  const parsed = { ...THREADS, threads: [gateThread("T1", ACT), gateThread("T2", HELD)] };
  const out = await admitFixerItems(threadItems({ source: { parsed } }), itemsIo({ roundLogs: [{ findings: [HELD] }] }));
  assert.equal(out.source.read.path, "threads-decidable.json");
  assert.deepEqual(out.source.parsed.threads.map((t) => t.threadId), ["T1"]);
  // A newer round log without the marker releases the thread.
  const released = await admitFixerItems(threadItems({ source: { parsed } }), itemsIo({ roundLogs: [{ findings: [HELD] }, { findings: [{ ...HELD, pendingHumanDecision: undefined }] }] }));
  assert.equal(released.source.parsed, parsed);
});

const roundLog = (loggedAt, digest, findings) => ({ loggedAt, specAuthority: { specDigest: `sha256:${digest.repeat(64)}` }, findings });

test("3056: a newer round log at another spec digest releases a pending thread it does not name", async () => {
  const parsed = { ...THREADS, threads: [gateThread("T2", HELD)] };
  const out = await admitFixerItems(threadItems({ source: { parsed } }), itemsIo({ roundLogs: [roundLog("2026-11-01", "1", [HELD]), roundLog("2026-11-02", "2", [])] }));
  assert.equal(out.source.parsed, parsed);
  const focus = { items: [{ fingerprint: HELD.fingerprint, decision: "fix it" }] };
  const bound = await admitFixerItems(items({ operatorFocusRaw: focus }), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [HELD], roundLogs: [roundLog("2026-11-01", "1", [HELD]), roundLog("2026-11-02", "2", [])] }));
  assert.equal(bound.source.read.path, "act-list-focus.json");
});

test("3056: the newest round log by time decides across gates, and a log without findings is skipped", async () => {
  const parsed = { ...THREADS, threads: [gateThread("T2", HELD)] };
  // Listed per gate, so the older log comes last.
  const roundLogs = [roundLog("2026-11-02", "1", [HELD]), roundLog("2026-11-01", "1", [{ ...HELD, pendingHumanDecision: undefined }]), { loggedAt: "2026-11-03" }];
  const error = await catches(admitFixerItems(threadItems({ source: { parsed } }), itemsIo({ roundLogs })));
  assert.equal(error.refusal, "human_decision_pending");
});

test("3056: a capture of pending threads only refuses with the human-decision recovery", async () => {
  const parsed = { ...THREADS, threads: [gateThread("T2", HELD)] };
  const error = await catches(admitFixerItems(threadItems({ source: { parsed } }), itemsIo({ roundLogs: [{ findings: [HELD] }] })));
  assert.equal(error.refusal, "human_decision_pending");
  assert.equal(error.recovery, HUMAN_DECISION_RECOVERY);
});

test("3056: an operator focus item never adds a pending finding to the act list", async () => {
  const focus = { items: [{ fingerprint: HELD.fingerprint, decision: "fix it" }] };
  const error = await catches(admitFixerItems(items({ operatorFocusRaw: focus }), itemsIo({ files: new Set([ledgerAt(HEAD)]), findings: [HELD], roundLogs: [{ findings: [HELD] }] })));
  assert.equal(error.refusal, "human_decision_pending");
  assert.equal(error.recovery, HUMAN_DECISION_RECOVERY);
});
