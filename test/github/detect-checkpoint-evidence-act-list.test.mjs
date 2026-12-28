import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { shellQuote } from "@dev-loops/core/cli/primitives";

import { buildFanoutEnforcement, buildPreMergeGateCheck, parseDetectCheckpointEvidenceCliArgs } from "../../scripts/github/detect-checkpoint-evidence.mts";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-surface.mts";
import { rejectedFingerprints } from "../../scripts/loop/_operator-focus.mjs";
import { buildLogPath, writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";
import { writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { quarantineGateFindingsLog } from "../../scripts/github/quarantine-gate-findings-log.mts";
import { initGitFixture, spawnSyncTrusted } from "../_helpers.mjs";

// Merge's evidence probe refuses a current-head pre_approval_gate ledger whose
// judge act list is not empty, unreadable, or unjudged.

const HEAD = "abc1234def5678";
const CONFIG = { gates: { requireFanoutEvidence: true, draft: { required: true }, preApproval: { required: true } } };
const CONFIG_NO_FANOUT = { gates: { requireFanoutEvidence: false, draft: { required: true }, preApproval: { required: true } } };
const PA_MARKER = { visible: true, headSha: HEAD, executionMode: "fanout_fanin" };
const NO_DRAFT_MARKER = { visible: false };
const LEDGER_REL = buildLogPath({ repo: "owner/repo", pr: "42", gate: "pre_approval_gate", headSha: HEAD, tmpRoot: "tmp" });

function cleanEvidenceFor(headSha) {
  return {
    currentHeadSha: headSha,
    draftGate: { visible: true, verdict: "clean" },
    preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha, sizeOutcome: "pass", sizeTouchesT1: false },
  };
}

const ACT_ITEM = { severity: "medium", angle: "correctness", summary: "retry loop never backs off", judgeDisposition: "act" };
const REJECTED_ITEM = { severity: "low", angle: "docs", summary: "reword the heading", judgeDisposition: "reject" };

function actListEnforcement(actList) {
  return { required: false, gates: [], actList: { ledgerPath: "tmp/ledger.json", unreadable: null, open: null, unjudged: null, ...actList } };
}

test("buildPreMergeGateCheck refuses a non-empty act list and names the ledger and items", () => {
  const check = buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, actListEnforcement({ open: { path: "/w/tmp/ledger.json", items: [ACT_ITEM] } }));
  assert.equal(check.ok, false);
  assert.deepEqual(check.failures, [`pre_approval_gate: judge act list is not empty in /w/tmp/ledger.json (1 open act item(s): [medium] retry loop never backs off); fix each item and re-gate, or, for an item closed without a commit that the fixer did not decline, rerun the judge at this head, rewrite the ledger with --judge-verdict, and re-post the verdict; for an item the operator rejected, rerun with --operator-focus-file <path>; an operator \`defer\` does not close an item at this check, and the operator may change it to \`reject:\`; for an item the fixer declined, ask the operator for a \`reject:\` decision, record it in that file for the item's fingerprint (${fingerprintFinding(ACT_ITEM)}, in item order) and rerun with the flag (GATE-COMMENT-VERDICT-VALUES)`]);
});

test("the act-list check drops the act items the focus file rejects and keeps a deferred one with the reject: recovery", async () => {
  const deferredItem = { ...ACT_ITEM, summary: "deferred item" };
  await withLedgerRepos([{ findings: [ACT_ITEM, deferredItem] }], async (repo) => {
    const rejected = rejectedFingerprints({ items: [{ fingerprint: fingerprintFinding(ACT_ITEM), decision: "reject: not real" }, { fingerprint: fingerprintFinding(deferredItem), decision: "defer" }] });
    const { enforcement, check } = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, rejected);
    assert.deepEqual(enforcement.actList.open.items.map((f) => f.summary), ["deferred item"]);
    assert.ok(check.failures.some((f) => f.includes("1 open act item(s)") && f.includes("`reject:` decision")), JSON.stringify(check.failures));
    assert.ok(check.failures.some((f) => f.includes("an operator `defer` does not close an item at this check, and the operator may change it to `reject:`")), JSON.stringify(check.failures));
  });
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    const { check } = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, new Set([fingerprintFinding(ACT_ITEM)]));
    assert.equal(check.ok, true, JSON.stringify(check.failures));
  });
});

