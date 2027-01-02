// One judged round through `judge-pass` and through the findings log. Each row records every difference of the two results.
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spyOn, test } from "bun:test";
import { computeContentDigest, computeSpecDigest, specCriterionIds } from "@dev-loops/core/loop/spec-authority";

import { buildGateContextPath, buildGateEmitPlanPath, buildGateFaninLedgerPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { copilotBodyJudgePath } from "../../scripts/github/_copilot-body-disposition.mts";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { pullReceiptPath } from "../../scripts/github/_work-order-protocol.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { judgePassCli } from "../../scripts/loop/judge-pass.mts";
import { trustCommentFixtures, useGhBridge } from "../_helpers.mjs";
import { JUDGE_SPEC, bindEvidenceToPrBody, deliverJudge, seedJudgeSources, writeVerdictAfterPull } from "./_judge-delivery-fixture.mjs";

const { mkdir, mkdtemp, readFile, rm, utimes, writeFile } = fs;
const HEAD = "0123456789abcdef".padEnd(40, "0");
const REPO = "o/r";
const PR = 7;
const CONTENT = computeContentDigest("reviewed-impl");

const finding = (over = {}) => ({ severity: "medium", angle: "correctness", summary: "a defect", disposition: "unjudged", clusterId: 0, ...over });
const disposed = (over = {}) => ({ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "why", ...over });
const defer = (over = {}) => disposed({ disposition: "defer", followUpDraft: { title: "t", body: "b" }, ...over });
const decision = (outcome, over = {}) => ({ index: 0, outcome, rationale: "ok", ...over });
const conflict = (outcome) => decision(outcome, { conflictingCriteria: [specCriterionIds(JUDGE_SPEC)[0]] });
const compliant = (over = {}) => decision("valid_compliant", { authorizedRemediation: "x", defectClass: "c", siteQuery: "q", ...over });

async function ghStub() {
  const run = async (_cmd, args) => {
    if (args[0] === "pr" && args[1] === "view") return { code: 0, stdout: JSON.stringify({ body: "", closingIssuesReferences: [] }), stderr: "" };
    if (args[0] === "api") return { code: 0, stdout: JSON.stringify(trustCommentFixtures([[]])), stderr: "" };
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  useGhBridge(run);
  return { run };
}

const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error: error.message }));

/**
 * Emit and pull one judge work order, write the verdicts to its outputRefs, then run both commands over the same ledger.
 * `judgeFirst: false` runs the findings log before `judge-pass`. `content` is the content digest of the spec verdict and the identity file.
 * `beforeRun` runs after the verdicts are written. `judgeInput` may be a function of the judge plan.
 */
