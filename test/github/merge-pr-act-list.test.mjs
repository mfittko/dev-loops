import { test } from "bun:test";
import assert from "node:assert/strict";
import { mergePr } from "../../scripts/github/merge-pr.mts";
import { useMergeFake } from "../_helpers.mjs";
import { ciReadStub } from "./_replaced-run-fixture.mjs";
import { buildPreMergeGateCheck } from "../../scripts/github/detect-checkpoint-evidence.mts";

// Merge refuses a current-head pre_approval_gate ledger whose judge act list
// is not empty: the evidence probe's real buildPreMergeGateCheck names the
// open act items, and merge-pr surfaces them through gate_evidence.

const HEAD = "3f8a1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const MERGE_COMMIT = "aaaa1c9d2b7e4a6f0c5d8e1b3a7f2c9d5e8b1a4c";
const ACT_ITEM = { severity: "medium", angle: "correctness", summary: "retry loop never backs off", judgeDisposition: "act" };

function probeWithActList(openActItems) {
  const check = buildPreMergeGateCheck(
    {
      currentHeadSha: HEAD,
      draftGate: { visible: true, verdict: "clean" },
      preApprovalGateMarker: { visible: true, contractComplete: true, verdict: "clean", headSha: HEAD, sizeOutcome: "pass", sizeTouchesT1: false },
    },
    0,
    null,
    { required: false, gates: [], actList: { ledgerPath: "tmp/ledger.json", unreadable: null, unjudged: null, open: openActItems.length > 0 ? { path: "tmp/ledger.json", items: openActItems } : null } },
  );
  return async () => ({ ok: check.ok, sizeOutcome: "pass", touchesT1: false, currentHeadSha: HEAD, failures: check.failures });
}

function makeRuntime(detectEvidence) {
  const calls = { runChild: [] };
  const view = {
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    title: "fix: act list drives the review verdict",
    headRefOid: HEAD,
    baseRefName: "main",
    url: "https://github.com/mfittko/dev-loops/pull/5",
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    headRefName: "", baseRefOid: HEAD, isDraft: false, state: "OPEN", body: "", closingIssuesReferences: [],
  };
  const built = {
    calls,
    runtime: {
      env: { GH_TOKEN: "t", DEV_LOOPS_GH_STUB: "1" },
      ghJson: async (args) => {
        if (args[0] === "run" && args[1] === "list") return [];
        if (args.join(" ").includes("/pulls/") || args.join(" ").includes("/issues/")) return [];
        if (args.includes("mergeCommit,state")) return { mergeCommit: { oid: MERGE_COMMIT }, state: "MERGED" };
        return view;
      },
      runChild: async (cmd, args, env) => {
        const ciRead = ciReadStub(args, view);
        if (ciRead) return ciRead;
        calls.runChild.push({ cmd, args, env });
        return { stdout: args[1] === "merge" ? JSON.stringify({ sha: MERGE_COMMIT }) : "", stderr: "", code: 0 };
      },
      detectEvidence,
      fetchHeadDeclaredKeys: async () => [],
      // Copilot gate disabled (maxCopilotRounds 0): a head without a current-head
      // Copilot review converges via copilot_gate_disabled, isolating gate_evidence.
      fetchPrHead: () => {},
      readDevloopsSource: () => ({ ok: true, raw: null, path: ".devloops" }),
      isAncestor: () => true,
      detectOriginSlug: () => "mfittko/dev-loops",
      evaluateAdrTripwire: async () => ({ outcome: "pass" }),
      readMergeDiff: () => "",
      checkOperatorPathCommits: () => null,
      loadConfig: async () => ({ config: { autonomy: { humanMergeOnly: false }, refinement: { maxCopilotRounds: 0 } }, errors: [] }),
      cwd: process.cwd(),
      // No-op post-merge steps: the real ones would fast-forward and prune the test checkout.
      postMergeSteps: { fastForward: async () => null, worktreeCleanup: async () => null, actions: async () => null },
    },
  };
  useMergeFake(built.runtime);
  return built;
}

const OPTIONS = { repo: "mfittko/dev-loops", pr: 5, humanApprovedBy: "mfittko", method: "squash", stableRelease: false, standingAuthorization: true };

test("merge refuses a current-head pre_approval_gate ledger with open act items and names them", async () => {
  const { runtime, calls } = makeRuntime(probeWithActList([ACT_ITEM]));
  let threw = null;
  try { await mergePr(OPTIONS, runtime); } catch (e) { threw = e; }
  assert.ok(threw, "a non-empty act list must refuse");
  const gateEvidence = threw.mergePrFailure.failures.find((f) => f.precondition === "gate_evidence");
  assert.ok(gateEvidence, JSON.stringify(threw.mergePrFailure.failures));
  assert.match(threw.message, /judge act list is not empty in tmp\/ledger\.json \(1 open act item\(s\): \[medium\] retry loop never backs off\)/);
  assert.equal(calls.runChild.length, 0, "no merge with open act items");
});

test("merge passes gate_evidence once the act list is empty", async () => {
  const { runtime, calls } = makeRuntime(probeWithActList([]));
  const result = await mergePr(OPTIONS, runtime);
  assert.equal(result.ok, true);
  assert.equal(result.merged, true);
  assert.equal(result.copilotDisposition, "copilot_gate_disabled");
  assert.deepEqual(calls.runChild.map((c) => c.args.slice(0, 2).join(" ")), ["pr merge", "issue comment"]);
});