test("a rejected-only copy never shadows another checkout's copy with an open act item", async () => {
  const other = { ...ACT_ITEM, summary: "other copy item" };
  await withLedgerRepos([{ findings: [ACT_ITEM] }, { findings: [other] }], async (repo, roots) => {
    const { check } = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, new Set([fingerprintFinding(ACT_ITEM)]));
    const hit = check.failures.find((f) => f.includes("judge act list is not empty"));
    assert.ok(hit && hit.includes(path.join(roots[1], LEDGER_REL)), JSON.stringify(check.failures));
  });
});

test("the act list reports each dropped act item once, across copies, and none when nothing matches", async () => {
  const other = { ...ACT_ITEM, summary: "other item" };
  const rejected = new Set([fingerprintFinding(ACT_ITEM)]);
  await withLedgerRepos([{ findings: [ACT_ITEM, other] }], async (repo) => {
    const { enforcement } = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, rejected);
    assert.deepEqual(enforcement.actList.dropped, [fingerprintFinding(ACT_ITEM)]);
    const unmatched = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, new Set(["no-such-fingerprint"]));
    assert.deepEqual(unmatched.enforcement.actList.dropped, []);
  });
  await withLedgerRepos([{ findings: [ACT_ITEM] }, { findings: [ACT_ITEM, other] }], async (repo) => {
    const { enforcement } = await probe(repo, CONFIG_NO_FANOUT, PA_MARKER, rejected);
    assert.deepEqual(enforcement.actList.dropped, [fingerprintFinding(ACT_ITEM)]);
  });
});

test("a decline-closed act item with no operator closure keeps the failure and names the operator reject: recovery", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    // A decline lives on the gate thread only; the merge check does not read it.
    const { check } = await probe(repo, CONFIG_NO_FANOUT);
    assert.ok(check.failures.some((f) => f.includes("for an item the fixer declined, ask the operator for a `reject:` decision")), JSON.stringify(check.failures));
  });
});

const CLI = fileURLToPath(new URL("../../scripts/github/detect-checkpoint-evidence.mts", import.meta.url));
const runCli = (args, cwd) => spawnSyncTrusted(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 30_000 });

test("CLI: --operator-focus-file parses a path, refuses an empty one and is documented in --help", () => {
  const base = ["--repo", "owner/repo", "--pr", "1"];
  assert.equal(parseDetectCheckpointEvidenceCliArgs([...base, "--operator-focus-file", "tmp/f.json"]).operatorFocusFile, "tmp/f.json");
  assert.throws(() => parseDetectCheckpointEvidenceCliArgs([...base, "--operator-focus-file", " "]), /operator-focus-file/);
  assert.throws(() => parseDetectCheckpointEvidenceCliArgs([...base, "--operator-focus-file"]), /operator-focus-file/);
  const help = runCli(["--help"]).stdout;
  assert.match(help, /--operator-focus-file <path>.*reject:/s);
  assert.match(help, /\{ "ok": false, "error": "\.\.\.", "recovery": "\.\.\." \}\n\s*A missing or malformed --operator-focus-file/);
  assert.match(help, /^  1  .*missing or malformed focus file/m);
});