async function round({
  findings, dispositions, decisions, gate = "pre_approval_gate", overallVerdict = "findings_present", verdictHead = HEAD,
  prBody, nonGoals, config, specForLog = true, judgeFirst = true, prepare, afterDelivery, beforeRun, logInput, judgeInput, content = CONTENT,
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "judged-round-parity-"));
  try {
    if (config) await writeFile(path.join(dir, ".devloops"), config);
    const write = async (name, value) => {
      await writeFile(path.join(dir, name), JSON.stringify(value));
      return name;
    };
    await write("ledger.json", { overallVerdict, findings });
    const spec = { ...JUDGE_SPEC, ...(nonGoals ? { nonGoals } : {}) };
    await write("spec.json", spec);
    const sources = await seedJudgeSources(dir, { repo: REPO, pr: PR, gate, headSha: HEAD, findingsFile: "ledger.json", specFile: "spec.json", contentDigest: CONTENT });
    if (prBody) await bindEvidenceToPrBody(dir, sources, prBody);
    await prepare?.(dir);
    const { plan, receiptTmpRoot } = await deliverJudge(dir, sources);
    await afterDelivery?.(plan, dir);
    const [judgeVerdict, specVerdict] = plan.workOrder.outputRefs;
    await writeVerdictAfterPull(judgeVerdict, JSON.stringify({
      headSha: verdictHead, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] }, dispositions,
    }));
    const identity = { specDigest: computeSpecDigest(spec), headSha: HEAD, contentDigest: content };
    const criteria = specCriterionIds(spec);
    if (decisions) {
      await writeVerdictAfterPull(specVerdict, JSON.stringify({ ...identity, decisions: decisions.map((d) => ({ ...identity, checkedCriteria: criteria, ...d })) }));
      await write("identity.json", { ...identity, checkedCriteria: criteria });
    }
    await beforeRun?.(plan, dir);
    const judgeLedger = path.join(dir, "enriched.json");
    const runJudge = async () => {
      const deps = await ghStub();
      const result = await outcome(judgePassCli(
        {
          repo: REPO, pr: String(PR), gate, headSha: HEAD, findingsFile: "ledger.json", judgeVerdict, judgePlan: plan.planPath, ledgerOut: judgeLedger,
          ...(decisions ? { specFile: "spec.json", contentDigest: CONTENT, specAuthorityVerdict: specVerdict } : {}),
          ...(typeof judgeInput === "function" ? judgeInput(plan) : judgeInput),
        },
        { repoRoot: dir, receiptTmpRoot, ...deps },
      ));
      if (result.error !== undefined) return result;
      if (!result.value.ok) return { error: result.value.reason };
      return { value: JSON.parse(await readFile(judgeLedger, "utf8")) };
    };
    const runLog = () => outcome(writeGateFindingsLog(
      {
        repo: REPO, pr: PR, gate, headSha: HEAD, verdict: overallVerdict, judgeVerdict, tmpRoot: path.join(dir, "log"),
        ...(decisions && specForLog ? { specAuthority: "identity.json" } : {}),
        findingsFile: "ledger.json", ...logInput,
      },
      { repoRoot: dir },
    ).then((written) => written.log));
    const first = await (judgeFirst ? runJudge() : runLog());
    const second = await (judgeFirst ? runLog() : runJudge());
    return judgeFirst ? { judge: first, log: second } : { judge: second, log: first };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Each field of each finding and each verdict field that the two results do not share, as [judge-pass, findings log]. */
function differences({ judge, log }) {
  assert.equal(judge.error, undefined, "judge-pass");
  assert.equal(log.error, undefined, "findings log");
  const left = judge.value;
  const right = log.value;
  const out = {};
  assert.equal(right.findings.length, left.findings.length);
  for (const [i, a] of left.findings.entries()) {
    const b = right.findings[i];
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) out[`${i}.${key}`] = [a[key], b[key]];
    }
  }
  assert.equal(right.verdict, right.overallVerdict);
  for (const key of ["overallVerdict", "overallVerdictBasis", "scopeDrift"]) {
    if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) out[key] = [left[key], right[key]];
  }
  return out;
}

/** The fingerprint `judge-pass` stamps and the log of a fan-out round does not. */
const stamp = (i, f) => ({ [`${i}.fingerprint`]: [fingerprintFinding(f), undefined] });
// The log runs as a fan-out round: an inline round stamps its own fingerprint and runs no judge.
// No mandatory angle, so a fan-out ledger needs no provenance here.
const optional = (...names) => names.map((name) => `      - { name: ${name}, enabled: false }\n`).join("");
const FANOUT = `version: 1\ngates:\n  preApproval:\n    angles:\n${optional("pr-checklist", "holistic")}  draft:\n    angles:\n${optional("holistic", "pr-description", "gate-evidence")}`;
const fanout = (scenario) => ({ config: FANOUT, ...scenario, logInput: { executionMode: "fanout_fanin", ...scenario.logInput } });
const run = (scenario) => round(fanout(scenario));

test("an act and a defer: judge-pass stamps fingerprints and the deferral target", async () => {
  const findings = [finding(), finding({ summary: "later", clusterId: 1 })];
  assert.deepEqual(differences(await run({ findings, dispositions: [disposed(), defer({ index: 1 })] })), {
    ...stamp(0, findings[0]),
    ...stamp(1, findings[1]),
    "1.followUpIssueNumber": [PR, undefined],
  });
});

for (const [name, item, disposition, input, expected, basis] of [
  ["open low act", finding({ severity: "low" }), disposed(), "clean", "findings_present", "judged"],
  ["only rejected", finding(), disposed({ disposition: "reject" }), "findings_present", "clean", "judged"],
  ["only evidence", finding({ remedyKind: "evidence_only" }), disposed(), "findings_present", "clean", "judged"],
  ["blocked despite rejection", finding(), disposed({ disposition: "reject" }), "blocked", "blocked", "severity"],
]) {
  test(`round verdict: ${name} gives both ledgers ${expected} (${basis})`, async () => {
    const result = await run({ findings: [item], overallVerdict: input, dispositions: [disposition] });
    assert.deepEqual(differences(result), stamp(0, item));
    assert.equal(result.judge.value.overallVerdict, expected);
    assert.equal(result.judge.value.overallVerdictBasis, basis);
  });
}

