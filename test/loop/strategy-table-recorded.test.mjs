// Startup and envelope of every route strategy, with the shipped settings and with the settings of this
// repository. Record again only for an intended change: UPDATE_RECORDED=1.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";

import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { buildDevLoopHandoffEnvelope, deriveGateConfig } from "@dev-loops/core/loop/handoff-envelope";
import { INTERNAL_DEV_LOOP_STRATEGY } from "@dev-loops/core/loop/public-dev-loop-routing-contract";
import { buildResolveDevLoopStartupResult, ownershipGateAppliesToStrategy } from "../../scripts/loop/resolve-dev-loop-startup.mts";
import { withTempDir } from "../_helpers.mjs";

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

test("startup and envelope of every strategy give the recorded answers", async () => {
  assert.deepEqual(Object.keys(INPUTS).sort(), Object.values(INTERNAL_DEV_LOOP_STRATEGY).filter(Boolean).sort());
  await withTempDir(async (dir) => {
    const actual = {
      shipped: await record((await loadDevLoopConfigStrict({ repoRoot: dir })).config, dir),
      repository: await record((await loadDevLoopConfigStrict({ repoRoot: process.cwd() })).config, dir),
    };
    if (process.env.UPDATE_RECORDED === "1") {
      // One line for each row keeps the fixture small.
      const block = (rows) => `{\n${Object.entries(rows).map(([name, row]) => `${JSON.stringify(name)}:${JSON.stringify(row)}`).join(",\n")}\n}`;
      await writeFile(FIXTURE, `{\n"shipped":${block(actual.shipped)},\n"repository":${block(actual.repository)}\n}\n`);
    }
    assert.deepStrictEqual(actual, JSON.parse(await readFile(FIXTURE, "utf8")));
  });
});