test("CLI: a missing or malformed focus file exits 1 with the gate check-operator-focus recovery", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-focus-"));
  try {
    const malformed = path.join(dir, "bad.json");
    await writeFile(malformed, "{not json", "utf8");
    for (const file of [path.join(dir, "focus $(x).json"), malformed]) {
      // A temp cwd, so the trust-config load never depends on the checkout's origin/HEAD.
      const result = runCli(["--repo", "owner/repo", "--pr", "1", "--operator-focus-file", file], dir);
      assert.equal(result.status, 1);
      const out = JSON.parse(result.stderr.trim().split("\n").pop());
      assert.match(out.error, /GATE-EXEC-OPERATOR-FOCUS/);
      assert.ok(out.recovery.includes(`gate check-operator-focus --operator-focus-file ${shellQuote(file)}`), out.recovery);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildPreMergeGateCheck passes once the act list is empty", () => {
  const check = buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, actListEnforcement({}));
  assert.equal(check.ok, true, JSON.stringify(check.failures));
});

test("skipFanoutLedgerCheck skips the act-list check like the other ledger checks", () => {
  const enforcement = actListEnforcement({ unreadable: { path: "/w/l.json" }, open: { path: "/w/l.json", items: [ACT_ITEM] } });
  const check = buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, enforcement, { skipFanoutLedgerCheck: true });
  assert.equal(check.ok, true, JSON.stringify(check.failures));
});

async function withLedgerRepos(ledgers, fn) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "dev-loops-act-list-")));
  try {
    const repo = path.join(base, "a");
    await mkdir(repo, { recursive: true });
    initGitFixture(repo);
    const roots = [repo];
    for (let i = 1; i < ledgers.length; i += 1) {
      const wt = path.join(base, `wt${i}`);
      execFileSync("git", ["worktree", "add", "-q", "-b", `wt${i}`, wt], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] });
      roots.push(await realpath(wt));
    }
    for (let i = 0; i < ledgers.length; i += 1) {
      if (ledgers[i] === undefined) continue;
      const ledgerPath = path.join(roots[i], LEDGER_REL);
      await mkdir(path.dirname(ledgerPath), { recursive: true });
      const body = typeof ledgers[i] === "string" ? ledgers[i] : JSON.stringify({ repo: "owner/repo", pr: 42, gate: "pre_approval_gate", headSha: HEAD, verdict: "clean", overallVerdict: "clean", executionMode: "fanout_fanin", ...ledgers[i] });
      await writeFile(ledgerPath, body, "utf8");
    }
    await fn(repo, roots);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function probe(repo, config = CONFIG, marker = PA_MARKER, rejectedActFps) {
  const enforcement = await buildFanoutEnforcement({
    repo: "owner/repo", pr: "42", currentHeadSha: HEAD,
    draftGateMarker: NO_DRAFT_MARKER, preApprovalGateMarker: marker, config, cwd: repo, rejectedActFps,
  });
  return { enforcement, check: buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, enforcement) };
}

test("buildFanoutEnforcement reads the current-head pre_approval_gate act list from the ledger", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM, REJECTED_ITEM] }], async (repo) => {
    const { enforcement, check } = await probe(repo);
    assert.deepEqual(enforcement.actList.open.items.map((f) => f.summary), ["retry loop never backs off"]);
    assert.equal(check.ok, false);
    assert.ok(check.failures.some((f) => f.includes("judge act list is not empty") && f.includes(LEDGER_REL) && f.includes("retry loop never backs off")), JSON.stringify(check.failures));
  });
});

test("buildFanoutEnforcement reports an empty act list when every finding is rejected or deferred", async () => {
  await withLedgerRepos([{ findings: [REJECTED_ITEM, { ...ACT_ITEM, judgeDisposition: "defer" }] }], async (repo) => {
    const { enforcement, check } = await probe(repo);
    assert.equal(enforcement.actList.open, null);
    assert.ok(!check.failures.some((f) => f.includes("judge act list")), JSON.stringify(check.failures));
  });
});

test("a malformed ledger fails closed with one unreadable-ledger failure", async () => {
  for (const body of ["{not json", JSON.stringify({ findings: "nope" })]) {
    await withLedgerRepos([body], async (repo, roots) => {
      const { check } = await probe(repo);
      const hits = check.failures.filter((f) => f.includes("judge act list"));
      assert.deepEqual(hits, [`pre_approval_gate: findings-log ledger is unreadable or malformed (${path.join(roots[0], LEDGER_REL)}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`]);
    });
  }
});