test("round verdict: judge-pass --ledger-out preserves the fan-in verdict for the log's explicit check", async () => {
  const scenario = { findings: [finding()], dispositions: [disposed({ disposition: "reject" })] };
  const fromJudge = (verdict, prepare) => run({ ...scenario, prepare, logInput: { findingsFile: "enriched.json", verdict } });
  for (const verdict of ["findings_present", "clean"]) {
    const { judge, log } = await fromJudge(verdict);
    assert.equal(log.error, undefined);
    assert.equal(judge.value.faninVerdict, "findings_present");
    assert.deepEqual([judge.value.overallVerdict, judge.value.overallVerdictBasis], ["clean", "judged"]);
    assert.deepEqual([log.value.verdict, log.value.overallVerdict, log.value.overallVerdictBasis], ["clean", "clean", "judged"]);
  }
  assert.match((await fromJudge("blocked")).log.error, /contradicts .*pass the consolidator's computed round verdict or the composed "clean"/);
  for (const [sealed, verdict, accepted] of [
    [true, "findings_present", true],
    [false, "clean", true],
    [false, "findings_present", false],
  ]) {
    // Change the seal after its read settles, before the reader resumes. Only the bytes read count.
    let changed = false;
    let spy;
    try {
      const { log } = await run({
        ...scenario, logInput: { findingsFile: "copy.json", verdict },
        beforeRun: async (plan, dir) => {
          const file = path.join(dir, "copy.json");
          const text = JSON.stringify({ findings: scenario.findings, overallVerdict: "clean", faninVerdict: "findings_present", judgeExecution: plan.executionIdentity });
          if (sealed) await writeSealed(file, text);
          else await writeFile(file, text);
          spy = spyOn(fs, "readFile").mockImplementation(async (name, ...args) => {
            if (name !== `${file}.seal` || changed) return readFile(name, ...args);
            try {
              return await readFile(name, ...args);
            } finally {
              changed = true;
              if (sealed) await rm(name);
              else await writeSealed(file, `${text}\n`);
            }
          });
        },
      });
      assert.equal(changed, true);
      if (accepted) assert.equal(log.value?.verdict, "clean", log.error);
      else assert.match(log.error, /contradicts the wrapper's "overallVerdict" "clean"/);
    } finally {
      spy?.mockRestore();
    }
  }
  for (const overallVerdict of ["invalid", "clean"]) {
    let file;
    const keyed = await fromJudge("findings_present", async (dir) => {
      file = path.join(dir, buildGateFaninLedgerPath({ repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" }));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ overallVerdict }));
    });
    assert.ok(keyed.log.error.includes(`keyed fan-in ledger ${file}`), keyed.log.error);
    assert.match(keyed.log.error, overallVerdict === "clean" ? /contradicts .*"clean".*pass the consolidator's computed round verdict/ : /"overallVerdict" must be one of: .*invalid/);
  }
});

test("round verdict: without a judge the log keeps the severity verdict", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "unjudged-round-"));
  try {
    const { log } = await writeGateFindingsLog({
      repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD, verdict: "findings_present", tmpRoot: dir,
      findings: JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ severity: "high" })] }),
    }, { repoRoot: dir });
    assert.deepEqual([log.verdict, log.overallVerdict, log.overallVerdictBasis], ["findings_present", "findings_present", "severity"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an act on a blocking finding of a clean ledger: judge-pass refuses, the log composes findings_present", async () => {
  for (const overallVerdict of ["clean", " Clean "]) {
    const { judge, log } = await run({ findings: [finding({ severity: "high" })], overallVerdict, dispositions: [disposed()] });
    assert.match(judge.error, /clean verdict is invalid/);
    assert.equal(log.value.verdict, "findings_present");
  }
});

test("input shape: the log normalizes a finding, drops an unknown field and adds the disposition", async () => {
  const { disposition: _unused, ...raw } = finding({ severity: " medium ", summary: " padded ", note: "kept by judge-pass" });
  assert.deepEqual(differences(await run({ findings: [raw], dispositions: [disposed()] })), {
    ...stamp(0, raw),
    "0.disposition": [undefined, "unjudged"],
    "0.note": ["kept by judge-pass", undefined],
    "0.severity": [" medium ", "medium"],
    "0.summary": [" padded ", "padded"],
  });
});

test("input validation: only the log refuses a finding without an angle and a partly stamped ledger", async () => {
  const noAngle = await run({ findings: [finding({ angle: undefined })], dispositions: [disposed()] });
  assert.equal(noAngle.judge.error, undefined);
  assert.match(noAngle.log.error, /angle is required/);
  const { clusterId: _unused, ...unstamped } = finding({ summary: "other" });
  const partly = await run({ findings: [finding(), unstamped], dispositions: [disposed(), disposed({ index: 1 })] });
  assert.equal(partly.judge.error, undefined);
  assert.match(partly.log.error, /clusterId must be set on every finding or on none/);
});

test("verdict head: only judge-pass refuses a verdict of another head", async () => {
  const stale = "f".repeat(40);
  for (const [verdictHead, disposition, item] of [
    [HEAD, "reject", finding()],
    [stale, "reject", finding()],
    [stale, "act", finding()],
    [stale, "reject", finding({ judgeDisposition: "reject", judgeReason: "earlier" })],
  ]) {
    const { judge, log } = await run({ findings: [item], verdictHead, dispositions: [disposed({ disposition })] });
    if (verdictHead === HEAD) {
      assert.deepEqual(differences({ judge, log }), stamp(0, finding()));
      assert.deepEqual([log.value.verdict, log.value.overallVerdictBasis], ["clean", "judged"]);
    } else {
      assert.match(judge.error, /does not match current head.*re-run the judge at the current head/);
      assert.deepEqual([log.value.verdict, log.value.overallVerdict, log.value.overallVerdictBasis], ["findings_present", "findings_present", "severity"]);
      assert.deepEqual(log.value.findings, [item]);
      assert.equal(log.value.scopeDrift, undefined);
    }
  }
});

test("delivery evidence: only judge-pass refuses a verdict outside the work order's outputRef", async () => {
  const copy = async (dir) => {
    await writeFile(path.join(dir, "copy.json"), JSON.stringify({
      headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] }, dispositions: [disposed()],
    }));
  };
  const { judge, log } = await run({ findings: [finding()], dispositions: [disposed()], prepare: copy, judgeInput: { judgeVerdict: "copy.json" }, logInput: { judgeVerdict: "copy.json" } });
  assert.match(judge.error, /is not the judge work order's outputRef/);
  assert.equal(log.value.findings[0].judgeDisposition, "act");
});

