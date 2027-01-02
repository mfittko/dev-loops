import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { listOpenActItems } from "@dev-loops/core/loop/gate-fanin";
import { composeRoundVerdict } from "@dev-loops/core/loop/gate-verdict";
import { computeContentDigest, computeSpecDigest, specCriterionIds, validateSpecAuthorityVerdict } from "@dev-loops/core/loop/spec-authority";
import { withoutCopilotBodyDecision } from "../../scripts/github/_copilot-body-disposition.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";

// The durable ledger carries the judge pass's spec-authority finding_conflicts
// reject, so the posted verdict and merge do not block on that finding.

const HEAD = "abc1234567890abcdef000000000000000000000";
const SPEC = { acceptanceCriteria: ["Ship the act-list check"], definitionOfDone: ["verify passes"], nonGoals: ["No judge rule change"] };
const specDigest = computeSpecDigest(SPEC);
const contentDigest = computeContentDigest("reviewed");
const criterionIds = specCriterionIds(SPEC);
const LEDGER = path.join("gate-findings", "owner-repo", "pr-42", `draft_gate-${HEAD}.json`);

function decision(index, outcome, extra = {}) {
  return { index, outcome, specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds, rationale: "r", ...extra };
}

async function withCase({ siblingVerdict, identity = { specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds } }, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-spec-authority-"));
  try {
    const judgeVerdict = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha: HEAD,
      scopeDrift: { verdict: "within_scope", rationale: "in scope", driftedAreas: [] },
      dispositions: [
        { index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevant" },
        { index: 1, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevant" },
      ],
    }), "utf8");
    if (siblingVerdict !== undefined) {
      await writeFile(path.join(tmpDir, "spec-authority-verdict.json"), JSON.stringify(siblingVerdict), "utf8");
    }
    const specAuthority = path.join(tmpDir, "identity.json");
    await writeFile(specAuthority, JSON.stringify(identity), "utf8");
    const run = () => writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "scope", summary: "conflicts with the spec" },
        { severity: "low", angle: "docs", summary: "valid gap" },
      ]),
      judgeVerdict, specAuthority, tmpRoot: tmpDir,
    });
    await fn({ run, ledgerPath: path.join(tmpDir, LEDGER), tmpDir });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const VERDICT = {
  specDigest, headSha: HEAD, contentDigest,
  decisions: [
    decision(0, "finding_conflicts", { conflictingCriteria: [criterionIds[0]] }),
    decision(1, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" }),
  ],
};

test("a finding_conflicts finding judged act lands in the ledger as reject", async () => {
  await withCase({ siblingVerdict: VERDICT }, async ({ run, ledgerPath }) => {
    await run();
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(findings.map((f) => f.judgeDisposition), ["reject", "act"]);
    assert.match(findings[0].judgeRationale, /^spec-authority finding_conflicts: rejected against the spec \(was relevance-act\)/);
    assert.match(findings[0].judgeReason, /^finding_conflicts /);
    assert.equal(composeRoundVerdict("clean", [findings[0]]).verdict, "clean");
  });
});

test("a pr_scope identity with a finding_conflicts sibling on scope:1 persists every finding with its judgeDisposition", async () => {
  const scopeSpec = { acceptanceCriteria: [], definitionOfDone: [], nonGoals: [], specKind: "pr_scope", scope: ["Fixes reload.", "- keep the build"] };
  const scopeIds = specCriterionIds(scopeSpec);
  assert.deepEqual(scopeIds, ["scope:0", "scope:1"]);
  const scopeDigest = computeSpecDigest(scopeSpec);
  const scopeDecision = (index, outcome, extra = {}) => ({ index, outcome, specDigest: scopeDigest, headSha: HEAD, contentDigest, checkedCriteria: scopeIds, rationale: "r", ...extra });
  const siblingVerdict = {
    specDigest: scopeDigest, headSha: HEAD, contentDigest,
    decisions: [
      scopeDecision(0, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" }),
      scopeDecision(1, "finding_conflicts", { conflictingCriteria: ["scope:1"] }),
    ],
  };
  await withCase({ siblingVerdict, identity: { specDigest: scopeDigest, headSha: HEAD, contentDigest, checkedCriteria: scopeIds } }, async ({ run, ledgerPath }) => {
    await run();
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(findings.length, 2, "every finding is persisted");
    assert.deepEqual(findings.map((f) => f.judgeDisposition), ["act", "reject"]);
    assert.match(findings[1].judgeRationale, /^spec-authority finding_conflicts/);
  });
});

test("a cluster-keyed sibling decision covers every member; a conflicting member decision refuses", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-cluster-"));
  try {
    const judgeVerdict = path.join(tmpDir, "judge-verdict.json");
    await writeFile(judgeVerdict, JSON.stringify({
      headSha: HEAD,
      scopeDrift: { verdict: "within_scope", rationale: "in scope", driftedAreas: [] },
      dispositions: [{ index: 0, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevant" }],
    }), "utf8");
    const specAuthority = path.join(tmpDir, "identity.json");
    await writeFile(specAuthority, JSON.stringify({ specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds }), "utf8");
    const compliant = (index) => decision(index, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" });
    const run = () => writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "docs", summary: "gap", clusterId: 0 },
        { severity: "low", angle: "docs", summary: "same gap", clusterId: 0 },
      ]),
      judgeVerdict, specAuthority, tmpRoot: tmpDir,
    });
    const sibling = path.join(tmpDir, "spec-authority-verdict.json");
    await writeFile(sibling, JSON.stringify({ ...VERDICT, decisions: [compliant(0)] }), "utf8");
    await run();
    await access(path.join(tmpDir, LEDGER));
    await writeFile(sibling, JSON.stringify({ ...VERDICT, decisions: [compliant(0), decision(1, "finding_conflicts", { conflictingCriteria: [criterionIds[0]] })] }), "utf8");
    await assert.rejects(run(), /\[spec_authority_cluster_conflict\]/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("an absent sibling spec-authority verdict keeps the judge dispositions", async () => {
  await withCase({}, async ({ run, ledgerPath }) => {
    await run();
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(findings.map((f) => f.judgeDisposition), ["act", "act"]);
  });
});

test("a mismatched or invalid sibling spec-authority verdict fails closed and writes no ledger", async () => {
  const otherHead = "def1234567890abcdef000000000000000000000";
  for (const [siblingVerdict, pattern] of [
    [{ ...VERDICT, headSha: otherHead, decisions: VERDICT.decisions.map((d) => ({ ...d, headSha: otherHead })) }, /headSha .* does not match --spec-authority/],
    [{ ...VERDICT, decisions: [VERDICT.decisions[0]] }, /failed validation/],
  ]) {
    await withCase({ siblingVerdict }, async ({ run, ledgerPath }) => {
      await assert.rejects(run(), pattern);
      await assert.rejects(access(ledgerPath));
    });
  }
});

test("a spec_cannot_decide sibling decision lands as a pending open act item and the clean verdict persists as findings_present (issue 3056)", async () => {
  const siblingVerdict = { ...VERDICT, decisions: [VERDICT.decisions[0], decision(1, "spec_cannot_decide")] };
  await withCase({ siblingVerdict }, async ({ run, ledgerPath }) => {
    await run();
    const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(ledger.verdict, "findings_present");
    assert.equal(ledger.findings[1].pendingHumanDecision, true);
    assert.match(ledger.findings[1].judgeRationale, /^spec-authority spec_cannot_decide: pending human spec decision — relevant$/);
    assert.deepEqual(listOpenActItems(ledger.findings), [ledger.findings[1]]);
  });
});

test("a --rejudge-same-round write adds remedyKind pr_body beside a pending item and keeps its mark (issue 3056)", async () => {
  const siblingVerdict = { ...VERDICT, decisions: [decision(0, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" }), decision(1, "spec_cannot_decide")] };
  await withCase({ siblingVerdict }, async ({ run, ledgerPath, tmpDir }) => {
    await run();
    const [decidable, pending] = JSON.parse(await readFile(ledgerPath, "utf8")).findings;
    await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "findings_present",
      findings: JSON.stringify([{ ...decidable, remedyKind: "pr_body" }, pending]),
      rejudgeSameRound: true, tmpRoot: tmpDir,
    });
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(findings.map((f) => [f.remedyKind, f.pendingHumanDecision]), [["pr_body", undefined], [undefined, true]]);
  });
});

test("a judged write drops an input pending mark that the new spec-authority verdict does not repeat (issue 3056)", async () => {
  await withCase({ siblingVerdict: VERDICT }, async ({ ledgerPath, tmpDir }) => {
    await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "clean",
      findings: JSON.stringify([
        { severity: "low", angle: "scope", summary: "conflicts with the spec" },
        { severity: "low", angle: "docs", summary: "valid gap", pendingHumanDecision: true },
      ]),
      judgeVerdict: path.join(tmpDir, "judge-verdict.json"), specAuthority: path.join(tmpDir, "identity.json"), tmpRoot: tmpDir,
    });
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.equal(findings[1].pendingHumanDecision, undefined);
  });
});

test("an evidence-only valid_compliant sibling decision leaves zero open act items in the ledger", async () => {
  const siblingVerdict = {
    ...VERDICT,
    decisions: [
      decision(0, "valid_compliant", { authorizedRemediation: "confirm from CI", remedyKind: "evidence_only" }),
      decision(1, "valid_compliant", { authorizedRemediation: "confirm from CI", remedyKind: "evidence_only" }),
    ],
  };
  await withCase({ siblingVerdict }, async ({ run, ledgerPath }) => {
    await run();
    const { findings } = JSON.parse(await readFile(ledgerPath, "utf8"));
    assert.deepEqual(findings.map((f) => f.remedyKind), ["evidence_only", "evidence_only"]);
    assert.equal(listOpenActItems(findings).length, 0);
    assert.equal(composeRoundVerdict("clean", findings).verdict, "clean");
  });
});

test("check-judge-decision and the ledger writer agree on matcher rejectedForms", async () => {
  const { runCli: main } = await import("../../scripts/loop/check-judge-decision.mts");
  const matcher = (rejectedForms) => ({
    ...VERDICT,
    decisions: [
      VERDICT.decisions[0],
      decision(1, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q", defectKind: "matcher", acceptedForms: ["1"], rejectedForms }),
    ],
  });
  for (const [rejectedForms, ok] of [[["", "abc"], true], [[" 12 "], true], [[], false], [["a", 5], false]]) {
    await withCase({ siblingVerdict: matcher(rejectedForms) }, async ({ run, tmpDir }) => {
      const out = [];
      const saved = process.exitCode;
      try {
        await main(["--file", path.join(tmpDir, "spec-authority-verdict.json")], { stdout: { write: (s) => out.push(s) }, stderr: { write() {} } });
      } finally {
        process.exitCode = saved;
      }
      assert.equal(JSON.parse(out.join("")).ok, ok);
      if (ok) await run();
      else await assert.rejects(run(), /failed validation/);
    });
  }
});

test("a sibling spec-authority verdict over the findings read only writes the ledger with an active Copilot pin (issue 3080 AC11)", async () => {
  const { createHash } = await import("node:crypto");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-spec-copilot-"));
  try {
    const body = JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "Refs list drops entries", recommendation: "parse both forms" }] });
    await writeFile(path.join(tmpDir, "body.json"), body);
    const workOrder = {
      target: { repo: "owner/repo", pr: 42 }, roundIdentity: { gate: "draft_gate", headSha: HEAD }, headSha: HEAD, copilotBodyClusterId: 1,
      requiredReads: [{ kind: "copilot-body-feedback", path: path.join(tmpDir, "body.json"), sha256: createHash("sha256").update(body).digest("hex") }],
    };
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify({ roundId: "j1730000000000-deadbeef", workOrder }));
    const execDir = path.join(tmpDir, "j1730000000000-deadbeef");
    await mkdir(execDir, { recursive: true });
    const act = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevant" });
    await writeFile(path.join(execDir, "judge-verdict.json"), JSON.stringify({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [act(0), act(1)] }));
    // judge-pass accepts a spec-authority verdict that covers the findings read only (index 0), so the writer must too.
    await writeFile(path.join(execDir, "spec-authority-verdict.json"), JSON.stringify({ ...VERDICT, decisions: [decision(0, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" })] }));
    const specAuthority = path.join(tmpDir, "identity.json");
    await writeFile(specAuthority, JSON.stringify({ specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds }));
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "clean",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "gap", clusterId: 0 }]),
      judgeVerdict: path.join(execDir, "judge-verdict.json"), specAuthority, tmpRoot: tmpDir,
    });
    const { findings } = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(findings.find((f) => f.angle === "copilot-body").judgeDisposition, "act");
    assert.equal(findings.find((f) => f.angle === "scope").judgeDisposition, "act");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a sibling spec-authority verdict that also decides the pinned Copilot cluster is accepted and the decision dropped (issue 3148)", async () => {
  const { createHash } = await import("node:crypto");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-findings-spec-copilot-"));
  try {
    const body = JSON.stringify({ angle: "copilot-body", findings: [{ severity: "medium", summary: "Refs list drops entries", recommendation: "parse both forms" }] });
    await writeFile(path.join(tmpDir, "body.json"), body);
    const workOrder = {
      target: { repo: "owner/repo", pr: 42 }, roundIdentity: { gate: "draft_gate", headSha: HEAD }, headSha: HEAD, copilotBodyClusterId: 1,
      requiredReads: [{ kind: "copilot-body-feedback", path: path.join(tmpDir, "body.json"), sha256: createHash("sha256").update(body).digest("hex") }],
    };
    await writeFile(path.join(tmpDir, "judge-emit-plan.json"), JSON.stringify({ roundId: "j1730000000000-deadbeef", workOrder }));
    const execDir = path.join(tmpDir, "j1730000000000-deadbeef");
    await mkdir(execDir, { recursive: true });
    const act = (index) => ({ index, disposition: "act", title: "t", detail: "d", fix: "f", reason: "r", rationale: "relevant" });
    await writeFile(path.join(execDir, "judge-verdict.json"), JSON.stringify({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "ok", driftedAreas: [] }, dispositions: [act(0), act(1)] }));
    // judge-pass accepts a spec-authority verdict that covers the findings read only (index 0), so the writer must too.
    await writeFile(path.join(execDir, "spec-authority-verdict.json"), JSON.stringify({ ...VERDICT, decisions: [decision(0, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" }), decision(1, "valid_compliant", { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" })] }));
    const specAuthority = path.join(tmpDir, "identity.json");
    await writeFile(specAuthority, JSON.stringify({ specDigest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds }));
    const result = await writeGateFindingsLog({
      repo: "owner/repo", pr: 42, gate: "draft_gate", headSha: HEAD, verdict: "clean",
      findings: JSON.stringify([{ severity: "low", angle: "scope", summary: "gap", clusterId: 0 }]),
      judgeVerdict: path.join(execDir, "judge-verdict.json"), specAuthority, tmpRoot: tmpDir,
    });
    const { findings } = JSON.parse(await readFile(result.path, "utf8"));
    assert.equal(findings.find((f) => f.angle === "copilot-body").judgeDisposition, "act");
    assert.equal(findings.find((f) => f.angle === "scope").judgeDisposition, "act");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