test("a missing ledger adds no act-list failure", async () => {
  await withLedgerRepos([undefined], async (repo) => {
    const { enforcement, check } = await probe(repo);
    assert.equal(enforcement.actList, undefined);
    assert.ok(!check.failures.some((f) => f.includes("judge act list")), JSON.stringify(check.failures));
    assert.ok(check.failures.some((f) => f.includes("no findings-log ledger exists")), JSON.stringify(check.failures));
  });
});

test("an unjudged fanout_fanin ledger with findings fails closed", async () => {
  await withLedgerRepos([{ findings: [REJECTED_ITEM, { severity: "medium", angle: "x", summary: "s" }] }], async (repo, roots) => {
    const { check } = await probe(repo);
    assert.ok(check.failures.includes(`pre_approval_gate: judge act list unknown in ${path.join(roots[0], LEDGER_REL)} (1 finding(s) carry no judge disposition); write the ledger with --judge-verdict (GATE-COMMENT-VERDICT-VALUES)`), JSON.stringify(check.failures));
  });
});

test("zero findings and inline rounds need no judge", async () => {
  const inlineMarker = { ...PA_MARKER, executionMode: "inline_single_agent" };
  const cases = [[{ findings: [] }, PA_MARKER], [{ executionMode: "inline_single_agent", findings: [{ severity: "low", angle: "x", summary: "s" }] }, inlineMarker]];
  for (const [ledger, marker] of cases) {
    await withLedgerRepos([ledger], async (repo) => {
      const { check } = await probe(repo, CONFIG_NO_FANOUT, marker);
      assert.ok(!check.failures.some((f) => f.includes("judge act list")), JSON.stringify(check.failures));
    });
  }
});

test("an unjudged ledger under a fanout_fanin marker fails closed whatever the ledger's own executionMode", async () => {
  for (const executionMode of [undefined, "inline_single_agent"]) {
    await withLedgerRepos([{ executionMode, findings: [{ severity: "medium", angle: "x", summary: "s" }] }], async (repo) => {
      const { check } = await probe(repo, CONFIG_NO_FANOUT);
      assert.ok(check.failures.some((f) => f.includes("judge act list unknown")), JSON.stringify(check.failures));
    });
  }
});

test("the act-list check runs when requireFanoutEvidence is disabled", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    const { enforcement, check } = await probe(repo, CONFIG_NO_FANOUT);
    assert.equal(enforcement.required, false);
    assert.equal(check.ok, false);
    assert.ok(check.failures.some((f) => f.includes("judge act list is not empty")), JSON.stringify(check.failures));
  });
  await withLedgerRepos([undefined], async (repo) => {
    const { enforcement, check } = await probe(repo, CONFIG_NO_FANOUT);
    assert.deepEqual(enforcement, { required: false, gates: [] });
    assert.equal(check.ok, true, JSON.stringify(check.failures));
  });
});

test("a checkout with an empty act list never shadows one with act items", async () => {
  await withLedgerRepos([{ findings: [REJECTED_ITEM] }, { findings: [ACT_ITEM] }], async (repo, roots) => {
    const { check } = await probe(repo);
    assert.equal(check.ok, false);
    const hit = check.failures.find((f) => f.includes("judge act list is not empty"));
    assert.ok(hit && hit.includes(path.join(roots[1], LEDGER_REL)), JSON.stringify(check.failures));
  });
});

test("only a visible current-head pre_approval_gate marker reads the act list", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    // An act-item ledger also exists at the old head, so only the head check keeps it out.
    const oldHead = "0ddba11c0ffee0";
    const oldLedger = path.join(repo, buildLogPath({ repo: "owner/repo", pr: "42", gate: "pre_approval_gate", headSha: oldHead, tmpRoot: "tmp" }));
    await writeFile(oldLedger, JSON.stringify({ executionMode: "fanout_fanin", findings: [ACT_ITEM] }), "utf8");
    for (const marker of [{ ...PA_MARKER, headSha: oldHead }, { ...PA_MARKER, visible: false }]) {
      const { enforcement, check } = await probe(repo, CONFIG_NO_FANOUT, marker);
      assert.equal(enforcement.actList, undefined);
      assert.ok(!check.failures.some((f) => f.includes("judge act list")), JSON.stringify(check.failures));
    }
  });
});