test("judge execution stamp: only the log refuses an input of another judge execution", async () => {
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed()],
    logInput: { findingsFile: "stamped.json" },
    prepare: (dir) => writeFile(path.join(dir, "stamped.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding()], judgeExecution: "j1-ab" })),
  });
  assert.equal(judge.error, undefined);
  assert.match(log.error, /ledger_out_execution_mismatch/);
});

test("emit plan: only the log requires its fan-in ledger and refuses an unreadable plan", async () => {
  const round = { repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" };
  const corrupt = (withFanin) => async (dir) => {
    const file = path.join(dir, buildGateEmitPlanPath(round));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{");
    if (withFanin) await writeFile(path.join(dir, buildGateFaninLedgerPath(round)), JSON.stringify({ overallVerdict: "findings_present" }));
  };
  for (const [withFanin, refusal] of [[false, /emit plan .* exists but the keyed fan-in ledger/], [true, /emit plan .* could not be read\/parsed/]]) {
    const { judge, log } = await run({ findings: [finding()], dispositions: [disposed()], prepare: corrupt(withFanin) });
    assert.equal(judge.error, undefined);
    assert.match(log.error, refusal);
  }
});

test("an earlier pending mark: both commands drop it", async () => {
  const findings = [finding({ pendingHumanDecision: true })];
  const result = await run({ findings, dispositions: [disposed()] });
  assert.deepEqual(differences(result), stamp(0, findings[0]));
  assert.equal(result.judge.value.findings[0].pendingHumanDecision, undefined);
});

test("an unknown resurfaces fingerprint: only the log drops it", async () => {
  const findings = [finding()];
  assert.deepEqual(differences(await run({ findings, dispositions: [disposed({ resurfaces: "0".repeat(16) })] })), {
    ...stamp(0, findings[0]),
    "0.resurfaces": ["0".repeat(16), undefined],
  });
});

test("a defer past the round cap: only the log records capClosed", async () => {
  const prior = async (dir) => {
    const context = path.join(dir, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD }));
    await writeFile(context, JSON.stringify({ ...JSON.parse(await readFile(context, "utf8")), baseFreshness: { base: "main" } }));
    for (const [root, head] of [["log", "1"], ["log", "2"], ["tmp", "1"], ["tmp", "2"]]) {
      const folder = path.join(dir, root, "gate-findings", "o-r", `pr-${PR}`);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, `draft_gate-${head.repeat(40)}.json`), JSON.stringify({
        repo: REPO, pr: PR, gate: "draft_gate", headSha: head.repeat(40), verdict: "findings_present", loggedAt: `2026-11-0${head}T00:00:00.000Z`, findings: [],
      }));
    }
  };
  const findings = [finding()];
  const result = await run({
    findings, gate: "draft_gate", dispositions: [defer()], prepare: prior,
    config: `${FANOUT}    maxReviewRounds: 1\n`, judgeInput: { tmpRoot: "log" },
  });
  const diff = differences(result);
  assert.deepEqual(diff, {
    ...stamp(0, findings[0]),
    "0.capClosed": [undefined, result.log.value.findings[0].capClosed],
    "0.followUpIssueNumber": [PR, undefined],
  });
  assert.equal(result.log.value.findings[0].capClosed.judgeDisposition, "defer");
});

