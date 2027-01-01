// Startup and envelope of every route strategy, with the shipped settings and with the settings of this
// repository. Record again only for an intended change: UPDATE_RECORDED=1. The default stop rules and the
// envelope check of each reconcile start were recorded later, against the commit before the next-action
// code took effect (2b9cabd5d).
import assert from "node:assert/strict";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { buildDevLoopHandoffEnvelope, deriveGateConfig, validateHandoffEnvelope } from "@dev-loops/core/loop/handoff-envelope";
import { INTERNAL_DEV_LOOP_STRATEGY } from "@dev-loops/core/loop/public-dev-loop-routing-contract";
import { buildResolveDevLoopStartupResult, ownershipGateAppliesToStrategy, withClaimRunContext } from "../../scripts/loop/resolve-dev-loop-startup.mts";
import { claimRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mts";
import { initGitFixture, resolverTestEnv, runNode, withTempDir, writeGhStub } from "../_helpers.mjs";

const STARTUP = path.resolve("scripts/loop/resolve-dev-loop-startup.mts");
const FIXTURE = path.resolve("test/fixtures/recorded/strategy-table.json");
const HEAD = "a".repeat(40);

const pr = { kind: "pr", pr: 7 };
const issue = { kind: "issue", issue: 7 };
const state = (target, actor, status = "active") => ({ target, ownership: actor, nextActor: actor, status, authorization: "authorized" });
const onPr = (actor, status, extra = {}) => ({ currentState: state(pr, actor, status), artifactState: "open", ...extra });
const onIssue = (extra = {}) => ({ currentState: state(issue, "copilot"), artifactState: "not_applicable", issueLinkageResolution: "resolved_no_open_pr", issueReadiness: "ready", ...extra });

const INPUTS = {
  local_implementation: { currentState: state({ kind: "local_branch", branch: "feature" }, "local"), artifactState: "not_applicable" },
  issue_intake: onIssue(),
  copilot_pr_followup: onPr("copilot"),
  external_pr_followup: onPr("external_human"),
  reviewer_fixer: onPr("reviewer"),
  wait_watch: onPr("copilot", "waiting"),
  final_approval: onPr("copilot", "approval_ready", { gateReviewEvidence: { currentHeadSha: HEAD, preApprovalGate: { visible: true, headSha: HEAD, verdict: "clean" } } }),
  ui_review: onPr("copilot", "active", { intent: "review_pr_ui" }),
  ux_refine: onIssue({ intent: "refine_issue_ux" }),
  review: onPr("copilot", "active", { intent: "review_pr" }),
};

const ENVELOPE_ACCEPTED = {
  specChangeReadFailed: true,
  noCleanGrill: true,
  worktreeIsolation: true,
  runContextSymlink: false,
  claimOutsideLinkedWorktree: false,
  runnerClaimHeld: false,
  // It names no target, so no envelope is built at all.
  configLoadFailed: "handoff-envelope: resolver output must include a valid target kind",
  router: true,
};

async function record(settings, cwd) {
  const rows = {};
  for (const [strategy, input] of Object.entries(INPUTS)) {
    const start = (env) => buildResolveDevLoopStartupResult({ loopState: "active", ...input }, {
      env: { CLAUDECODE: "1", ...env }, cwd, config: settings, fetch: false,
      resolveHasNewerMerge: async () => ({ stale: false, pending: null, reason: null }),
    });
    const startup = await start({ DEVLOOPS_WORKTREE_BYPASS: "1" });
    assert.equal(startup.selectedStrategy, strategy);
    // `cwd` is no Git checkout, so only a strategy with the startup isolation check refuses here.
    const isolationRefused = (await start({})).bundleKind === "needs_reconcile";
    const { gateConfig, ...envelope } = buildDevLoopHandoffEnvelope(startup, settings, {}, { repoSlug: "o/r", repoRoot: "/repo", env: { CLAUDECODE: "1" } }, new Date(0));
    // The gate settings are no trait of a strategy and change with `.devloops`.
    assert.deepEqual(gateConfig, deriveGateConfig(settings, envelope.currentGate));
    rows[strategy] = { ownershipGate: ownershipGateAppliesToStrategy(strategy), isolationRefused, startup, envelope };
  }
  return JSON.parse(JSON.stringify(rows));
}

// One reconcile start of each caller that builds a `needs_reconcile` startup result.
async function reconcileStarts(root) {
  const start = (input, env = {}) => buildResolveDevLoopStartupResult({ loopState: "active", ...input }, {
    env: { CLAUDECODE: "1", ...env }, cwd: root, config: {}, fetch: false,
    resolveHasNewerMerge: async () => ({ stale: false, pending: null, reason: null }),
  });
  const claimed = (cwd) => withClaimRunContext({ ok: true, selectedStrategy: "copilot_pr_followup", bundle: { executionMode: "bounded_handoff", activeArtifact: pr } }, { claim: true, env: {}, cwd, pr: 7 });

  const lane = path.join(root, "symlinked");
  await mkdir(path.join(lane, ".pi"), { recursive: true });
  await writeFile(path.join(lane, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
  await symlink(path.join(root, "elsewhere"), path.join(lane, ".pi", "dev-loop-run-context.json"));

  const repo = path.join(root, "repo");
  await mkdir(repo);
  initGitFixture(repo, { remote: "git@github.com:o/r.git" });
  const cli = async (args, entries) => {
    const stub = await writeGhStub(root, entries, { matchMode: "claims" });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_RUN_ID: "lane-run" }), CLAUDECODE: "1" };
    const run = await runNode(STARTUP, args, { cwd: repo, env });
    assert.equal(run.code, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  await claimRunnerOwnership({ repo: "o/r", pr: 7, runId: "other-run", cwd: repo });
  const runnerClaim = await cli(["--pr", "7", "--claim"], [
    { assertArgs: ["pr", "view", "7"], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "", isDraft: false }) },
    { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
  ]);
  await writeFile(path.join(repo, ".devloops"), "version: 1\nnoSuchKey: true\n");

  return {
    specChangeReadFailed: await start({ ...onIssue(), issueReadinessReason: "spec_change_read_failed" }),
    noCleanGrill: await start({ ...onIssue(), issueReadinessReason: "no_grill" }),
    worktreeIsolation: await start(INPUTS.local_implementation),
    runContextSymlink: claimed(lane),
    claimOutsideLinkedWorktree: claimed(root),
    runnerClaimHeld: runnerClaim,
    configLoadFailed: await cli(["--pr", "7"], []),
    router: await start({ currentState: state(pr, "copilot"), artifactState: "merged" }),
  };
}

test("the envelope check gives the recorded answer for the reconcile result of each caller", async () => {
  await withTempDir(async (root) => {
    const actual = Object.fromEntries(Object.entries(await reconcileStarts(root)).map(([caller, startup]) => {
      assert.equal(startup.bundle.bundleKind, "needs_reconcile", caller);
      try {
        return [caller, validateHandoffEnvelope(buildDevLoopHandoffEnvelope(startup, {}, {}, { repoSlug: "o/r", repoRoot: root, env: { CLAUDECODE: "1" } })).ok];
      } catch (error) {
        return [caller, error.message];
      }
    }));
    assert.deepEqual(actual, ENVELOPE_ACCEPTED);
  });
});

test("startup and envelope of every strategy give the recorded answers", async () => {
  assert.deepEqual(Object.keys(INPUTS).sort(), Object.values(INTERNAL_DEV_LOOP_STRATEGY).filter(Boolean).sort());
  await withTempDir(async (dir) => {
    const actual = {
      shipped: await record((await loadDevLoopConfigStrict({ repoRoot: dir })).config, dir),
      repository: await record((await loadDevLoopConfigStrict({ repoRoot: process.cwd() })).config, dir),
    };
    // Both settings above set `autonomy.stopAt`, so only empty settings show the default stop rules of a strategy.
    actual.stopRulesWithoutSettings = Object.fromEntries(Object.entries(actual.shipped).map(([strategy, { startup }]) =>
      [strategy, buildDevLoopHandoffEnvelope(startup, {}, {}, { repoSlug: "o/r", repoRoot: "/repo", env: { CLAUDECODE: "1" } }, new Date(0)).stopRules]));
    if (process.env.UPDATE_RECORDED === "1") {
      // One line for each row keeps the fixture small.
      const block = (rows) => `{\n${Object.entries(rows).map(([name, row]) => `${JSON.stringify(name)}:${JSON.stringify(row)}`).join(",\n")}\n}`;
      await writeFile(FIXTURE, `{\n${Object.entries(actual).map(([name, rows]) => `"${name}":${block(rows)}`).join(",\n")}\n}\n`);
    }
    assert.deepStrictEqual(actual, JSON.parse(await readFile(FIXTURE, "utf8")));
  });
});