test("a judged copy never shadows an unjudged copy in another checkout", async () => {
  await withLedgerRepos([{ findings: [REJECTED_ITEM] }, { findings: [{ severity: "medium", angle: "x", summary: "s" }] }], async (repo, roots) => {
    const { check } = await probe(repo);
    assert.ok(check.failures.includes(`pre_approval_gate: judge act list unknown in ${path.join(roots[1], LEDGER_REL)} (1 finding(s) carry no judge disposition); write the ledger with --judge-verdict (GATE-COMMENT-VERDICT-VALUES)`), JSON.stringify(check.failures));
  });
});

test("a malformed copy fails closed even when another checkout's copy parses", async () => {
  await withLedgerRepos(["{not json", { findings: [] }], async (repo, roots) => {
    const { check } = await probe(repo);
    const hits = check.failures.filter((f) => f.includes("judge act list"));
    assert.deepEqual(hits, [`pre_approval_gate: findings-log ledger is unreadable or malformed (${path.join(roots[0], LEDGER_REL)}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`]);
  });
});

test("a disposition outside act/defer/reject is malformed in any execution mode", async () => {
  const inlineMarker = { ...PA_MARKER, executionMode: "inline_single_agent" };
  for (const judgeDisposition of ["bogus", " ", ""]) {
    for (const marker of [PA_MARKER, inlineMarker]) {
      await withLedgerRepos([{ findings: [REJECTED_ITEM, { ...ACT_ITEM, judgeDisposition }] }], async (repo, roots) => {
        const { check } = await probe(repo, CONFIG_NO_FANOUT, marker);
        const hits = check.failures.filter((f) => f.includes("judge act list"));
        assert.deepEqual(hits, [`pre_approval_gate: findings-log ledger is unreadable or malformed (${path.join(roots[0], LEDGER_REL)}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`]);
      });
    }
  }
});

test("a finding that is not an object or lacks a non-empty string summary, canonical severity, or angle is malformed in any execution mode", async () => {
  const inlineMarker = { ...PA_MARKER, executionMode: "inline_single_agent" };
  for (const bad of [null, "act", ["x"], { severity: "low", angle: "x" }, { severity: "low", angle: "x", summary: "" }, { severity: "low", angle: "x", summary: "  " },{ severity: "urgent", angle: "x", summary: "s" }, { severity: "low", summary: "s" }, { severity: "low", angle: " ", summary: "s" }]) {
    for (const marker of [PA_MARKER, inlineMarker]) {
      await withLedgerRepos([{ findings: [bad] }], async (repo, roots) => {
        const { check } = await probe(repo, CONFIG_NO_FANOUT, marker);
        const hits = check.failures.filter((f) => f.includes("judge act list"));
        assert.deepEqual(hits, [`pre_approval_gate: findings-log ledger is unreadable or malformed (${path.join(roots[0], LEDGER_REL)}); cannot verify the judge act list (GATE-COMMENT-VERDICT-VALUES)`]);
      });
    }
  }
});

// A carried pre_approval_gate verdict (ADR 0156) must not loosen the ADR 0089 act-list check:
// the ledger is read at the origin head (marker.carriedFrom), the same place an uncarried verdict reads it.
const CUR = "fedcba9876543210";
async function probeCarried(repo, marker) {
  const enforcement = await buildFanoutEnforcement({
    repo: "owner/repo", pr: "42", currentHeadSha: CUR,
    draftGateMarker: NO_DRAFT_MARKER, preApprovalGateMarker: marker, config: CONFIG, cwd: repo,
  });
  const evidence = { ...cleanEvidenceFor(CUR), preApprovalGateMarker: { ...cleanEvidenceFor(CUR).preApprovalGateMarker, carriedFrom: HEAD } };
  return { enforcement, check: buildPreMergeGateCheck(evidence, 0, null, enforcement) };
}