const CLOSES = "Closes #10\n\n## Non-goals\n\n- Reopen #10 on merge: later slices remain.\n";
const swap = disposed({ fix: "Replace `Closes #10` with `Refs #10` in the PR body." });

test("both writers protect the pinned closing reference on raw and enriched input", async () => {
  const findings = [finding()];
  for (const [proposal, disposition, verdict] of [[disposed({ fix: "Keep `Closes #10` in the PR body." }), "act", "findings_present"], [swap, "reject", "clean"]]) {
    const result = await run({ findings, prBody: CLOSES, dispositions: [proposal] });
    assert.deepEqual(differences(result), stamp(0, findings[0]));
    const { value } = result.log;
    assert.deepEqual([value.findings[0].judgeDisposition, value.verdict, value.overallVerdictBasis], [disposition, verdict, "judged"]);
    if (proposal === swap) assert.match(value.findings[0].judgeReason, /^closing_ref_kept/);
  }
  const later = finding({ summary: "later", clusterId: 1 });
  const judged = await run({
    findings: [...findings, later], prBody: CLOSES, dispositions: [swap, defer({ index: 1 })], logInput: { findingsFile: "judged.json" },
    prepare: (dir) => writeFile(path.join(dir, "judged.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [
      { ...finding(), judgeDisposition: "reject", judgeReason: "carried" },
      { ...later, judgeDisposition: "defer", followUpDraft: defer().followUpDraft, followUpIssueNumber: PR },
    ] })),
  });
  assert.equal(judged.log.value.findings[0].judgeDisposition, "reject");
  assert.equal(judged.log.value.findings[0].judgeReason, "carried");
  assert.equal(judged.log.value.findings[1].followUpIssueNumber, PR);
  for (const { value } of [judged.log, judged.judge]) assert.deepEqual([value.overallVerdict, value.overallVerdictBasis], ["clean", "judged"]);
});

test("a closing-reference removal that also conflicts with the spec: both commands apply linkage first", async () => {
  const findings = [finding()];
  for (const findingsFile of ["ledger.json", "enriched.json"]) {
    const result = await run({ findings, prBody: CLOSES, dispositions: [swap], decisions: [conflict("finding_conflicts")], logInput: { findingsFile } });
    assert.deepEqual(differences(result), findingsFile === "ledger.json" ? stamp(0, findings[0]) : {});
    for (const { value } of [result.log, result.judge]) {
      assert.deepEqual([value.overallVerdict, value.overallVerdictBasis], ["clean", "judged"]);
      assert.match(value.findings[0].judgeReason, /^closing_ref_kept/);
    }
  }
});