// Issue 4171: an open human-decision record blocks every later round while the spec digest is unchanged.
const OTHER_HEAD = "def4567890abcdef000000000000000000000000";
async function writeRecord(tmpDir, { gate = "pre_approval_gate", headSha = OTHER_HEAD, digest = specDigest } = {}) {
  const dir = path.join(tmpDir, "gate-human-decisions", "owner-repo", "pr-42");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${gate}-${headSha}.json`), JSON.stringify({ repo: "owner/repo", pr: 42, gate, headSha, specDigest: digest, findings: [{ fingerprint: "0123456789abcdef", rationale: "spec contradicts itself" }] }));
}
const identityFile = async (tmpDir, digest = specDigest) => {
  const file = path.join(tmpDir, "identity.json");
  await writeFile(file, JSON.stringify({ specDigest: digest, headSha: HEAD, contentDigest, checkedCriteria: criterionIds }));
  return file;
};
const skippedRound = async (tmpDir, { gate = "draft_gate", digest, specAuthority = true } = {}) => writeGateFindingsLog({
  repo: "owner/repo", pr: 42, gate, headSha: HEAD, verdict: "clean", findings: "[]", tmpRoot: tmpDir,
  ...(specAuthority ? { specAuthority: await identityFile(tmpDir, digest) } : {}),
});
async function assertRefused(promise, tmpDir, { recordGate, recordHead, writeGate = "draft_gate" }) {
  const error = await promise.then(() => null, (e) => e);
  assert.ok(error, "the write is refused");
  assert.match(error.message, new RegExp(`${recordGate} at ${recordHead}: 0123456789abcdef spec contradicts itself`));
  assert.match(error.recovery, /^operator: answer the decision in an Acceptance criteria, Definition of done, Non-goals or scope row of the spec, then rerun the round$/);
  assert.doesNotMatch(error.recovery, /dev-loops-run|--/);
  await assert.rejects(access(path.join(tmpDir, "gate-findings", "owner-repo", "pr-42", `${writeGate}-${HEAD}.json`)));
}

for (const [label, head] of [["another head", OTHER_HEAD], ["its own head", HEAD]]) {
  test(`an open human-decision record at ${label} refuses a skipped-judge round, and an answered spec writes the log (issue 4171)`, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-human-decision-"));
    try {
      await writeRecord(tmpDir, { headSha: head });
      await assertRefused(skippedRound(tmpDir), tmpDir, { recordGate: "pre_approval_gate", recordHead: head });
      // The spec answered: another digest is inert, and the findings log is written (the rejudge path).
      assert.ok((await skippedRound(tmpDir, { digest: `sha256:${"a".repeat(64)}` })).path);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test(`an open human-decision record at ${label} refuses a judged round whose open act items are all pending and writes no log (issue 4171)`, async () => {
    const siblingVerdict = { ...VERDICT, decisions: [decision(0, "spec_cannot_decide"), decision(1, "spec_cannot_decide")] };
    await withCase({ siblingVerdict }, async ({ run, tmpDir }) => {
      await writeRecord(tmpDir, { headSha: head });
      await assertRefused(run(), tmpDir, { recordGate: "pre_approval_gate", recordHead: head });
    });
  });

  test(`an open human-decision record at ${label} lets a judged round with a decidable act item write its log (issue 3056)`, async () => {
    await withCase({ siblingVerdict: VERDICT }, async ({ run, tmpDir, ledgerPath }) => {
      await writeRecord(tmpDir, { headSha: head });
      await run();
      assert.equal(JSON.parse(await readFile(ledgerPath, "utf8")).verdict, "findings_present");
    });
  });
}

test("a draft_gate record blocks a pre_approval_gate write (issue 4171)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-human-decision-"));
  try {
    await writeRecord(tmpDir, { gate: "draft_gate" });
    await assertRefused(skippedRound(tmpDir, { gate: "pre_approval_gate" }), tmpDir, { recordGate: "draft_gate", recordHead: OTHER_HEAD, writeGate: "pre_approval_gate" });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a review write reads no human-decision record (issue 4171)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gate-human-decision-"));
  try {
    await writeRecord(tmpDir);
    assert.ok((await skippedRound(tmpDir, { gate: "review", specAuthority: true })).path);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("withoutCopilotBodyDecision drops only the pinned cluster index, so any other out-of-range decision is still refused (issue 3148)", () => {
  const read = { kind: "copilot-body-feedback", path: "body.json", sha256: "0".repeat(64) };
  const valid = { authorizedRemediation: "fix it", defectClass: "c", siteQuery: "q" };
  const verdictAt = (index) => ({ ...VERDICT, decisions: [decision(index, "valid_compliant", valid)] });
  const validate = (verdict) => validateSpecAuthorityVerdict(verdict, { findingsCount: 1, criterionIds, clusterIds: [0] });
  // No pinned read: the verdict is unchanged, so a decision at N (the findings count) is refused.
  const unpinned = verdictAt(1);
  assert.equal(withoutCopilotBodyDecision(unpinned, { copilotBodyClusterId: 1, requiredReads: [] }), unpinned);
  assert.throws(() => validate(withoutCopilotBodyDecision(unpinned, { copilotBodyClusterId: 1, requiredReads: [] })), /out of range/);
  // Pinned read at cluster 1: a decision at 1 is dropped, a decision at cluster + 1 is kept and refused.
  const pinned = { copilotBodyClusterId: 1, requiredReads: [read] };
  assert.deepEqual(withoutCopilotBodyDecision(verdictAt(1), pinned).decisions, []);
  assert.throws(() => validate(withoutCopilotBodyDecision(verdictAt(2), pinned)), /out of range/);
});