test("a carried marker with an open act item in the origin-head ledger blocks the merge", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    const { enforcement, check } = await probeCarried(repo, { ...PA_MARKER, carriedFrom: HEAD });
    assert.equal(enforcement.actList.open.items.length, 1);
    assert.ok(check.failures.some((f) => f.includes("judge act list is not empty")), JSON.stringify(check.failures));
  });
});

test("a carried marker with an empty act list in the origin-head ledger leaves the act-list check passing", async () => {
  await withLedgerRepos([{ findings: [REJECTED_ITEM] }], async (repo) => {
    const { enforcement, check } = await probeCarried(repo, { ...PA_MARKER, carriedFrom: HEAD });
    assert.equal(enforcement.actList.open, null);
    assert.ok(!check.failures.some((f) => f.includes("judge act list")), JSON.stringify(check.failures));
  });
});

test("an uncarried stale-head marker never supplies an act list", async () => {
  await withLedgerRepos([{ findings: [ACT_ITEM] }], async (repo) => {
    const { enforcement } = await probeCarried(repo, PA_MARKER);
    assert.equal(enforcement.actList, undefined);
  });
});

// The main checkout's log is read through its seal (ADR 0204); a linked-worktree copy is read as before.
const DRAFT_REL = buildLogPath({ repo: "owner/repo", pr: "42", gate: "draft_gate", headSha: HEAD, tmpRoot: "tmp" });
const sealFailure = (root, file, gate = "pre_approval_gate", head = HEAD) =>
  `${gate}: gate_artifact_out_of_band_write: ${file} was edited after its writer sealed it. Recovery: run \`dev-loops-run --repo-root ${shellQuote(root)} scripts/github/quarantine-gate-findings-log.mjs --repo owner/repo --pr 42 --gate ${gate} --prev-head ${head}\`, then rerun the \`gate write-findings-log\` command of that round in the lane worktree (when its files are gone, run the gate round again; for a draft_gate round on a ready PR, run \`pr convert-to-draft\` first), then rerun the merge check`;

async function writeSealedLog(root, rel, fields) {
  const file = path.join(root, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeSealed(file, JSON.stringify({ executionMode: "fanout_fanin", ...fields }));
  return file;
}
const editFile = async (file, from, to) => writeFile(file, (await readFile(file, "utf8")).replace(from, to), "utf8");

test("an edited pre_approval_gate log in the main checkout gives exactly one failure that names the recovery", async () => {
  await withLedgerRepos([undefined], async (repo) => {
    const file = await writeSealedLog(repo, LEDGER_REL, { findings: [REJECTED_ITEM] });
    assert.deepEqual((await probe(repo, CONFIG_NO_FANOUT)).check.failures, []);
    await writeSealedLog(repo, LEDGER_REL, { findings: [ACT_ITEM] });
    await editFile(file, '"act"', '"reject"');
    const { enforcement, check } = await probe(repo, CONFIG_NO_FANOUT);
    assert.deepEqual(check.failures, [sealFailure(repo, file)]);
    const skipped = buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, enforcement, { skipFanoutLedgerCheck: true });
    assert.equal(skipped.ok, true, JSON.stringify(skipped.failures));
  });
});

const DRAFT_CONFIG = { gates: { requireFanoutEvidence: true, requireFanoutProvenance: true, draft: { required: true, angles: [{ name: "scope", mandatory: true }, { name: "docs" }] }, preApproval: { required: true } } };