test("a compliant site remedy clears inherited evidence_only in both ledgers; only judge-pass copies the scope", async () => {
  for (const item of [finding(), finding({ remedyKind: "evidence_only" }), finding({ remedyKind: "pr_body" })]) {
    const result = await run({ findings: [item], dispositions: [disposed()], decisions: [compliant()] });
    assert.deepEqual(differences(result), {
      ...stamp(0, item),
      "0.authorizedRemediation": ["x", undefined],
      "0.defectClass": ["c", undefined],
      "0.defectKind": ["other", undefined],
      "0.siteQuery": ["q", undefined],
      ...(item.remedyKind === "pr_body" ? { "0.remedyKind": [undefined, "pr_body"] } : {}),
    });
    assert.equal(result.log.value.findings[0].remedyKind, item.remedyKind === "pr_body" ? "pr_body" : undefined);
    assert.equal(result.log.value.overallVerdict, "findings_present");
    assert.equal(result.log.value.overallVerdictBasis, "judged");
  }
});

test("a rejected remedy: only judge-pass marks it", async () => {
  const findings = [finding()];
  const diff = differences(await run({ findings, dispositions: [disposed()], decisions: [conflict("remediation_conflicts")] }));
  assert.deepEqual(Object.keys(diff), ["0.fingerprint", "0.judgeRationale", "0.remediationRejected"]);
  assert.match(diff["0.judgeRationale"][0], /^spec-authority remediation_conflicts/);
  assert.equal(diff["0.judgeRationale"][1], "why");
});

test("spec source: a log without --spec-authority applies no spec outcome", async () => {
  const findings = [finding()];
  const diff = differences(await run({ findings, dispositions: [disposed()], decisions: [conflict("finding_conflicts")], specForLog: false }));
  assert.deepEqual(diff["0.judgeDisposition"], ["reject", "act"]);
  assert.deepEqual(diff.overallVerdict, ["clean", "findings_present"]);
});

test("an open human decision: judge-pass stops and records it, the log before that record writes the round", async () => {
  const { judge, log } = await run({ findings: [finding()], dispositions: [disposed()], decisions: [decision("spec_cannot_decide")], judgeFirst: false });
  assert.match(judge.error, /SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT/);
  assert.equal(log.value.findings[0].pendingHumanDecision, true);
});

test("a ledger that holds the pinned appended cluster: judge-pass refuses it, the log pins from the prefix", async () => {
  const body = async (dir) => {
    const file = copilotBodyJudgePath({ tmpRoot: path.join(dir, "tmp"), repo: REPO, pr: PR, headSha: HEAD });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "body", recommendation: "fix" }] }));
    await writeFile(path.join(dir, "appended.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding(), finding({ angle: "copilot-body", summary: "body", clusterId: 1 })] }));
  };
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed(), disposed({ index: 1 })], prepare: body,
    judgeInput: { findingsFile: "appended.json" }, logInput: { findingsFile: "appended.json" },
  });
  assert.match(judge.error, /is not the ledger the judge work order pinned/);
  assert.equal(log.value.findings.length, 2);
});

test("both ledgers count an appended open act at any severity but ignore evidence_only", async () => {
  const appended = async (extra) => {
    const body = async (dir) => {
      const file = copilotBodyJudgePath({ tmpRoot: path.join(dir, "tmp"), repo: REPO, pr: PR, headSha: HEAD });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ angle: "copilot-body", findings: [{ severity: "high", summary: "body", recommendation: "fix", ...extra }] }));
    };
    const { judge, log } = await run({
      findings: [finding()], overallVerdict: "clean", prepare: body,
      dispositions: [disposed({ disposition: "reject" }), disposed({ index: 1 })],
    });
    return [judge.value.overallVerdict, log.value.overallVerdict, log.value.verdict];
  };
  assert.deepEqual(await appended({ remedyKind: "evidence_only" }), ["clean", "clean", "clean"]);
  assert.deepEqual(await appended({}), ["findings_present", "findings_present", "findings_present"]);
  assert.deepEqual(await appended({ severity: "low" }), ["findings_present", "findings_present", "findings_present"]);
});