test("an edited draft_gate log gives one failure and no provenance or coverage failure, from the main or a linked checkout", async () => {
  await withLedgerRepos([undefined, undefined], async (repo, roots) => {
    const provenance = { distinctReviewers: 2, perAngle: [{ angle: "scope", reviewer: "a" }, { angle: "docs", reviewer: "b" }] };
    const file = await writeSealedLog(repo, DRAFT_REL, { findings: [], provenance });
    await editFile(file, /"perAngle":\[.*\]/, '"perAngle":[]');
    const assertOnlySealFailure = async () => {
      for (const cwd of roots) {
        const enforcement = await buildFanoutEnforcement({
          repo: "owner/repo", pr: "42", currentHeadSha: HEAD,
          draftGateMarker: { visible: true, headSha: HEAD, executionMode: "fanout_fanin" }, preApprovalGateMarker: NO_DRAFT_MARKER, config: DRAFT_CONFIG, cwd,
        });
        const { failures } = buildPreMergeGateCheck(cleanEvidenceFor(HEAD), 0, null, enforcement);
        assert.deepEqual(failures, [sealFailure(repo, file, "draft_gate")]);
      }
    };
    await assertOnlySealFailure();
    // A satisfying linked copy must not stop the read before the main copy.
    await writeSealedLog(roots[1], DRAFT_REL, { findings: [], provenance });
    await assertOnlySealFailure();
  });
});

test("an edited carried log names the head of the log, not the PR head", async () => {
  await withLedgerRepos([undefined], async (repo) => {
    const file = await writeSealedLog(repo, LEDGER_REL, { findings: [REJECTED_ITEM] });
    await editFile(file, '"reject"', '"act"');
    const { check } = await probeCarried(repo, { ...PA_MARKER, carriedFrom: HEAD });
    assert.ok(check.failures.includes(sealFailure(repo, file, "pre_approval_gate", HEAD)), JSON.stringify(check.failures));
  });
});

test("after the quarantine a rewrite at the same head is accepted", async () => {
  await withLedgerRepos([undefined, undefined], async (repo, roots) => {
    const head = "a".repeat(40);
    const options = { repo: "owner/repo", pr: "42", gate: "pre_approval_gate", headSha: head, verdict: "clean", findings: "[]" };
    const marker = { ...PA_MARKER, headSha: head, executionMode: "inline_single_agent" };
    const failures = async () => buildPreMergeGateCheck(cleanEvidenceFor(head), 0, null, await buildFanoutEnforcement({
      repo: "owner/repo", pr: "42", currentHeadSha: head, draftGateMarker: NO_DRAFT_MARKER, preApprovalGateMarker: marker, config: CONFIG_NO_FANOUT, cwd: repo,
    })).failures;
    await writeGateFindingsLog(options, { repoRoot: roots[1] });
    const file = path.join(repo, buildLogPath({ repo: "owner/repo", pr: "42", gate: "pre_approval_gate", headSha: head, tmpRoot: "tmp" }));
    await editFile(file, "clean", "clean ");
    assert.deepEqual(await failures(), [sealFailure(repo, file, "pre_approval_gate", head)]);
    await quarantineGateFindingsLog({ repo: "owner/repo", pr: 42, gate: "pre_approval_gate", prevHead: head, repoRoot: repo });
    await writeGateFindingsLog(options, { repoRoot: roots[1] });
    assert.deepEqual(await failures(), []);
  });
});

test("a log without its seal file is read as before", async () => {
  await withLedgerRepos([undefined], async (repo) => {
    const file = await writeSealedLog(repo, LEDGER_REL, { findings: [REJECTED_ITEM] });
    await rm(`${file}.seal`);
    assert.deepEqual((await probe(repo, CONFIG_NO_FANOUT)).check.failures, []);
  });
});

test("a mismatched copy in a linked worktree adds no seal failure", async () => {
  await withLedgerRepos([undefined, undefined], async (repo, roots) => {
    await writeSealedLog(repo, LEDGER_REL, { findings: [REJECTED_ITEM] });
    const copy = await writeSealedLog(roots[1], LEDGER_REL, { findings: [REJECTED_ITEM] });
    await editFile(copy, "heading", "title");
    assert.deepEqual((await probe(repo, CONFIG_NO_FANOUT)).check.failures, []);
  });
});