test("a blocking evidence_only act of a clean ledger with a compliant remedy without a kind: only judge-pass refuses", async () => {
  const { judge, log } = await run({
    findings: [finding({ severity: "high", remedyKind: "evidence_only" })], overallVerdict: "clean",
    dispositions: [disposed()], decisions: [compliant()],
  });
  assert.match(judge.error, /clean verdict is invalid/);
  assert.equal(log.value.verdict, "findings_present");
});

test("criterion ids: judge-pass wants the criteria of the spec file, the log those of the identity file", async () => {
  const checkedCriteria = [specCriterionIds(JUDGE_SPEC)[0]];
  const identity = { specDigest: computeSpecDigest(JUDGE_SPEC), headSha: HEAD, contentDigest: CONTENT, checkedCriteria };
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed()], decisions: [compliant({ checkedCriteria })],
    prepare: (dir) => writeFile(path.join(dir, "subset.json"), JSON.stringify(identity)), logInput: { specAuthority: "subset.json" },
  });
  assert.match(judge.error, /SPEC-AUTHORITY-WHOLE-SPEC-EVAL/);
  assert.equal(log.value.findings[0].judgeDisposition, "act");
});

test("no judge plan: only judge-pass refuses a verdict outside a judge execution", async () => {
  const copy = (dir) => writeFile(path.join(dir, "copy.json"), JSON.stringify({
    headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "r", driftedAreas: [] }, dispositions: [disposed()],
  }));
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed()], prepare: copy, afterDelivery: (plan) => rm(plan.planPath),
    judgeInput: { judgeVerdict: "copy.json", judgePlan: undefined }, logInput: { judgeVerdict: "copy.json" },
  });
  assert.match(judge.error, /--judge-plan is required/);
  assert.equal(log.value.findings[0].judgeDisposition, "act");
});

test("wrapper verdict: both writers normalize before composition, only the log refuses an unknown word", async () => {
  const findings = [finding()];
  const padded = await run({ findings, overallVerdict: " Findings_Present ", dispositions: [disposed({ disposition: "reject" })] });
  assert.deepEqual(differences(padded), stamp(0, findings[0]));
  assert.equal(padded.judge.value.overallVerdict, "clean");
  assert.equal(padded.judge.value.overallVerdictBasis, "judged");
  const { judge, log } = await run({ findings, overallVerdict: "bogus", dispositions: [disposed()], logInput: { verdict: "findings_present" } });
  assert.equal(judge.value.overallVerdict, "bogus");
  assert.equal("overallVerdictBasis" in judge.value, false);
  assert.match(log.error, /"overallVerdict" must be one of/);
});

test("an absent sibling spec verdict: the log writes the round, judge-pass refuses", async () => {
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed()], logInput: { specAuthority: "judge-fixture/identity.json" },
    judgeInput: (plan) => ({ specFile: "spec.json", contentDigest: CONTENT, specAuthorityVerdict: plan.workOrder.outputRefs[1] }),
  });
  assert.match(judge.error, /spec-authority-verdict\.json/);
  assert.equal(log.value.findings[0].judgeDisposition, "act");
});

test("spec source: judge-pass without --spec-file applies no spec outcome, the log with --spec-authority does", async () => {
  const findings = [finding()];
  const diff = differences(await run({
    findings, dispositions: [disposed()], decisions: [conflict("finding_conflicts")],
    judgeInput: { specFile: undefined, contentDigest: undefined, specAuthorityVerdict: undefined },
  }));
  assert.deepEqual(Object.keys(diff), ["0.fingerprint", "0.judgeDisposition", "0.judgeRationale", "0.judgeReason", "overallVerdict"]);
  assert.deepEqual(diff.overallVerdict, ["findings_present", "clean"]);
  assert.deepEqual(diff["0.judgeDisposition"], ["act", "reject"]);
});

test("seal mismatch on a verdict file: only judge-pass refuses", async () => {
  for (const i of [0, 1]) {
    const { judge, log } = await run({
      findings: [finding()], dispositions: [disposed()], decisions: [compliant()],
      beforeRun: (plan) => writeFile(`${plan.workOrder.outputRefs[i]}.seal`, `${"0".repeat(64)}\n`),
    });
    assert.match(judge.error, /gate_artifact_out_of_band_write/);
    assert.equal(log.value.findings[0].judgeDisposition, "act");
  }
});

test("pinned authority: only judge-pass refuses a content digest the judge work order does not pin", async () => {
  const content = computeContentDigest("other-impl");
  const { judge, log } = await run({
    findings: [finding()], dispositions: [disposed()], decisions: [compliant()], content, judgeInput: { contentDigest: content },
  });
  assert.match(judge.error, /differ from the judge work order's pinned authority/);
  assert.equal(log.value.findings[0].judgeDisposition, "act");
});

test("delivery checks: only judge-pass refuses a retired round, a missing receipt, a stale or superseded verdict and an unpinned ledger", async () => {
  const later = "2999-01-01T00:00:00.000Z";
  const early = new Date("2000-01-01T00:00:00.000Z");
  const cases = [
    [/retired as r1/, {
      beforeRun: async (_plan, dir) => {
        const folder = path.join(dir, "tmp", "retired-gate-rounds", HEAD, "r1");
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, "retirement.json"), JSON.stringify({ gate: "pre_approval_gate", retiredAt: later }));
      },
    }],
    [/receipt_missing/, { beforeRun: (plan, dir) => rm(pullReceiptPath(path.join(dir, "tmp"), plan.workOrderRef, plan.executionIdentity)) }],
    [/result_predates_pull/, { beforeRun: (plan) => utimes(plan.workOrder.outputRefs[0], early, early) }],
    [/is not the current emission/, {
      beforeRun: async (plan) => {
        const folder = path.join(path.dirname(path.dirname(plan.planPath)), `pre_approval_gate-${"f".repeat(40)}`);
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, "judge-emit-plan.json"), JSON.stringify({ roundId: "j9999999999999-ff", workOrderRef: "judge:newer" }));
      },
    }],
    [/is not the ledger the judge work order pinned/, {
      prepare: (dir) => writeFile(path.join(dir, "other.json"), JSON.stringify({ overallVerdict: "findings_present", findings: [finding({ summary: "changed" })] })),
      judgeInput: { findingsFile: "other.json" }, logInput: { findingsFile: "other.json" },
    }],
  ];
  for (const [refusal, scenario] of cases) {
    const { judge, log } = await run({ findings: [finding()], dispositions: [disposed()], ...scenario });
    assert.match(judge.error, refusal);
    assert.equal(log.value?.findings[0].judgeDisposition, "act", String(refusal));
  }
});

test("an open human decision with a decidable act left: both commands continue", async () => {
  const findings = [finding(), finding({ summary: "other", clusterId: 1 })];
  const diff = differences(await run({
    findings, dispositions: [disposed(), disposed({ index: 1 })], decisions: [decision("spec_cannot_decide"), compliant({ index: 1 })],
  }));
  assert.deepEqual(Object.keys(diff), ["0.fingerprint", "1.authorizedRemediation", "1.defectClass", "1.defectKind", "1.fingerprint", "1.siteQuery"]);
});

test("an inline_single_agent log stamps the fingerprint judge-pass stamps", async () => {
  const findings = [finding()];
  const { judge, log } = await round({ findings, dispositions: [disposed()] });
  assert.equal(log.value.findings[0].fingerprint, fingerprintFinding(findings[0]));
  assert.deepEqual(differences({ judge, log }), {});
});

// Judge-pass refuses an edited plan by its digest, so only the log reads these two plans.
const editPlan = (edit) => async (plan) => {
  const stored = JSON.parse(await readFile(plan.planPath, "utf8"));
  edit(stored.workOrder);
  await writeFile(plan.planPath, JSON.stringify(stored));
};

test("a plan with second-model ids and malformed reads: the log names the wrong identity", async () => {
  const { log } = await run({
    findings: [finding()], dispositions: [disposed()],
    beforeRun: editPlan((order) => Object.assign(order, { secondModelClusterIds: [1], requiredReads: {}, target: { ...order.target, repo: "x/y" } })),
  });
  assert.match(log.error, /is not the judge plan for o\/r#7/);
});

test("a plan with a non-iterable secondModelClusterIds: the log refuses the spec verdict", async () => {
  const { log } = await run({
    findings: [finding()], dispositions: [disposed()], decisions: [compliant()],
    beforeRun: editPlan((order) => Object.assign(order, { secondModelClusterIds: false })),
  });
  assert.match(log.error, /spec-authority verdict .* failed validation/);
});
