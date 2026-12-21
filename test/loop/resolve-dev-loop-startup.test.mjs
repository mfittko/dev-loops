import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as fsPromises from "node:fs/promises";
import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, rmSync, cpSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll as after, spyOn, test } from "bun:test";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { captureStream, initGitFixture, resolverTestEnv, runGitFixture, runNode as runNodeHelper, withTempDir, writeGhStub as writeGhStubHelper, writeJson as writeJsonHelper } from "../_helpers.mjs";
import { createPiAdapter } from "@dev-loops/core/harness";
import { runCli as runDetectorCli } from "../../scripts/loop/detect-refinement-grill-state.mjs";
import { boardRunChild } from "../projects/_fixtures.mjs";

import {
  buildResolveDevLoopStartupResult,
  buildAutoResolvedInput,
  buildLightweightIssuelessInput,
  parseResolveDevLoopStartupCliArgs,
  summarizeCanonicalState,
  resolveIssuelessLightweightEligibility,
  resolveHasNewerMergeSinceCheckpoint,
  inspectNewerMergeSinceCheckpoint,
  STRATEGY_OWNERSHIP_GATE,
  ownershipGateAppliesToStrategy,
  runCli,
  shouldRunStartupReconcile,
  withClaimRunContext,
  OPERATOR_BRIEFING,
} from "../../scripts/loop/resolve-dev-loop-startup.mjs";
import { buildDevLoopHandoffEnvelope, resolveWorktreePath, validateHandoffEnvelope } from "@dev-loops/core/loop/handoff-envelope";
import { CLAUDE_HARNESS_MARKER, NATIVE_PI_CHILD_MARKER, NATIVE_PI_PARENT_SESSION_MARKER, NATIVE_PI_SESSION_MARKER, runContextPath, writeRunContext } from "@dev-loops/core/loop/run-context";
import { ISSUE_PARENT_QUERY, selectPrClosingIssue } from "@dev-loops/core/github/issue-ops";
import { claimRunnerOwnership, defaultRunnerCoordinationFilePathForTarget, ensureAsyncRunnerOwnership, handoffRunnerOwnership, recordExitSignalForRunner, releaseRunnerOwnership } from "../../scripts/loop/_pr-runner-coordination.mjs";

// Every ok:true startup result carries the static operatorBriefing pointer.
function assertOperatorBriefing(parsed) {
  assert.equal(typeof parsed.operatorBriefing, "string");
  assert.ok(parsed.operatorBriefing.length > 0);
  assert.equal(parsed.operatorBriefing, OPERATOR_BRIEFING);
}

const scriptPath = path.resolve("scripts/loop/resolve-dev-loop-startup.mjs");

const runNode = async (args = [], options = {}) => {
  // Keep one real process boundary for the public CLI surface. Functional
  // cases exercise runCli directly so hundreds of nested startup assertions
  // do not each pay for an otherwise identical Bun process.
  if (args.includes("--help")) return runNodeHelper(scriptPath, args, options);
  const stdout = captureStream();
  const stderr = captureStream();
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await runCli(args, {
      stdout,
      stderr,
      adapter: createPiAdapter({
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
      }),
    });
    return { code: process.exitCode ?? 0, stdout: stdout.get(), stderr: stderr.get() };
  } catch (error) {
    return { code: 1, stdout: stdout.get(), stderr: `${stderr.get()}${error instanceof Error ? error.message : String(error)}\n` };
  } finally {
    process.exitCode = previousExitCode;
  }
};

// Build a throwaway git repo carrying the standard origin remote ONCE, then
// stamp per-test copies by cloning the .git dir on disk (no git subprocess per
// test). buildAutoResolvedInput still shells out to git to read the remote, so
// the git-remote-detection boundary stays exercised — only the identical repo
// setup is amortized.
let originRepoTemplate = null;
function stampRepoWithOrigin() {
  if (originRepoTemplate === null) {
    const template = mkdtempSync(path.join(os.tmpdir(), "dev-loop-origin-template-"));
    execFileSync("git", ["init"], { cwd: template, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: template, stdio: "ignore" });
    originRepoTemplate = template;
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "dev-loop-511-"));
  cpSync(path.join(originRepoTemplate, ".git"), path.join(tmp, ".git"), { recursive: true });
  return tmp;
}
after(() => {
  if (originRepoTemplate) rmSync(originRepoTemplate, { recursive: true, force: true });
});

async function writeTempJson(tempDir, name, value) {
  const filePath = path.join(tempDir, name);
  await writeFile(filePath, `${JSON.stringify(value)}\n`, "utf8");
  return filePath;
}

function graphCommitAssociations(nodes = [], pageInfo = { hasNextPage: false, endCursor: null }) {
  return JSON.stringify({
    data: {
      repository: {
        object: {
          associatedPullRequests: { nodes, pageInfo },
        },
      },
    },
  });
}

// Linkage detection now runs the real bundled detect-linked-issue-pr.mjs
// (module-relative), which issues one `gh api graphql` timeline query. Answer
// it through the same gh stub the rest of the resolver's gh calls use.
const NO_LINKED_PR_GRAPHQL = JSON.stringify({
  data: { repository: { issue: { timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
});
const linkedPrGraphql = (prNumber) => JSON.stringify({
  data: { repository: { issue: { timelineItems: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [{ __typename: "ConnectedEvent", createdAt: "2026-01-01T00:00:00Z",
      subject: { __typename: "PullRequest", number: prNumber, state: "OPEN",
        url: `https://github.com/mfittko/dev-loops/pull/${prNumber}`,
        repository: { nameWithOwner: "mfittko/dev-loops" } } }] } } } },
});
const noLinkedPrGraphqlEntry = () => ({ assertArgs: ["api", "graphql"], stdout: NO_LINKED_PR_GRAPHQL });
// Startup reads the bound issue's sub-issue parent once; `parent` null means no parent.
const PARENT_QUERY_ARG = `query=${ISSUE_PARENT_QUERY}`;
const parentEntry = (issue, parent = null) => ({ assertArgs: ["api", "graphql", `number=${issue}`, PARENT_QUERY_ARG],
  stdout: JSON.stringify({ data: { repository: { issue: { parent } } } }) });

test("parseResolveDevLoopStartupCliArgs rejects missing --input", () => {
  assert.throws(() => parseResolveDevLoopStartupCliArgs([]), /--input .* is required/i);
});

test("parseResolveDevLoopStartupCliArgs parses --input and --help", () => {
  assert.deepEqual(parseResolveDevLoopStartupCliArgs(["--input", "state.json"]), {
    help: false,
    inputPath: "state.json",
    issue: undefined,
    pr: undefined,
    planFile: undefined,
    spike: undefined,
    lightweight: false,
    uiReview: false,
    uxRefine: false,
    review: false,
    claim: false,
    reconcile: true,
  });
  assert.equal(parseResolveDevLoopStartupCliArgs(["--pr", "7", "--no-reconcile"]).reconcile, false);
  // The parse is not the point: --no-reconcile exists to SKIP the post-emit board
  // self-heal, which is the 36.6s / 188-gh-call path the viewer must not trigger.
  assert.equal(shouldRunStartupReconcile(parseResolveDevLoopStartupCliArgs(["--pr", "7"])), true);
  assert.equal(shouldRunStartupReconcile(parseResolveDevLoopStartupCliArgs(["--pr", "7", "--no-reconcile"])), false);
  assert.equal(shouldRunStartupReconcile(parseResolveDevLoopStartupCliArgs(["--issue", "7", "--no-reconcile"])), false);
  assert.equal(shouldRunStartupReconcile(parseResolveDevLoopStartupCliArgs(["--pr", "7", "--review"])), false);
  assert.equal(shouldRunStartupReconcile(parseResolveDevLoopStartupCliArgs(["--issue", "7", "--ux-refine"])), false);
  assert.deepEqual(parseResolveDevLoopStartupCliArgs(["--help"]), {
    help: true,
    inputPath: undefined,
    issue: undefined,
    pr: undefined,
    planFile: undefined,
    spike: undefined,
    lightweight: false,
    uiReview: false,
    uxRefine: false,
    review: false,
    claim: false,
    reconcile: true,
  });
});

test("parseResolveDevLoopStartupCliArgs parses --issue", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--issue", "511"]);
  assert.equal(opts.help, false);
  assert.equal(opts.inputPath, undefined);
  assert.equal(opts.issue, 511);
  assert.equal(opts.pr, undefined);
});

test("parseResolveDevLoopStartupCliArgs parses --pr", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--pr", "507"]);
  assert.equal(opts.help, false);
  assert.equal(opts.inputPath, undefined);
  assert.equal(opts.issue, undefined);
  assert.equal(opts.pr, 507);
});

test("parseResolveDevLoopStartupCliArgs parses --pr --ui-review", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--pr", "507", "--ui-review"]);
  assert.equal(opts.help, false);
  assert.equal(opts.pr, 507);
  assert.equal(opts.uiReview, true);
});

test("parseResolveDevLoopStartupCliArgs rejects --ui-review without --pr", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--ui-review"]),
    /--ui-review is only valid with --pr/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --ui-review combined with --issue/--input/--plan-file/--spike", () => {
  for (const args of [
    ["--issue", "511", "--ui-review"],
    ["--input", "state.json", "--ui-review"],
    ["--plan-file", "p.md", "--ui-review"],
    ["--spike", "s.md", "--ui-review"],
  ]) {
    assert.throws(
      () => parseResolveDevLoopStartupCliArgs(args),
      /--ui-review is only valid with --pr/i,
      `expected rejection for ${JSON.stringify(args)}`,
    );
  }
});

test("parseResolveDevLoopStartupCliArgs parses --pr --review", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--pr", "507", "--review"]);
  assert.equal(opts.pr, 507);
  assert.equal(opts.review, true);
});

test("parseResolveDevLoopStartupCliArgs rejects --review without --pr", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--review"]),
    /--review is only valid with --pr/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --review combined with --issue/--input/--plan-file/--spike", () => {
  for (const args of [
    ["--issue", "511", "--review"],
    ["--input", "state.json", "--review"],
    ["--plan-file", "p.md", "--review"],
    ["--spike", "s.md", "--review"],
  ]) {
    assert.throws(
      () => parseResolveDevLoopStartupCliArgs(args),
      /--review is only valid with --pr/i,
      `expected rejection for ${JSON.stringify(args)}`,
    );
  }
});

test("startup --help distinguishes Pi claimant and writer order and the linked issue check", async () => {
  const { code, stdout, stderr } = await runNode(["--help"]);
  assert.equal(code, 0, stderr);
  const help = stdout.replace(/\s+/gu, " ");
  assert.match(help, /Pi claimant uses a run-id carrier first, then its own session identity before the linked worktree/);
  assert.match(help, /Pi writers without a carrier use the lane file before session synthesis/);
  assert.match(help, /Pi --issue --claim checks a resolved linked PR without taking or refreshing its claim.*active_run_exists/);
});

test("parseResolveDevLoopStartupCliArgs accepts --claim with --issue or --pr and rejects it elsewhere", () => {
  assert.equal(parseResolveDevLoopStartupCliArgs(["--pr", "7", "--claim"]).claim, true);
  assert.equal(parseResolveDevLoopStartupCliArgs(["--issue", "7", "--claim"]).claim, true);
  for (const args of [
    ["--claim"],
    ["--pr", "7", "--review", "--claim"],
    ["--pr", "7", "--ui-review", "--claim"],
    ["--input", "state.json", "--claim"],
    ["--plan-file", "p.md", "--claim"],
    ["--spike", "s.md", "--claim"],
  ]) {
    assert.throws(() => parseResolveDevLoopStartupCliArgs(args), /--claim is only valid/, JSON.stringify(args));
  }
});

test("--claim writes the worktree run-context file once and reuses it (issue 3224)", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "startup-claim-run-context-"));
  try {
    writeFileSync(path.join(root, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    const file = path.join(root, ".pi", "dev-loop-run-context.json");
    const ok = { ok: true, selectedStrategy: "copilot_pr_followup" };
    // No claim, or a refused startup, writes nothing.
    assert.deepEqual(withClaimRunContext(ok, { claim: false, env: {}, cwd: root }), ok);
    assert.deepEqual(withClaimRunContext({ ok: false }, { claim: true, env: {}, cwd: root }), { ok: false });
    assert.throws(() => readFileSync(file), { code: "ENOENT" });
    const first = withClaimRunContext(ok, { claim: true, env: {}, cwd: root });
    assert.equal(first.runContext.minted, true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).runId, first.runContext.runId);
    const second = withClaimRunContext(ok, { claim: true, env: {}, cwd: root });
    assert.deepEqual(second.runContext, { runId: first.runContext.runId, minted: false, statePath: file });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseResolveDevLoopStartupCliArgs rejects --review combined with --ui-review", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--pr", "740", "--review", "--ui-review"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --issue combined with --pr", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--issue", "511", "--pr", "507"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --issue combined with --input", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--issue", "511", "--input", "state.json"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs parses --plan-file", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--plan-file", "docs/phases/foo.md"]);
  assert.equal(opts.help, false);
  assert.equal(opts.planFile, "docs/phases/foo.md");
  assert.equal(opts.issue, undefined);
  assert.equal(opts.pr, undefined);
  assert.equal(opts.inputPath, undefined);
});

test("parseResolveDevLoopStartupCliArgs rejects --plan-file combined with --issue", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--plan-file", "p.md", "--issue", "511"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --plan-file combined with --pr and --input", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--plan-file", "p.md", "--pr", "7"]),
    /mutually exclusive/i,
  );
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--plan-file", "p.md", "--input", "s.json"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs parses --spike", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--spike", "docs/spikes/foo.md"]);
  assert.equal(opts.help, false);
  assert.equal(opts.spike, "docs/spikes/foo.md");
  assert.equal(opts.issue, undefined);
  assert.equal(opts.pr, undefined);
  assert.equal(opts.inputPath, undefined);
  assert.equal(opts.planFile, undefined);
});

test("parseResolveDevLoopStartupCliArgs rejects --spike combined with --issue or --plan-file", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--spike", "s.md", "--issue", "511"]),
    /mutually exclusive/i,
  );
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--spike", "s.md", "--plan-file", "p.md"]),
    /mutually exclusive/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --issue with non-integer value", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--issue", "abc"]),
    /must be a positive integer/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --issue missing value", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--issue"]),
    /Missing value for --issue/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects no input mode", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs([]),
    /--input.*--issue.*--pr|required/i,
  );
});

test("buildResolveDevLoopStartupResult normalizes a null input instead of throwing", () => {
  // `--input null` is legal JSON; the resolver-only field destructure must not
  // throw a TypeError before routing can fail closed.
  let result;
  assert.doesNotThrow(() => {
    result = buildResolveDevLoopStartupResult(null, { env: resolverTestEnv() });
  });
  assert.ok(result && typeof result === "object");
  assert.ok(typeof result.bundleKind === "string");
});

test("buildResolveDevLoopStartupResult maps local implementation to the local route pack", () => {
  const result = buildResolveDevLoopStartupResult({
    currentState: {
      target: { kind: "local_branch", branch: "feature/local-route" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "needs_confirmation",
    },
    artifactState: "not_applicable",
    loopState: "active",
  }, { env: resolverTestEnv() });

  assert.equal(result.bundleKind, "resolved");
  assert.equal(result.selectedStrategy, "local_implementation");
  assert.deepEqual(result.requiredReads, [
    "skills/docs/public-dev-loop-contract.md",
    "skills/local-implementation/SKILL.md",
  ]);
  assert.equal(result.canonicalStateSummary.target.kind, "local_branch");
  assert.equal(result.canonicalStateSummary.routeKind, "route");
});

test("buildResolveDevLoopStartupResult maps the ui-review intent to the ui-review route pack without throwing on the new key", () => {
  const result = buildResolveDevLoopStartupResult({
    intent: "review_pr_ui",
    currentState: {
      target: { kind: "pr", pr: 1234 },
      ownership: "copilot",
      nextActor: "user",
      status: "active",
      authorization: "authorized",
    },
    artifactState: "open",
    loopState: "pr_ui_review_start",
  }, { env: resolverTestEnv(), cwd: os.tmpdir() });

  assert.equal(result.bundleKind, "resolved");
  assert.equal(result.selectedStrategy, "ui_review");
  assert.deepEqual(result.requiredReads, [
    "skills/docs/public-dev-loop-contract.md",
    "skills/ui-review/SKILL.md",
  ]);
  assert.equal(result.canonicalStateSummary.target.kind, "pr");
  assert.equal(result.canonicalStateSummary.requiresAsyncDispatch, false);
});

test("buildResolveDevLoopStartupResult maps linked Copilot follow-up to the PR follow-up route pack", () => {
  const result = buildResolveDevLoopStartupResult({
    currentState: {
      target: { kind: "issue", issue: 89, linkedPr: 92 },
      ownership: "copilot",
      nextActor: "copilot",
      status: "active",
      authorization: "needs_confirmation",
    },
    artifactState: "open",
    issueLinkageResolution: "resolved_linked_pr",
    loopState: "unresolved_feedback_present",
  }, { env: resolverTestEnv(), cwd: os.tmpdir() });

  assert.equal(result.bundleKind, "resolved");
  assert.equal(result.selectedStrategy, "copilot_pr_followup");
  assert.deepEqual(result.requiredReads, [
    "skills/docs/public-dev-loop-contract.md",
    "skills/copilot-pr-followup/SKILL.md",
    "skills/docs/copilot-loop-operations.md",
  ]);
  assert.equal(result.canonicalStateSummary.target.kind, "pr");
  assert.equal(result.canonicalStateSummary.target.pr, 92);
});

test("buildResolveDevLoopStartupResult returns reconcile reads when authoritative issue linkage is missing", () => {
  const result = buildResolveDevLoopStartupResult({
    currentState: {
      target: { kind: "issue", issue: 93 },
      ownership: "copilot",
      nextActor: "user",
      status: "active",
      authorization: "needs_confirmation",
    },
    artifactState: "not_applicable",
    loopState: "active",
  });

  assert.equal(result.bundleKind, "needs_reconcile");
  assert.equal(result.selectedStrategy, "none");
  assert.deepEqual(result.requiredReads, ["skills/docs/public-dev-loop-contract.md"]);
  assert.match(result.nextAction, /reconcile/i);
  assert.equal(result.canonicalStateSummary.loopState, "active");
});

test("summarizeCanonicalState keeps the public status summary fields stable", () => {
  const summary = summarizeCanonicalState({
    canonicalState: {
      target: { kind: "pr", issue: 12, pr: 34 },
      ownership: "copilot",
      nextActor: "user",
      status: "active",
      authorization: "needs_confirmation",
    },
    artifactState: "open",
    issueLinkageResolution: "not_applicable",
    loopState: "waiting_for_human_pr_approval",
    routeKind: "route",
    selectedGate: "final_approval",
    executionMode: "bounded_handoff",
    waitSemantics: "default",
  });

  assert.deepEqual(summary, {
    target: { kind: "pr", issue: 12, pr: 34 },
    ownership: "copilot",
    nextActor: "user",
    status: "active",
    authorization: "needs_confirmation",
    artifactState: "open",
    issueLinkageResolution: "not_applicable",
    loopState: "waiting_for_human_pr_approval",
    routeKind: "route",
    selectedGate: "final_approval",
    executionMode: "bounded_handoff",
    waitSemantics: "default",
    requiresAsyncDispatch: false,
  });
});

test("this repository disables the per-merge retrospective checkpoint", async () => {
  const thisRepoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const { config } = await loadDevLoopConfig({ repoRoot: thisRepoRoot });
  assert.equal(config?.workflow?.requireRetrospective, false);
});

test("resolve-dev-loop-startup CLI emits stable JSON for a final-approval route", async () => {
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "pr", issue: 89, pr: 92 },
        ownership: "copilot",
        nextActor: "user",
        status: "approval_ready",
        authorization: "needs_confirmation",
      },
      artifactState: "open",
      issueLinkageResolution: "not_applicable",
      gateReviewEvidence: {
        currentHeadSha: "abc1234",
        preApprovalGate: {
          visible: true,
          headSha: "abc1234",
          verdict: "clean",
        },
      },
      loopState: "waiting_for_human_pr_approval",
    });

    // Keep the argument-shape test independent of the checkout configuration.
    const result = await runNode(["--input", inputPath], { cwd: tempDir });
    assert.equal(result.code, 0, `expected exit 0, got: ${result.stderr}`);

    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.bundleKind, "resolved");
    assert.equal(parsed.selectedStrategy, "final_approval");
    assert.deepEqual(parsed.requiredReads, [
      "skills/docs/public-dev-loop-contract.md",
      "skills/docs/retrospective-checkpoint-contract.md",
      "skills/copilot-pr-followup/SKILL.md",
      "skills/docs/copilot-loop-operations.md",
      "skills/final-approval/SKILL.md",
    ]);
    assert.equal(parsed.canonicalStateSummary.target.kind, "pr");
    assert.equal(parsed.canonicalStateSummary.selectedGate, "final_approval");
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("resolve-dev-loop-startup CLI --input strips an injected issueReadinessReason", async () => {
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "pr", issue: 89, pr: 92 },
        ownership: "copilot",
        nextActor: "user",
        status: "approval_ready",
        authorization: "needs_confirmation",
      },
      artifactState: "open",
      issueLinkageResolution: "not_applicable",
      issueReadinessReason: "spec_changed_since_grill",
    });
    const result = await runNode(["--input", inputPath], { cwd: tempDir });
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.issueReadinessReason, undefined);
    assert.doesNotMatch(parsed.nextAction ?? "", /changed after its latest grill/i);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult auto-injects retrospectiveCheckpointState from file", async () => {
  await withTempDir(async (tempDir) => {
    // Create a .pi/dev-loop-retrospective-checkpoint.json in temp dir
    // with state "required" — the durable artifact for pending retrospective.
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({ state: "required" }),
      "utf8",
    );
    // RETRO-ENFORCEMENT-CONFIG-GATED (#1628): the checkpoint read/inject is gated
    // on workflow.requireRetrospective, so this test opts in via a `.devloops`
    // fixture to keep exercising the read path.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n", "utf8");

    // Run via CLI with CWD set to temp dir
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "local_branch", branch: "feature/local-route" },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "not_applicable",
      loopState: "active",
    });

    const result = await runNode(["--input", inputPath], { cwd: tempDir });

    // The resolver auto-reads the checkpoint file, maps "required" → "missing",
    // and reports the pending retrospective without blocking startup.
    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.doesNotMatch(parsed.nextAction ?? "", /retrospective/i);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult does not mention a retrospective in nextAction when no checkpoint file exists and cwd is not a worktree", async () => {
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "local_branch", branch: "feature/local-route" },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "not_applicable",
      loopState: "active",
    });

    // RETRO-ENFORCEMENT-CONFIG-GATED (#1628): opt in via `.devloops` so the
    // gated checkpoint read path is exercised (an absent file maps to NONE, so
    // the retrospective gate does not fire and the worktree-isolation check decides).
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n", "utf8");

    const result = await runNode(["--input", inputPath], { cwd: tempDir });

    assert.equal(result.code, 0, `expected exit 0, got stderr: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.equal(parsed.selectedStrategy, "none");
    assert.match(parsed.nextAction ?? "", /worktree isolation/i);
    assert.doesNotMatch(parsed.nextAction ?? "", /retrospective/i);
  }, { prefix: "resolve-dev-loop-startup-" });
});



test("buildResolveDevLoopStartupResult maps durable-artifact 'required' to checkpoint state 'missing'", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({ state: "required" }),
      "utf8",
    );

    // Use the programmatic API with a valid Pi-managed run id to test the state mapping
    // without triggering async-start rejection.
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      { env: resolverTestEnv(), cwd: tempDir, config: { workflow: { requireRetrospective: true } } },
    );

    // The resolver auto-reads the checkpoint file and maps "required" → "missing".
    // A missing retrospective checkpoint is reported as pending
    // regardless of the route type; routing itself is unchanged.
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult fails closed when the checkpoint identity's repo does not match the current repo (no association lookup)", async () => {
  await withTempDir(async (tempDir) => {
    // Current repo resolves to mfittko/dev-loops via the origin remote, but the
    // checkpoint was recorded for a DIFFERENT repository. A foreign checkpoint
    // must not authorize an association lookup against this repo's base history:
    // fail closed before resolveHasNewerMerge is ever called.
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({
        state: "complete",
        identity: { repo: "other/elsewhere", prNumber: 7, mergeCommit: "a786237ad6f7e9bc4facdc64c14a0dbf3e1c5f2c" },
        provenance: { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/record.json" },
      }),
      "utf8",
    );

    let called = false;
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      {
        env: resolverTestEnv(),
        cwd: tempDir,
        config: { workflow: { requireRetrospective: true } },
        resolveHasNewerMerge: () => { called = true; return false; },
      },
    );

    assert.equal(called, false, "resolveHasNewerMerge must not be called for a foreign-repo checkpoint");
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_foreign_repo" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult fails closed when the current repo cannot be resolved (no association lookup)", async () => {
  await withTempDir(async (tempDir) => {
    // No git remote → detectRepoSlug returns null, so the current repo cannot be
    // resolved. An unresolvable repo identity cannot authorize an association
    // lookup even when the recorded identity.repo would otherwise match: fail
    // closed without calling resolveHasNewerMerge.
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({
        state: "complete",
        identity: { repo: "mfittko/dev-loops", prNumber: 7, mergeCommit: "a786237ad6f7e9bc4facdc64c14a0dbf3e1c5f2c" },
        provenance: { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/record.json" },
      }),
      "utf8",
    );

    let called = false;
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      {
        env: resolverTestEnv(),
        cwd: tempDir,
        config: { workflow: { requireRetrospective: true } },
        resolveHasNewerMerge: () => { called = true; return false; },
      },
    );

    assert.equal(called, false, "resolveHasNewerMerge must not be called when the current repo is unresolvable");
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_foreign_repo" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult overrides caller-provided state with on-disk 'required'", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({ state: "required" }),
      "utf8",
    );

    // Caller tries to provide "complete" — should be overridden by on-disk "required".
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
        retrospectiveCheckpointState: "complete",
      },
      { env: resolverTestEnv(), cwd: tempDir, config: { workflow: { requireRetrospective: true } } },
    );

    // On-disk "required" overrides caller-provided "complete". The resolver
    // reports the retrospective as pending.
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});
test("buildResolveDevLoopStartupResult fails closed when checkpoint file is malformed", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    // Write malformed JSON (not valid JSON at all)
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      "this is not valid json {{{{{",
      "utf8",
    );

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      { env: resolverTestEnv(), cwd: tempDir, config: { workflow: { requireRetrospective: true } } },
    );

    // Malformed file -> fail closed with missing checkpoint state, reported as pending.
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_unreadable" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult fails closed when checkpoint file has unrecognized state", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({ state: "bogus_unknown_state" }),
      "utf8",
    );

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      { env: resolverTestEnv(), cwd: tempDir, config: { workflow: { requireRetrospective: true } } },
    );

    // Unrecognized state -> fail closed with missing, reported as pending.
    assert.equal(result.ok, true);
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_malformed" }]);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult: RETRO-ENFORCEMENT-CONFIG-GATED — a repo with requireRetrospective unset is NOT blocked by a pending/missing checkpoint", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    // A pending ("required") checkpoint exists on disk. In a repo that never
    // opts into retrospective enforcement (no requireRetrospective), this must
    // NOT over-block: the read/inject is gated off entirely and the routing
    // passes through unchanged.
    await writeFile(
      path.join(piDir, "dev-loop-retrospective-checkpoint.json"),
      JSON.stringify({ state: "required" }),
      "utf8",
    );

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_branch", branch: "feature/local-route" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        artifactState: "not_applicable",
        loopState: "active",
      },
      { env: resolverTestEnv(), cwd: tempDir, config: { workflow: {} } },
    );

    // The checkpoint is present but requireRetrospective is unset: the resolver
    // never reads/injects it, so it does NOT fail closed to needs_reconcile.
    // (The routing for this input is a plain pass-through local_branch resolve.)
    assert.equal(result.ok, true);
    assert.notEqual(result.bundleKind, "needs_reconcile");
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("buildResolveDevLoopStartupResult rejects async-required strategy without DEVLOOPS_RUN_ID", () => {
  const result = buildResolveDevLoopStartupResult(
    {
      currentState: {
        target: { kind: "issue", issue: 89, linkedPr: 92 },
        ownership: "copilot",
        nextActor: "copilot",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "open",
      issueLinkageResolution: "resolved_linked_pr",
      loopState: "unresolved_feedback_present",
    },
    { env: resolverTestEnv({ DEVLOOPS_RUN_ID: undefined }) },
  );

  assert.equal(result.ok, false);
  assert.equal(result.asyncStartContract, "rejected");
  assert.ok(result.error.includes("async context"));
});

test("buildResolveDevLoopStartupResult allows async-required strategy with DEVLOOPS_RUN_ID", () => {
  const result = buildResolveDevLoopStartupResult(
    {
      currentState: {
        target: { kind: "issue", issue: 89, linkedPr: 92 },
        ownership: "copilot",
        nextActor: "copilot",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "open",
      issueLinkageResolution: "resolved_linked_pr",
      loopState: "unresolved_feedback_present",
    },
    { env: resolverTestEnv() },
  );

  assert.equal(result.ok, true);
  assert.equal(result.selectedStrategy, "copilot_pr_followup");
});

test("PR lifecycle startup consumes native Codex metadata", async () => {
  await withTempDir(async (root) => {
    const id = "01a15519-285b-74b3-8f36-01e51619bba3";
    const directory = path.join(root, "sessions/2026/10/19");
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `rollout-child-${id}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id, parent_thread_id: "parent", source: {
      subagent: { thread_spawn: { parent_thread_id: "parent", depth: 2, agent_path: null, agent_role: null } },
    } } })}\n`);
    const input = { currentState: { target: { kind: "issue", issue: 89, linkedPr: 92 }, ownership: "copilot",
      nextActor: "copilot", status: "active", authorization: "needs_confirmation" }, artifactState: "open",
      issueLinkageResolution: "resolved_linked_pr", loopState: "unresolved_feedback_present" };
    const env = { CODEX_HOME: root, CODEX_THREAD_ID: id, DEVLOOPS_RUN_ID: "inherited" };
    const result = buildResolveDevLoopStartupResult(input, { env, cwd: root });
    assert.equal(result.ok, true);
    assert.equal(result.selectedStrategy, "copilot_pr_followup");
    rmSync(file);
    const rejected = buildResolveDevLoopStartupResult(input, { env, cwd: root });
    assert.equal(rejected.asyncStartContract, "rejected");
    assert.match(rejected.error, /not found/);
  });
});

test("buildResolveDevLoopStartupResult allows async-required strategy when asyncStartMode=allowed", () => {
  const result = buildResolveDevLoopStartupResult(
    {
      currentState: {
        target: { kind: "issue", issue: 89, linkedPr: 92 },
        ownership: "copilot",
        nextActor: "copilot",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "open",
      issueLinkageResolution: "resolved_linked_pr",
      loopState: "unresolved_feedback_present",
    },
    { env: resolverTestEnv({ DEVLOOPS_RUN_ID: undefined }), asyncStartMode: "allowed" },
  );

  assert.equal(result.ok, true);
  assert.equal(result.selectedStrategy, "copilot_pr_followup");
});

test("buildResolveDevLoopStartupResult does not enforce async-start on local_implementation", () => {
  const result = buildResolveDevLoopStartupResult(
    {
      currentState: {
        target: { kind: "local_branch", branch: "feature/local-route" },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "needs_confirmation",
      },
      artifactState: "not_applicable",
      loopState: "active",
    },
    { env: resolverTestEnv() },
  );

  assert.equal(result.ok, true);
  assert.equal(result.selectedStrategy, "local_implementation");
});

// ---------------------------------------------------------------------------
// #497: Worktree isolation enforcement for local_implementation
// ---------------------------------------------------------------------------

/**
 * Create a temporary directory structure that simulates a git repo with
 * a worktree under tmp/worktrees/. Also creates a fake git script that
 * returns the expected `git worktree list` output.
 */
function writeWorktreeEnv(tempDir) {
  const worktreeDir = path.join(tempDir, "tmp", "worktrees", "issue-test");
  mkdirSync(worktreeDir, { recursive: true });

  const actualTemp = realpathSync(tempDir);
  const actualWorktree = realpathSync(worktreeDir);

  const gitPath = path.join(tempDir, "git");
  const worktreeListOut = `${actualTemp}  535a18a [main]\n${actualWorktree}  535a18a [issue-test]`;
  const lines = [
    "#!/usr/bin/env sh",
    'if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then',
    `  cat <<'WTEOF'`,
    worktreeListOut,
    "WTEOF",
    "fi",
    "exit 0",
  ];
  writeFileSync(gitPath, lines.join("\n"), { mode: 0o755 });

  return { tempDir, worktreeDir, gitPath };
}

test("resolver returns needs_reconcile for local_implementation from main checkout", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-main-"));
  try {
    writeWorktreeEnv(tempDir);
    writeCheckpoint(tempDir, { state: "required" });
    const env = {
      ...process.env,
      PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
    };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 497, phase: "issue-497" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: tempDir, config: RETROSPECTIVE_CONFIG },
    );

    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "needs_reconcile");
    assert.equal(result.selectedStrategy, "none");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
    assert.equal(result.bundle.bundleKind, "needs_reconcile");
    assert.equal(result.bundle.routeKind, "needs_reconcile");
    assert.equal(result.bundle.selectedStrategy, null);
    assertOperatorBriefing(result);
    const envelope = buildDevLoopHandoffEnvelope(result, loadDevLoopConfig(tempDir), {}, {
      repoSlug: "mfittko/dev-loops",
      repoRoot: tempDir,
    });
    assert.equal(envelope.routeKind, "needs_reconcile");
    assert.equal(envelope.nextAction, result.nextAction);
    assert.equal(validateHandoffEnvelope(envelope).ok, true);
    assert.ok(
      result.nextAction.includes("worktree isolation"),
      `nextAction should mention worktree isolation, got: ${result.nextAction}`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

for (const [label, issue] of [["string issue", "735"], ["no issue", undefined], ["zero issue", 0]]) {
  test(`worktree refusal from main checkout keeps the <n> placeholder for ${label}`, () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-main-placeholder-"));
    try {
      writeWorktreeEnv(tempDir);
      writeCheckpoint(tempDir, { state: "required" });
      const env = {
        ...process.env,
        PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
      };
      const result = buildResolveDevLoopStartupResult(
        {
          currentState: {
            target: { kind: "local_branch", branch: "feature/local-route", issue },
            ownership: "local",
            nextActor: "local",
            status: "active",
            authorization: "authorized",
          },
          loopState: "implementation_pending",
          artifactState: "not_applicable",
          issueLinkageResolution: "not_applicable",
        },
        { env, cwd: tempDir, config: RETROSPECTIVE_CONFIG },
      );
      assert.ok(result.nextAction.includes("--issue <n>"), result.nextAction);
      assert.ok(result.nextAction.includes("<kind>-<n>"), result.nextAction);
      assert.ok(!result.nextAction.includes("git worktree list failed"), result.nextAction);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
}

test("worktree refusal in a bare repository returns needs_reconcile with placeholders and does not throw", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-bare-"));
  try {
    execFileSync("git", ["init", "--bare"], { cwd: tempDir, stdio: "ignore" });
    writeCheckpoint(tempDir, { state: "required" });
    const { DEVLOOPS_WORKTREE_BYPASS: _bypass, ...baseEnv } = process.env;
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 735, phase: "issue-735" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env: baseEnv, cwd: tempDir, config: RETROSPECTIVE_CONFIG },
    );
    assert.equal(result.bundleKind, "needs_reconcile");
    assert.ok(result.nextAction.includes("worktree isolation"), result.nextAction);
    assert.ok(result.nextAction.includes("--repo-root <main>"), result.nextAction);
    assert.ok(result.nextAction.includes("<kind>-<n>"), result.nextAction);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ── nextAction worktree hint: workflow.baseBranch (#1368) ─────────────────

test("resolver's worktree nextAction hint omits --base when workflow.baseBranch is unset (no-regression)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-base-unset-"));
  try {
    writeWorktreeEnv(tempDir);
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}` };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 497, phase: "issue-497" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: tempDir, config: { version: 1 } },
    );

    assert.equal(result.ok, true);
    assert.match(result.nextAction, /loop ensure-worktree --repo-root \S+ --issue 497`/);
    assert.doesNotMatch(result.nextAction, /--base/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolver's worktree nextAction hint includes --base origin/<baseBranch> when configured", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-base-set-"));
  try {
    writeWorktreeEnv(tempDir);
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}` };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 497, phase: "issue-497" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: tempDir, config: { version: 1, workflow: { baseBranch: "spike/shakapacker-to-vite" } } },
    );

    assert.equal(result.ok, true);
    assert.match(
      result.nextAction,
      /loop ensure-worktree --repo-root \S+ --issue 497 --base origin\/spike\/shakapacker-to-vite`/,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolver resolves normally for local_implementation from worktree", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-wt-"));
  try {
    const { worktreeDir } = writeWorktreeEnv(tempDir);
    const env = {
      ...process.env,
      PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
    };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 497, phase: "issue-497" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: worktreeDir },
    );

    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "resolved");
    assert.equal(result.selectedStrategy, "local_implementation");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

/**
 * Simulate a checkout OUTSIDE tmp/worktrees that is a real listed git worktree
 * and not the main checkout (a sibling/linked checkout). `git worktree list`
 * reports [main, outside]. `outside`'s node_modules/@dev-loops/core resolves to
 * its OWN packages/core when `isolated`, or escapes to main's when not. (#2063)
 */
function writeOutsideCheckoutEnv(tempDir, { isolated }) {
  const mainDir = path.join(tempDir, "main");
  const outside = path.join(tempDir, "sibling-checkout");
  mkdirSync(path.join(outside, "packages", "core"), { recursive: true });
  mkdirSync(mainDir, { recursive: true });
  const scope = path.join(outside, "node_modules", "@dev-loops");
  mkdirSync(scope, { recursive: true });
  const target = isolated
    ? path.join(outside, "packages", "core")
    : path.join(mainDir, "node_modules", "@dev-loops", "core");
  if (!isolated) mkdirSync(target, { recursive: true });
  symlinkSync(target, path.join(scope, "core"));

  const worktreeListOut = `${realpathSync(mainDir)}  535a18a [main]\n${realpathSync(outside)}  535a18a [sibling]`;
  const gitPath = path.join(tempDir, "git");
  writeFileSync(gitPath, [
    "#!/usr/bin/env sh",
    'if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then',
    "  cat <<'WTEOF'",
    worktreeListOut,
    "WTEOF",
    "fi",
    "exit 0",
  ].join("\n"), { mode: 0o755 });
  return { mainDir, outside, gitPath };
}

const OUTSIDE_LOCAL_STATE = {
  currentState: {
    target: { kind: "local_phase", issue: 2063, phase: "issue-2063" },
    ownership: "local",
    nextActor: "local",
    status: "active",
    authorization: "authorized",
  },
  loopState: "implementation_pending",
  artifactState: "not_applicable",
  issueLinkageResolution: "not_applicable",
};

test("resolver ADMITS local_implementation from an outside-but-core-isolated checkout (#2063)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-outside-ok-"));
  try {
    const { outside } = writeOutsideCheckoutEnv(tempDir, { isolated: true });
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}` };
    const result = buildResolveDevLoopStartupResult(OUTSIDE_LOCAL_STATE, { env, cwd: outside });
    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "resolved");
    assert.equal(result.selectedStrategy, "local_implementation");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolver FAILS CLOSED for an outside checkout whose core link escapes its own packages/core (#2063)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-outside-escape-"));
  try {
    const { outside } = writeOutsideCheckoutEnv(tempDir, { isolated: false });
    const env = { ...process.env, PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}` };
    const result = buildResolveDevLoopStartupResult(OUTSIDE_LOCAL_STATE, { env, cwd: outside });
    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "needs_reconcile");
    assert.equal(result.selectedStrategy, "none");
    assert.equal(result.bundle.routeKind, "needs_reconcile");
    assert.ok(
      result.nextAction.includes("own packages/core"),
      `nextAction should name the core-isolation failure, got: ${result.nextAction}`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolver bypasses worktree check with DEVLOOPS_WORKTREE_BYPASS=1 from main checkout", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-bypass-"));
  try {
    writeWorktreeEnv(tempDir);
    const env = {
      ...process.env,
      PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
      ...resolverTestEnv(),
    };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 497, phase: "issue-497" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: tempDir },
    );

    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "resolved");
    assert.equal(result.selectedStrategy, "local_implementation");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("resolver does not block non-local_implementation strategies from main checkout", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-nonlocal-"));
  try {
    writeWorktreeEnv(tempDir);
    const env = {
      ...process.env,
      PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
      ...resolverTestEnv(),
    };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "issue", issue: 89, linkedPr: 92 },
          ownership: "copilot",
          nextActor: "copilot",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "open",
        issueLinkageResolution: "resolved_linked_pr",
        loopState: "unresolved_feedback_present",
      },
      { env, cwd: tempDir },
    );

    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "resolved");
    assert.equal(result.selectedStrategy, "copilot_pr_followup");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// The next few tests deliberately target a nonexistent issue/PR (999999) with
// NO gh stub: the real `gh` binary fails every read against it, so the
// ownership gate's assignees read defaults to an empty list (today's
// warn+default posture for that READ) and the gate — which applies uniformly
// regardless of why the artifact looks unassigned — then fails closed with
// the not-claimed error (#1377). These pin that fail-closed shape; the
// warnings-array and linkage-default assertions these tests used to make on a
// successful return now live on the copilot/external-author tests below,
// which stub the assignment read to reach a normal return.
test("buildAutoResolvedInput fails closed (not-claimed) when the issue read fails and defaults to unassigned", async () => {
  const tmp = stampRepoWithOrigin();
  try {
    // Stub linkage to SUCCEED (no open linked PR) so the ownership gate is
    // reached — this test is about the gate, not linkage failure.
    const ghStub = await writeGhStubHelper(tmp, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=999999", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "999999", "assignees"], exitCode: 1, stderr: "gh: not found\n" },
      parentEntry(999999),
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({ issue: 999999, cwd: tmp, env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } }),
      /Issue #999999 is not claimed by any contributor.*edit-issue\.mjs.*--issue 999999 --add-assignee @me/s,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAutoResolvedInput for a PR fails closed (PR unreadable) when the PR read fails", () => {
  const tmp = stampRepoWithOrigin();
  try {
    assert.throws(
      () => buildAutoResolvedInput({ pr: 999999, cwd: tmp }),
      /PR #999999 could not be read.*fail closed/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAutoResolvedInput for --review fails closed when the PR read fails", async () => {
  const tmp = stampRepoWithOrigin();
  try {
    const ghStub = await writeGhStubHelper(tmp, [
      { assertArgs: ["pr", "view", "999999"], exitCode: 1, stderr: "gh: not found\n" },
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({ pr: 999999, review: true, cwd: tmp, env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } }),
      /PR #999999 could not be read; fail closed — do not start a review against an unresolvable PR\./,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAutoResolvedInput fails closed when linked-PR detection fails instead of fabricating resolved_no_open_pr (#1626)", async () => {
  const tmp = stampRepoWithOrigin();
  try {
    // The linkage graphql call itself fails (transient gh error). This MUST
    // fail closed rather than defaulting to resolved_no_open_pr (a transient
    // failure would misroute an issue that HAS an open linked PR to
    // issue_intake, which the router cannot catch).
    const ghStub = await writeGhStubHelper(tmp, [
      { assertArgs: ["api", "graphql"], exitCode: 1, stderr: "gh: network error\n" },
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({ issue: 999999, cwd: tmp, env: { ...ghStub.env, ...resolverTestEnv() } }),
      /linked-PR detection failed for issue #999999.*refusing to fabricate.*resolved_no_open_pr/s,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAutoResolvedInput with local-first tracker source still hits the ownership gate (fails closed, not a phase-doc bypass)", async () => {
  const tmp = stampRepoWithOrigin();
  try {
    // inputSource "tracker" (vs "phase-docs") keeps this on the issue-backed
    // path where the ownership gate applies — proving the tracker source
    // itself doesn't bypass the gate. Stub linkage so the gate is reached.
    const ghStub = await writeGhStubHelper(tmp, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=999999", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "999999", "assignees"], exitCode: 1, stderr: "gh: not found\n" },
      parentEntry(999999),
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({
        issue: 999999,
        cwd: tmp,
        targetPreference: "prefer_local",
        inputSource: "tracker",
        env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
      }),
      /Issue #999999 is not claimed by any contributor/,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildAutoResolvedInput with local-first phase-doc source uses local_phase startup state", () => {
  const tmp = stampRepoWithOrigin();
  try {
    const result = buildAutoResolvedInput({
      issue: 999999,
      cwd: tmp,
      targetPreference: "prefer_local",
      inputSource: "phase-docs",
    });
    assert.equal(result.currentState.target.kind, "local_phase");
    assert.equal(result.currentState.target.phase, "issue-999999");
    assert.equal(result.loopState, "implementation_pending");
    assert.equal(result.issueLinkageResolution, "not_applicable");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("runCli --issue uses config inputSource=phase-docs to choose phase-doc local startup path", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nstrategy: local-first\ninputSource: phase-docs\n",
      "utf8",
    );

    const ghStub = await writeGhStubHelper(tempDir, []);
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });

    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.bundle.issueLinkageResolution, "not_applicable");
    assert.match(parsed.bundle.nextAction, /current branch or phase slice/i);
    assertOperatorBriefing(parsed);
  }, { prefix: "resolve-dev-loop-phase-doc-input-source-" });
});

// resolveTargetPreference (the raw .devloops/.pi scraper) must recognize both
// the canonical "tracker-first" value (#1408 rename) and the deprecated
// "github-first" alias as the tracker-first posture. Proven the same way as
// the local-first/phase-docs test above, but INVERTED: with strategy set to
// either value, targetPreference resolves to prefer_github_first (not
// prefer_local), so the phase-docs local-startup SHORT-CIRCUIT above must NOT
// fire — the tracker-read path runs instead (gh IS called, and
// issueLinkageResolution advances past "not_applicable").
for (const strategyValue of ["tracker-first", "github-first"]) {
  test(`runCli --issue recognizes strategy: ${strategyValue} as the tracker-first posture (#1408)`, async () => {
    await withTempDir(async (tempDir) => {
      execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
      execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
      await writeFile(
        path.join(tempDir, ".devloops"),
        `version: 1\nstrategy: ${strategyValue}\ninputSource: phase-docs\n`,
        "utf8",
      );

      const ghStub = await writeGhStubHelper(tempDir, [noLinkedPrGraphqlEntry()], { repeatLastOnOverflow: true, logCalls: true });
      const result = await runNode(["--issue", "511"], {
        cwd: tempDir,
        // resolverTestEnv() satisfies the async-start contract explicitly (CI
        // has no ambient run-id marker; without it the CLI fails closed and
        // the tracker-read path is never reached).
        env: { ...ghStub.env, ...resolverTestEnv() },
      });

      assert.equal(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      // Reached the tracker-read path, not the local-phase short-circuit
      // (which would leave this "not_applicable" and make zero gh calls).
      assert.equal(parsed.bundle.issueLinkageResolution, "resolved_no_open_pr");
      const ghLog = await readFile(ghStub.ghLogPath, "utf8");
      assert.notEqual(ghLog.trim(), "", "expected the tracker-read path to call gh, not short-circuit to local_phase");
    }, { prefix: "resolve-dev-loop-tracker-first-strategy-" });
  });
}

// Linked-PR detection must resolve module-relative, not repoRoot-relative: a
// non-vendored consumer repo has no scripts/ tree at all, so a repoRoot-based
// lookup for the bundled detect-linked-issue-pr helper cannot find it. This
// rehearses that packaged-layout shape directly against runCli.
test("runCli --issue resolves linked-PR detection module-relative even when the target repoRoot ships no scripts/ tree", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });

    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });

    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.bundle.issueLinkageResolution, "resolved_no_open_pr");
    assert.doesNotMatch(result.stderr, /Cannot find module/);
    assertOperatorBriefing(parsed);
  }, { prefix: "resolve-dev-loop-linkage-module-relative-" });
});

test("AC5 (3127): --issue warns and starts the claim when a comment is newer than the latest grill, and a missing simplicity-review line still stops it", async () => {
  const acBody = grilledFacts().body;
  const results = { body: "## 🔬 Grill / refinement results\n\nNo gaps were found.\n\nsimplicity-review: 0 findings, 0 corrected, 0 rejected", createdAt: "2026-11-06T10:00:00Z" };
  const resolveWith = async (comments, { grillStop = false } = {}) => withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"],
        stdout: JSON.stringify({ body: acBody, lastEditedAt: null, comments: { nodes: comments } }) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      ...(grillStop ? [] : [parentEntry(735)]),
    ], { matchMode: "claims", logCalls: true });
    const input = buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
    // ADR 3181 decision 1: a grill stop reads no parent.
    if (grillStop) assert.equal((await loggedCalls(stub)).some((args) => args.includes(PARENT_QUERY_ARG)), false);
    return input;
  }, { prefix: "resolve-dev-loop-spec-changed-" });

  // r26 (#3906): a fold comment after the results comment warns and starts the claim.
  const fold = { body: "Decision: also cover the PR surface.", createdAt: "2026-11-06T11:00:00Z" };
  const changed = await resolveWith([results, fold]);
  assert.equal(changed.issueReadiness, "ready");
  assert.equal(changed.issueReadinessReason, undefined);
  assert.equal(changed.grillState.state, "grill_clean");
  assert.equal(changed.warnings.length, 1);
  assert.match(changed.warnings[0], /GRILL-SUBLOOP-SPEC-CHANGED-SINCE-GRILL.*spec_changed_since_grill.*\/dev-loops:loop-grill 735 --auto.*\/loop-grill 735 --auto/);
  const routed = buildResolveDevLoopStartupResult({ ...changed, targetPreference: "prefer_local" }, { env: { ...resolverTestEnv(), DEVLOOPS_WORKTREE_BYPASS: "1" }, cwd: os.tmpdir() });
  assert.notEqual(routed.selectedStrategy, "none");
  assert.equal(routed.issueReadinessReason, undefined);
  assert.equal(routed.warnings.length, 1);
  assert.match(routed.warnings[0], /spec_changed_since_grill/);

  // Adversarial: the same fold comment with no simplicity-review line still stops the claim.
  const noReview = { ...results, body: "## 🔬 Grill / refinement results\n\nNo gaps were found." };
  const stopped = await resolveWith([noReview, fold], { grillStop: true });
  assert.equal(stopped.issueReadiness, "needs_clarification");
  assert.equal(stopped.issueReadinessReason, "simplicity_review_missing");
  assert.match(stopped.warnings[0], /spec_changed_since_grill/);
  const stoppedRouted = buildResolveDevLoopStartupResult({ ...stopped, targetPreference: "prefer_local" }, { env: { ...resolverTestEnv(), DEVLOOPS_WORKTREE_BYPASS: "1" }, cwd: os.tmpdir() });
  assert.equal(stoppedRouted.selectedStrategy, "none");
  assert.match(stoppedRouted.warnings[0], /spec_changed_since_grill/);
  assert.match(stoppedRouted.nextAction, /loop-grill 735 --auto/);

  const clean = await resolveWith([{ body: "early note", createdAt: "2026-11-06T09:00:00Z" }, results]);
  assert.equal(clean.issueReadiness, "ready");
  assert.equal(clean.issueReadinessReason, undefined);
  assert.equal(clean.warnings, undefined);
});

test("AC5 (3127): a failed spec-change read stops startup on prefer_local with a read-failed warning", async () => {
  const acBody = "## Acceptance Criteria\n\n- it works\n\n## Simplest design\n\nOne predicate.\n";
  const failed = await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"], exitCode: 1, stderr: "gh: network error\n" },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
    ], { matchMode: "claims" });
    return buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
  }, { prefix: "resolve-dev-loop-spec-read-failed-" });
  assert.equal(failed.issueReadiness, "needs_clarification");
  assert.equal(failed.issueReadinessReason, "spec_change_read_failed");
  assert.ok(failed.warnings.some((w) => /spec-change read failed: \S/.test(w)));
  const routed = buildResolveDevLoopStartupResult({ ...failed, targetPreference: "prefer_local" }, { env: { ...resolverTestEnv(), DEVLOOPS_WORKTREE_BYPASS: "1" }, cwd: os.tmpdir() });
  assert.equal(routed.selectedStrategy, "none");
  assert.equal(routed.issueReadiness, "needs_clarification");
  assert.equal(routed.issueReadinessReason, "spec_change_read_failed");
  assert.match(routed.nextAction, /loop startup --issue 735/);
  assert.doesNotMatch(routed.nextAction, /changed after/);
  assert.ok(routed.warnings.some((w) => /spec-change read failed: \S/.test(w)));
});

test("AC5 (3127): the freshness check runs when the issue body has an AC / DoD matrix and no 'Acceptance Criteria' heading", async () => {
  const noAcBody = grilledFacts().body; // the AC / DoD matrix heading only
  const results = { body: "## 🔬 Grill / refinement results\n\nNo gaps were found.\n\n" + GRILL_REVIEW_LINE, createdAt: "2026-11-06T10:00:00Z" };
  const changed = await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"],
        stdout: JSON.stringify({ body: noAcBody, lastEditedAt: null, comments: { nodes: [results, { body: "Decision: widen scope.", createdAt: "2026-11-06T11:00:00Z" }] } }) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    return buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
  }, { prefix: "resolve-dev-loop-spec-changed-noac-" });
  assert.equal(changed.issueReadinessReason, undefined);
  assert.match(changed.warnings[0], /spec_changed_since_grill/);
});

test("3462: a clean body with an AC / DoD matrix and no 'Acceptance Criteria' heading is ready", async () => {
  const results = { body: "## 🔬 Grill / refinement results\n\nNo gaps were found.\n\n" + GRILL_REVIEW_LINE, createdAt: "2026-11-06T10:00:00Z" };
  const ready = await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"],
        stdout: JSON.stringify({ body: grilledFacts().body, lastEditedAt: null, comments: { nodes: [results] } }) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    return buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
  }, { prefix: "resolve-dev-loop-prose-ready-" });
  assert.equal(ready.issueReadiness, "ready");
  assert.equal(ready.issueReadinessReason, undefined);
});

// DESIGN-SIMPLEST-FIRST (issue 3462): startup stops every issue pickup without a clean grill, before any claim write.
const GRILL_REVIEW_LINE = "simplicity-review: 1 findings, 1 corrected, 0 rejected";
const GRILL_MATRIX = "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- none\n";
// A linked refinement doc, Non-goals and Simplest design, with no heading that names acceptance criteria.
const PROSE_BODY = "Context: prose only.\n\nSee `tmp/refinement/735-plan.md` for the matrix.\n\n## Non-goals\n\n- none\n\n## Simplest design\n\nOne predicate.\n";
function grilledFacts({ section = true, review = true, matrix = true, body: override, comments } = {}) {
  const body = override ?? `${matrix ? GRILL_MATRIX : "## Acceptance Criteria\n\n- it works\n"}${section ? "\n## Simplest design\n\nOne predicate.\n" : ""}`;
  const results = { body: `## 🔬 Grill / refinement results\n\nVerdict: grill-clean.${review ? `\n\n${GRILL_REVIEW_LINE}` : ""}`, createdAt: "2026-11-06T10:00:00Z" };
  return { body, lastEditedAt: null, comments: { nodes: comments ?? [results] } };
}

const GRILL_STOP_CASES = [
  ["never grilled", { comments: [] }, "provenance_missing"],
  // Issue 3472: the fixture repo has no tmp/refinement/735-plan.md, so the linked doc does not resolve and is no refinement artifact.
  ["never grilled, prose-only body", { body: PROSE_BODY, comments: [] }, "await_answers"],
  ["no Simplest design section", { section: false }, "simplest_design_missing"],
  ["no simplicity-review line", { review: false }, "simplicity_review_missing"],
  ["no AC / DoD matrix", { matrix: false }, "await_answers"],
  ["a failed read", null, "spec_change_read_failed"],
];

for (const preference of ["prefer_local", "prefer_github_first"]) {
  for (const [label, facts, reason] of GRILL_STOP_CASES) for (const claim of [true, false]) {
    test(`3462: ${preference} pickup stops before any claim write when ${label} (claim ${claim})`, async () => {
      const pick = await withTempDir(async (tempDir) => {
        await initRepoWithOrigin(tempDir);
        const stub = await writeGhStubHelper(tempDir, [
          noLinkedPrGraphqlEntry(),
          grillGraphqlEntry(facts),
          { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
        ], { matchMode: "claims", logCalls: true });
        const input = buildAutoResolvedInput({ issue: 735, cwd: tempDir, claim, targetPreference: preference, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } });
        return { input, log: await readFile(stub.ghLogPath, "utf8") };
      }, { prefix: "resolve-dev-loop-grill-stop-" });
      assert.doesNotMatch(pick.log, /issue edit|--add-assignee/);
      assert.equal(pick.input.issueReadinessReason, reason);
      const routed = buildResolveDevLoopStartupResult({ ...pick.input, targetPreference: preference }, { env: { ...resolverTestEnv(), DEVLOOPS_WORKTREE_BYPASS: "1" }, cwd: os.tmpdir(), claim });
      assert.equal(routed.selectedStrategy, "none");
      // The coordinator handoff rejects a needs_reconcile text without an accepted directive prefix.
      assert.equal(validateHandoffEnvelope(buildDevLoopHandoffEnvelope(routed, {}, {}, { repoSlug: "owner/repo", repoRoot: os.tmpdir() })).ok, true);
      if (reason === "spec_change_read_failed") assert.ok(routed.nextAction.includes(`\`loop startup --issue 735${claim ? " --claim" : ""}\``), routed.nextAction);
      else {
        assert.match(routed.nextAction, /loop-grill 735 --auto/);
        assert.match(routed.nextAction, /AC \/ DoD matrix.*Non-goals/);
      }
    });
  }
}

test("3472: a linked-doc-only body is ready when the linked doc exists in the repo", async () => {
  const input = await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    await mkdir(path.join(tempDir, "tmp", "refinement"), { recursive: true });
    await writeFile(path.join(tempDir, "tmp", "refinement", "735-plan.md"), "# plan\n", "utf8");
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      grillGraphqlEntry({ body: PROSE_BODY }),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    return buildAutoResolvedInput({ issue: 735, cwd: tempDir, claim: false, targetPreference: "prefer_local", env: { ...stub.env, ...resolverTestEnv() } });
  }, { prefix: "resolve-dev-loop-linked-doc-" });
  assert.equal(input.issueReadiness, "ready");
});

test("3462: a clean grill proceeds on prefer_local, with and without --lightweight", async () => {
  const run = (extra) => withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      grillGraphqlEntry({}),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "735", ...extra], { cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }, { prefix: "resolve-dev-loop-grill-cli-" });
  assert.equal((await run([])).selectedStrategy, "local_implementation");
  assert.equal((await run(["--lightweight"])).selectedStrategy, "local_implementation");
});

function grillGraphqlEntry(facts) {
  const args = ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"];
  return facts === null ? { assertArgs: args, exitCode: 1, stderr: "gh: network error\n" } : { assertArgs: args, stdout: JSON.stringify(grilledFacts(facts)) };
}

for (const [label, facts, reason] of GRILL_STOP_CASES) {
  test(`3462: --issue --lightweight --claim stops before any claim write when ${label}`, async () => {
    const { parsed, log } = await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const stub = await writeGhStubHelper(tempDir, [
        noLinkedPrGraphqlEntry(),
        grillGraphqlEntry(facts),
        { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      ], { matchMode: "claims", logCalls: true });
      const result = await runNode(["--issue", "735", "--lightweight", "--claim"], { cwd: tempDir, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } });
      assert.equal(result.code, 0, result.stderr);
      return { parsed: JSON.parse(result.stdout), log: await readFile(stub.ghLogPath, "utf8") };
    }, { prefix: "resolve-dev-loop-grill-lightweight-" });
    assert.doesNotMatch(log, /issue edit|--add-assignee/);
    assert.equal(parsed.selectedStrategy, "none");
    if (reason === "spec_change_read_failed") assert.ok(parsed.nextAction.includes("`loop startup --issue 735 --claim --lightweight`"), parsed.nextAction);
    else assert.match(parsed.nextAction, /loop-grill 735 --auto/);
  });
}

test("3462: a clean grill proceeds on prefer_github_first with a viewer-owned issue", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      grillGraphqlEntry({}),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    const input = buildAutoResolvedInput({ issue: 735, cwd: tempDir, targetPreference: "prefer_github_first", env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } });
    assert.equal(input.issueReadiness, "ready");
    assert.equal(input.issueReadinessReason, undefined);
  }, { prefix: "resolve-dev-loop-grill-clean-gh-" });
});

test("3462 AC3: resuming an issue with an open PR reads no grill facts and does not stop", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const prData = { author: { login: "test-viewer" }, state: "OPEN", isDraft: true, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [{ number: 735 }] };
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(prData) },
      { assertArgs: ["issue", "view", "735"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(735),
    ], { matchMode: "claims", logCalls: true });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) };
    const input = buildAutoResolvedInput({ issue: 735, cwd: tempDir, env });
    assert.equal(input.issueReadinessReason, undefined);
    assert.equal(input.currentState.target.pr, 740);
    assert.doesNotMatch(await readFile(stub.ghLogPath, "utf8"), /issueOrPullRequest/);
    assert.notEqual(buildResolveDevLoopStartupResult(input, { cwd: tempDir, env }).selectedStrategy, "none");
  }, { prefix: "resolve-dev-loop-grill-resume-" });
});

test("3462 AC3: --plan-file startup makes no gh call and does not stop at the grill", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const planPath = path.join(tempDir, "plan.md");
    await writeFile(planPath, "# plan\n\n## Status\n\nin progress\n\n## Objective\n\nProve it.\n\n## In scope\n\n- slice\n\n## Explicit non-goals\n\n- none\n", "utf8");
    const stub = await writeGhStubHelper(tempDir, [{ stdout: "{}\n" }], { logCalls: true, repeatLastOnOverflow: true });
    const result = await runNode(["--plan-file", planPath], { cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.issueReadinessReason, undefined);
    assert.equal((await readFile(stub.ghLogPath, "utf8")).trim(), "");
  }, { prefix: "resolve-dev-loop-grill-plan-file-" });
});

test("3462: above 100 comments startup stops at provenance_missing with the spec-change warning while the detector keeps spec_changed_since_grill", async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({ body: `note ${i}`, createdAt: "2026-11-06T11:00:00Z" }));
  const node = { ...grilledFacts({ comments: filler }), comments: { pageInfo: { hasPreviousPage: true }, nodes: filler } };
  const results = grilledFacts().comments.nodes;
  // Startup reads the last-100 window; the detector CLI is given the full comment list with --comments-file.
  const startup = await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=735", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(node) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
    ], { matchMode: "claims" });
    return buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } });
  }, { prefix: "resolve-dev-loop-grill-window-" });
  const detector = await withTempDir(async (tempDir) => {
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, node.body, "utf8");
    await writeFile(commentsPath, JSON.stringify([...results, ...filler]), "utf8");
    const stdout = captureStream();
    const runChild = async () => ({ code: 0, stdout: JSON.stringify(node), stderr: "" });
    await runDetectorCli(["--body-file", bodyPath, "--comments-file", commentsPath, "--repo", "mfittko/dev-loops", "--number", "735"], { stdout, stderr: captureStream(), runChild });
    return JSON.parse(stdout.get());
  }, { prefix: "resolve-dev-loop-grill-window-cli-" });
  // r26 (#3906): a truncated window with no results comment still stops startup at provenance_missing,
  // with the spec-change warning; the detector still reports the spec change as its reason.
  assert.equal(startup.issueReadinessReason, "provenance_missing");
  assert.match(startup.warnings[0], /spec_changed_since_grill/);
  assert.equal(detector.reason, "spec_changed_since_grill");
});

test("3462: an ungrilled issue assigned to another human keeps the ownership refusal", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      grillGraphqlEntry({ comments: [] }),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "someone-else" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({ issue: 735, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } }),
      /assigned to someone-else/,
    );
  }, { prefix: "resolve-dev-loop-grill-foreign-" });
});

test("4225: --issue <n> --ux-refine parses alone and every other selector refuses with the recovery", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--issue", "7", "--ux-refine"]);
  assert.equal(opts.uxRefine, true);
  assert.equal(opts.issue, 7);
  for (const args of [
    ["--ux-refine"],
    ["--issue", "7", "--ux-refine", "--claim"],
    ["--issue", "7", "--ux-refine", "--lightweight"],
    ["--pr", "7", "--ux-refine"],
    ["--pr", "7", "--review", "--ux-refine"],
    ["--input", "state.json", "--ux-refine"],
  ]) {
    assert.throws(() => parseResolveDevLoopStartupCliArgs(args), /rerun with --issue <n> --ux-refine and no other selector/, JSON.stringify(args));
  }
});

test("4225: --ux-refine routes an ungrilled issue assigned to another user to ux_refine with no write call", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "someone-else" }] }) },
      parentEntry(735),
    ], { matchMode: "claims", logCalls: true });
    const input = buildAutoResolvedInput({ issue: 735, uxRefine: true, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } });
    assert.equal(input.intent, "refine_issue_ux");
    assert.equal(input.issueReadinessReason, undefined);
    const result = buildResolveDevLoopStartupResult(input, { env: resolverTestEnv(), cwd: os.tmpdir() });
    assert.equal(result.ok, true);
    assert.equal(result.selectedStrategy, "ux_refine");
    assert.deepEqual(result.requiredReads, ["skills/loop-grill/SKILL.md", "skills/docs/main-agent-contract.md"]);
    assert.equal(result.canonicalStateSummary.requiresAsyncDispatch, false);
    // Only the linkage, assignee and parent reads ran: no assignee, board or issue edit.
    const calls = await loggedCalls(stub);
    assert.equal(calls.some((args) => args.includes("edit") || args.includes("--add-assignee")), false, JSON.stringify(calls));
  }, { prefix: "resolve-dev-loop-ux-refine-" });
});

test("4225: --ux-refine in a prefer_local phase-docs repository still routes to refine_issue_ux", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      parentEntry(735),
    ], { matchMode: "claims", logCalls: true });
    const input = buildAutoResolvedInput({ issue: 735, uxRefine: true, targetPreference: "prefer_local", inputSource: "phase-docs", cwd: tempDir, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } });
    assert.equal(input.intent, "refine_issue_ux");
  }, { prefix: "resolve-dev-loop-ux-refine-localfirst-" });
});

for (const [harness, identity] of [
  ["Pi", { [NATIVE_PI_SESSION_MARKER]: "foreign", DEVLOOPS_RUN_ID: undefined, PI_SUBAGENT_RUN_ID: undefined }],
  ["Claude", { [CLAUDE_HARNESS_MARKER]: "1", DEVLOOPS_RUN_ID: "pi-session-incumbent" }],
]) test(`4225: ${harness} UX startup routes without writing the lane file, board or assignee`, async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const file = writeRunContext({ runId: "pi-session-incumbent", root: lane });
    const before = readFileSync(file, "utf8");
    const stub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      parentEntry(735),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "735", "--ux-refine"], {
      cwd: lane,
      env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined, ...identity }) },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).selectedStrategy, "ux_refine");
    assert.equal(readFileSync(file, "utf8"), before);
    const calls = await loggedCalls(stub);
    assert.equal(calls.some((args) => args.includes("project") || args.includes("edit") || args.includes("--add-assignee")), false, JSON.stringify(calls));
  }, { prefix: "resolve-dev-loop-ux-refine-runcli-" });
});

test("ordinary Pi issue startup still heartbeats a matching lane", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const env = { ...piClaimEnv("incumbent"), DEVLOOPS_RUN_ID: "pi-session-incumbent" };
    const file = writeRunContext({ runId: env.DEVLOOPS_RUN_ID, root: lane });
    const before = JSON.parse(readFileSync(file, "utf8"));
    const stub = await writeGhStubHelper(tempDir, ownedIssueEntries(), { matchMode: "claims" });
    const result = await runNode(["--issue", "735"], { cwd: lane, env: { ...claimEnv(stub), ...env } });
    assert.equal(result.code, 0, result.stderr);
    const { lastHeartbeatAt, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(Date.parse(lastHeartbeatAt) > 0);
    assert.deepEqual(rest, before);
  });
});

test("4225: --ux-refine refuses an issue that already has an open linked PR", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
    ], { matchMode: "claims" });
    assert.throws(
      () => buildAutoResolvedInput({ issue: 735, uxRefine: true, cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } }),
      /--ux-refine refused: issue #735 already has open linked PR #740/,
    );
  }, { prefix: "resolve-dev-loop-ux-refine-linked-" });
});

test("local-first phase-doc intake fires no tracker artifact / Copilot call before promotion (#953 AC3)", async () => {
  // local-first comes from the shipped extension defaults (settings only sets
  // inputSource), proving the low-noise intake holds with the shipped posture.
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\ninputSource: phase-docs\n",
      "utf8",
    );

    // Logging stub: any gh invocation appends to the log.
    const ghStub = await writeGhStubHelper(tempDir, [], { logCalls: true });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });

    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.bundle.issueLinkageResolution, "not_applicable");

    // Zero tracker side effects during intake. The stub is scripted with an
    // empty sequence and exits non-zero on ANY gh invocation, so `result.code
    // === 0` above already proves intake made no gh call at all — and therefore
    // no `gh issue/pr create` and no Copilot dispatch. The empty call log is the
    // direct evidence of that property (mirrors the P3/P4 refine/promote tests).
    const ghLog = await readFile(ghStub.ghLogPath, "utf8");
    assert.equal(ghLog.trim(), "", `local-first intake made no gh call; got: ${ghLog}`);
  }, { prefix: "resolve-dev-loop-953-ac3-" });
});

for (const author of ["some-human-dev", "app/other-bot", "copilot-swe-agent", "app/copilot-swe-agent"]) for (const assignee of ["test-viewer", "copilot-swe-agent"]) {
  const copilotAuthored = author.endsWith("copilot-swe-agent");
  test(`linked issue and PR entrypoints converge for ${author} assigned to ${assignee}`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const prData = { author: { login: author }, state: "OPEN", isDraft: true,
        assignees: [{ login: assignee }], closingIssuesReferences: [{ number: 735 }] };
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(prData) },
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(prData) },
        { assertArgs: ["issue", "view", "735"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
        { assertArgs: ["issue", "view", "735"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
        { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
        { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
        parentEntry(735),
        parentEntry(735),
      ], { matchMode: "claims" });
      const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) };
      const fromIssue = buildAutoResolvedInput({ issue: 735, cwd: tempDir, env });
      const fromPr = buildAutoResolvedInput({ pr: 740, cwd: tempDir, env });
      assert.deepEqual(fromIssue, fromPr);
      assert.equal(fromPr.currentState.target.issue, 735);
      assert.equal(fromPr.currentState.ownership, copilotAuthored ? "copilot" : "external_human");
      assert.equal(fromPr.draftStart?.reviewGate, assignee === "test-viewer" ? "draft_gate" : undefined);
      const fromIssueResult = buildResolveDevLoopStartupResult(fromIssue, { cwd: tempDir, env });
      const fromPrResult = buildResolveDevLoopStartupResult(fromPr, { cwd: tempDir, env });
      assert.equal(fromPrResult.selectedStrategy, copilotAuthored ? "copilot_pr_followup" : "external_pr_followup");
      assert.deepEqual(fromIssueResult, fromPrResult);
      assert.equal(fromPrResult.draftStart?.reviewGate, assignee === "test-viewer" ? "draft_gate" : undefined);
    });
  });
}

for (const [label, facts, error, recovery] of [
  ["multiple closing issues", { closingIssuesReferences: [{ number: 42 }, { number: 7 }, { number: 42 }] }, /multiple closing issues.*#7, #42/, "dev-loops loop startup --issue 7"],
  ["missing author", { author: null }, /author could not be read.*fail closed/],
]) test(`PR startup refuses ambiguous or unreadable authority: ${label}`, async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [{ stdout: JSON.stringify({ state: "OPEN",
      author: { login: "test-viewer" }, assignees: [{ login: "test-viewer" }], ...facts }) }]);
    assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir,
      env: { ...stub.env, ...resolverTestEnv() } }), (e) => error.test(e.message) && e.recovery === recovery);
  });
});

for (const [label, issue, foreign, check] of [
  ["a named closing issue binds the unit", 42, null, (run) => assert.equal(run().currentState.target.issue, 42)],
  ["a named non-closing issue refuses with recovery", 900, null,
    (run) => assert.throws(run, (e) => /multiple closing issues.*#7, #42/.test(e.message) && e.recovery === "dev-loops loop startup --issue 7")],
  ["a foreign-owned secondary closing issue refuses", 7, 42,
    (run) => assert.throws(run, /linked issue #42 is assigned to foreign-dev/)],
]) test(`--issue on a PR with several closing issues: ${label}`, async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const own = { assignees: [{ login: "test-viewer" }] };
    const closes = [{ number: 7 }, { number: 42 }];
    const pr = { state: "OPEN", author: { login: "test-viewer" }, assignees: [{ login: "test-viewer" }], closingIssuesReferences: closes };
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(pr) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(pr) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      ...closes.map(({ number }) => ({ assertArgs: ["issue", "view", String(number)],
        stdout: JSON.stringify(number === foreign ? { assignees: [{ login: "foreign-dev" }] } : own) })),
      parentEntry(issue),
    ], { matchMode: "claims" });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) };
    check(() => buildAutoResolvedInput({ issue, cwd: tempDir, env }));
  });
});

test("--issue on a PR closing 7 and 42 routes like the PR closing only 42", async () => {
  const routed = async (tempDir, closes) => {
    const own = { assignees: [{ login: "test-viewer" }] };
    const pr = { state: "OPEN", author: { login: "test-viewer" }, assignees: [{ login: "test-viewer" }], closingIssuesReferences: closes };
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(pr) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(pr) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      ...closes.map(({ number }) => ({ assertArgs: ["issue", "view", String(number)], stdout: JSON.stringify(own) })),
      parentEntry(42),
    ], { matchMode: "claims" });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) };
    return buildResolveDevLoopStartupResult(buildAutoResolvedInput({ issue: 42, cwd: tempDir, env }), { cwd: tempDir, env });
  };
  const run = (closes) => withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    return routed(tempDir, closes);
  });
  const multi = await run([{ number: 7 }, { number: 42 }]);
  const single = await run([{ number: 42 }]);
  assert.equal(multi.selectedStrategy, single.selectedStrategy);
  assert.equal(multi.canonicalStateSummary.loopState, single.canonicalStateSummary.loopState);
});

test("PR startup refuses an unreadable PR on the plain path (gh pr view exits 1)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], exitCode: 1, stderr: "gh: not found\n" },
    ]);
    assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir,
      env: { ...stub.env, ...resolverTestEnv() } }), /PR #740 could not be read.*fail closed/);
  });
});

for (const [label, closes, expected] of [["different issue", [{ number: 900 }], /closes issue #900/], ["no issue", [], /closes no issue/]]) {
  test(`--issue refuses a linked PR whose closing issue differs from the requested issue: ${label}`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ state: "OPEN",
          author: { login: "test-viewer" }, assignees: [{ login: "test-viewer" }], closingIssuesReferences: closes }) },
      ], { matchMode: "claims" });
      assert.throws(() => buildAutoResolvedInput({ issue: 735, cwd: tempDir,
        env: { ...stub.env, ...resolverTestEnv() } }), new RegExp(`issue #735.*PR #740.*${expected.source}`));
    });
  });
  test(`--issue --claim refuses a mismatched closing issue before any PR edit: ${expected}`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ state: "OPEN",
          author: { login: "test-viewer" }, assignees: [], closingIssuesReferences: closes }) },
      ], { matchMode: "claims", logCalls: true });
      assert.throws(() => buildAutoResolvedInput({ issue: 735, cwd: tempDir, claim: true,
        env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } }), new RegExp(`issue #735.*PR #740.*${expected.source}`));
      const calls = (await readFile(stub.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      assert.deepEqual(calls.filter((args) => args[0] === "pr" && args[1] === "edit"), []);
    });
  });
}

test("body-only closing references remain foreign-ownership guards without becoming coordinator authority", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ state: "OPEN",
        author: { login: "test-viewer" }, assignees: [{ login: "test-viewer" }],
        closingIssuesReferences: [], body: "Closes #735" }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      { assertArgs: ["issue", "view", "735"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
    ], { matchMode: "claims" });
    assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir,
      env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) } }), /linked issue #735 is assigned to foreign-dev/);
  });
});

// Loop-target model: parent identity, cross-repository references, closed PRs and body/link disagreement.
const OWN_ASSIGNEES = JSON.stringify({ assignees: [{ login: "test-viewer" }] });
const VIEWER = { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) };
const FOREIGN_REPO = { name: "repo", owner: { login: "other" } };
const openPr = (facts) => ({ author: { login: "test-viewer" }, state: "OPEN", mergedAt: null, isDraft: true,
  assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "", ...facts });
const gatedEnv = (stub) => ({ ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) });
const loggedCalls = async (stub) => (await readFile(stub.ghLogPath, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

async function startChild(entrypoint, parent) {
  return withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const entries = entrypoint === "issue"
      ? [noLinkedPrGraphqlEntry(), grillGraphqlEntry({}), { assertArgs: ["issue", "view", "735", "assignees"], stdout: OWN_ASSIGNEES }]
      : [{ assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ closingIssuesReferences: [{ number: 735 }] })) },
        { assertArgs: ["issue", "view", "735", "assignees"], stdout: OWN_ASSIGNEES }];
    const stub = await writeGhStubHelper(tempDir, [...entries, VIEWER, parentEntry(735, parent)], { matchMode: "claims" });
    const env = gatedEnv(stub);
    const input = buildAutoResolvedInput(entrypoint === "issue"
      ? { issue: 735, cwd: tempDir, targetPreference: "prefer_github_first", env }
      : { pr: 740, cwd: tempDir, env });
    return { input, result: buildResolveDevLoopStartupResult(input, { cwd: tempDir, env }) };
  });
}

for (const [label, parent, expected] of [
  ["a same-repository parent", { number: 700, repository: { nameWithOwner: "mfittko/dev-loops" } }, 700],
  ["no parent", null, undefined],
  ["a parent in another repository", { number: 700, repository: { nameWithOwner: "other/repo" } }, undefined],
]) test(`issue and PR entrypoints bind the child slice issue with ${label}`, async () => {
  for (const entrypoint of ["issue", "pr"]) {
    const { input, result } = await startChild(entrypoint, parent);
    const { target } = input.currentState;
    assert.equal(target.issue, 735, entrypoint);
    assert.equal(target.parentIssue, expected, entrypoint);
    assert.equal(Object.hasOwn(target, "parentIssue"), expected !== undefined, entrypoint);
    assert.equal(result.bundle.activeArtifact.parentIssue, expected, entrypoint);
    assert.equal(result.canonicalStateSummary.target.parentIssue, expected, entrypoint);
  }
});

test("a Refs slice-line PR binds the slice issue as the target issue and reads its parent once", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ body: "Refs #735 [slice: s1]" })) },
      { assertArgs: ["issue", "view", "735"], stdout: OWN_ASSIGNEES },
      VIEWER,
      parentEntry(735, null),
    ], { matchMode: "claims", logCalls: true });
    const input = buildAutoResolvedInput({ pr: 740, cwd: tempDir, env: gatedEnv(stub) });
    assert.equal(input.currentState.target.issue, 735);
    assert.equal((await loggedCalls(stub)).filter((args) => args.includes(PARENT_QUERY_ARG)).length, 1);
  });
});

for (const [label, pr, expected] of [
  ["one slice line binds its issue", { body: "Refs #735 [slice: s1]" }, 735],
  ["a bare Refs line binds nothing", { body: "Refs #735" }, null],
  ["two slice lines bind nothing", { body: "Refs #735 [slice: s1]\nRefs #736 [slice: s2]" }, null],
  ["a slice line plus a closing keyword binds nothing", { body: "Refs #735 [slice: s1]\nCloses #736" }, null],
  ["no body binds nothing", {}, null],
  ["a non-empty closing list wins over the slice line", { body: "Refs #735 [slice: s1]", closingIssuesReferences: [{ number: 900 }] }, 900],
]) test(`selectPrClosingIssue: ${label}`, () => {
  assert.equal(selectPrClosingIssue({ closingIssuesReferences: [], ...pr }), expected);
});

test("a Refs slice-line PR whose slice issue is assigned to another user refuses before any claim", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ body: "Refs #735 [slice: s1]", assignees: [] })) },
      VIEWER,
      { assertArgs: ["issue", "view", "735"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
      parentEntry(735, null),
    ], { matchMode: "claims", logCalls: true });
    assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir, claim: true, env: gatedEnv(stub) }),
      /linked issue #735 is assigned to foreign-dev/);
    assert.deepEqual((await loggedCalls(stub)).filter((args) => args[0] === "pr" && args[1] === "edit"), []);
  });
});

for (const [label, closes, body, issue] of [
  ["a foreign-only PR takes the zero-issue path", [{ number: 900, repository: FOREIGN_REPO }], "", null],
  ["a local plus a foreign reference binds the local issue", [{ number: 735 }, { number: 7, repository: FOREIGN_REPO }], "", 735],
  ["a foreign reference with a local issue's number binds nothing", [{ number: 735, repository: FOREIGN_REPO }], "Closes other/repo#735", null],
]) test(`cross-repository closing references: ${label}`, async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ closingIssuesReferences: closes, body })) },
      VIEWER,
      ...(issue ? [{ assertArgs: ["issue", "view", String(issue)], stdout: OWN_ASSIGNEES }, parentEntry(issue, null)] : []),
    ], { matchMode: "claims", logCalls: true });
    const input = buildAutoResolvedInput({ pr: 740, cwd: tempDir, env: gatedEnv(stub) });
    assert.equal(input.currentState.target.issue, issue);
    const viewed = (await loggedCalls(stub)).filter((args) => args[0] === "issue" && args[1] === "view").map((args) => Number(args[2]));
    assert.deepEqual(viewed, issue ? [issue] : []);
  });
});

for (const [state, facts] of [["closed", { state: "CLOSED" }], ["merged", { state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" }]]) {
  test(`coordinator startup on a ${state} PR refuses with pr_not_open before selection, ownership reads and any claim`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ ...facts, assignees: [],
          closingIssuesReferences: [{ number: 42 }, { number: 7 }], body: "Closes #900" })) },
      ], { matchMode: "claims", logCalls: true });
      assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir, claim: true, env: gatedEnv(stub) }), (error) =>
        error.message.startsWith("pr_not_open:") && error.reason === "pr_not_open"
        && error.detail?.state === state && error.recovery === "operator");
      assert.deepEqual((await loggedCalls(stub)).map((args) => args.slice(0, 2)), [["pr", "view"]]);
    });
  });
}

for (const flag of ["--review", "--ui-review"]) {
  for (const [state, facts] of [["closed", { state: "CLOSED" }], ["merged", { state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" }]]) {
    test(`${flag} on an unassigned ${state} PR refuses with pr_not_open and no review hint`, async () => {
      await withTempDir(async (tempDir) => {
        await initRepoWithOrigin(tempDir);
        const stub = await writeGhStubHelper(tempDir, [
          { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ ...facts, assignees: [] })) },
        ], { matchMode: "claims", logCalls: true });
        const result = await runNodeHelper(scriptPath, ["--pr", "740", flag], { cwd: tempDir, env: gatedEnv(stub) });
        assert.notEqual(result.code, 0);
        const out = result.stdout + result.stderr;
        assert.match(out, new RegExp(`pr_not_open: PR #740 is ${state}; there is nothing to review`));
        assert.doesNotMatch(out, /--review|--ui-review/);
        assert.deepEqual((await loggedCalls(stub)).map((args) => args.slice(0, 2)), [["pr", "view"]]);
        const failure = JSON.parse(result.stderr.trim().split("\n").at(-1));
        assert.equal(failure.reason, "pr_not_open");
        assert.equal(failure.detail.state, state);
        assert.equal(failure.recovery, "operator");
      });
    });
  }
}

for (const [label, closes, linked, claim] of [
  ["no GitHub link", [], 735, true],
  ["GitHub link B", [{ number: 900 }], 900, true],
  ["GitHub link B on a viewer-assigned PR without --claim", [{ number: 900 }], 900, false],
]) {
  test(`a body Closes #735 with ${label} refuses with closing_reference_disagreement before any claim`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const assignees = claim ? [] : [{ login: "test-viewer" }];
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ assignees, closingIssuesReferences: closes, body: "Closes #735" })) },
        { assertArgs: ["issue", "view", String(linked)], stdout: OWN_ASSIGNEES },
        VIEWER,
        parentEntry(linked, null),
      ], { matchMode: "claims", logCalls: true });
      assert.throws(() => buildAutoResolvedInput({ pr: 740, cwd: tempDir, claim, env: gatedEnv(stub) }), (error) =>
        error.message.startsWith("closing_reference_disagreement:") && error.reason === "closing_reference_disagreement"
        && JSON.stringify(error.detail) === JSON.stringify({ body: [735], github: closes.map(({ number }) => number) })
        && error.recovery.startsWith("dev-loops pr edit --repo mfittko/dev-loops --pr 740 "));
      assert.equal((await loggedCalls(stub)).some((args) => args[1] === "edit"), false);
    });
  });
}

test("a GitHub closing link the body does not name binds that issue", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr({ closingIssuesReferences: [{ number: 735 }] })) },
      { assertArgs: ["issue", "view", "735"], stdout: OWN_ASSIGNEES },
      VIEWER,
      parentEntry(735, null),
    ], { matchMode: "claims" });
    assert.equal(buildAutoResolvedInput({ pr: 740, cwd: tempDir, env: gatedEnv(stub) }).currentState.target.issue, 735);
  });
});

// The spawned CLI reaches the direct-run catch, which prints the typed reason and detail.
for (const [reason, facts, detail] of [
  ["pr_not_open", { state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" }, { state: "merged" }],
  ["closing_reference_disagreement", { closingIssuesReferences: [{ number: 900 }], body: "Closes #735" }, { body: [735], github: [900] }],
]) test(`the startup CLI prints ${reason} with its reason and detail`, async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(openPr(facts)) },
      { assertArgs: ["issue", "view", "900"], stdout: OWN_ASSIGNEES },
      VIEWER,
      parentEntry(900, null),
    ], { matchMode: "claims" });
    const result = await runNodeHelper(scriptPath, ["--pr", "740"], { cwd: tempDir, env: gatedEnv(stub) });
    assert.equal(result.code, 1, result.stderr);
    const failure = JSON.parse(result.stderr.trim().split("\n").at(-1));
    assert.equal(failure.ok, false);
    assert.equal(failure.reason, reason);
    assert.deepEqual(failure.detail, detail);
    assert.ok(failure.error.startsWith(`${reason}:`));
  });
}, 30000);

test("buildAutoResolvedInput detects Copilot authorship from linked PR author", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    // Stub gh pr view to return Copilot author. The ownership gate also reads
    // the issue's own assignees + viewer login (order-independent "claims"
    // matching): stub it as assigned to the viewer so the gate passes and the
    // linked-PR authorship path below is reached.
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", assignees: [{ login: "test-viewer" }], closingIssuesReferences: [{ number: 735 }] }) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "735"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_RUN_ID: "test-run-copilot-author", DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    // Ownership should be copilot since the PR author is copilot-swe-agent
    assert.equal(parsed.bundleKind, "resolved");
    assert.equal(parsed.selectedStrategy, "copilot_pr_followup");
    assert.equal(parsed.canonicalStateSummary.ownership, "copilot");
    assert.equal(parsed.canonicalStateSummary.nextActor, "copilot");
    // PR target should be the linked PR number (transformed from issue+linkedPr)
    assert.equal(parsed.canonicalStateSummary.target.pr, 740);
  }, { prefix: "resolve-dev-loop-copilot-author-" });
});

test("buildAutoResolvedInput detects external_human authorship from linked PR author", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(740) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ author: { login: "some-human-dev" }, state: "OPEN", assignees: [{ login: "test-viewer" }], closingIssuesReferences: [{ number: 735 }] }) },
      { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(735),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "735"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_RUN_ID: "test-run-external-author", DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.bundleKind, "resolved");
    assert.equal(parsed.selectedStrategy, "external_pr_followup");
    assert.equal(parsed.canonicalStateSummary.ownership, "external_human");
    assert.equal(parsed.canonicalStateSummary.nextActor, "external_human");
    assert.equal(parsed.canonicalStateSummary.target.pr, 740);
  }, { prefix: "resolve-dev-loop-external-author-" });
});

// ---------------------------------------------------------------------------
// Single-contributor ownership gate (issue #1377): unassigned work is
// impossible by construction — the resolver requires assigned_to_me and
// fails closed on anything else (assigned_to_other, unassigned), naming a
// distinct remedy in each case. assigned_to_copilot keeps its existing flow.
// ---------------------------------------------------------------------------

async function initRepoWithOrigin(tempDir) {
  execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
}

// The stalled Git probe consumes 10 seconds before the remaining real checkout comparisons.
test("--issue resumes a committed worker at pre-PR review without writing lane state", { timeout: 90000 }, async () => {
  await withTempDir(async (tempDir) => {
    initGitFixture(tempDir, { branch: "main", remote: "git@github.com:mfittko/dev-loops.git" });
    const git = (args, cwd = tempDir) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const lane = resolveWorktreePath({ repoRoot: realpathSync(tempDir), kind: "issue", number: 3891 });
    const codex = { CODEX_THREAD_ID: "worker", CLAUDECODE: undefined };
    const startup = (cwd = tempDir, listing, harness = codex) => withTempDir(async (stubDir) => {
      if (listing) {
        const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        await writeFile(path.join(stubDir, "git.listing"), listing);
        await writeFile(path.join(stubDir, "git"), `#!/bin/sh
if [ "$*" = "worktree list --porcelain" ]; then exec cat "$0.listing"; fi
if [ "$*" = "rev-parse --abbrev-ref origin/HEAD" ] && [ "$STALL_BASE" = 1 ]; then exec sleep 12; fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
      }
      const stub = await writeGhStubHelper(stubDir, [
        noLinkedPrGraphqlEntry(),
        { assertArgs: ["api", "graphql", "number=3891", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
        { assertArgs: ["issue", "view", "3891", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
        parentEntry(3891),
      ], { matchMode: "claims" });
      const result = await runNode(["--issue", "3891"], { cwd, env: { ...stub.env, ...resolverTestEnv(), ...harness } });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    });

    const noWorktree = await startup();
    assert.equal(noWorktree.laneCommits, undefined);
    git(["worktree", "add", "--quiet", "-b", "issue-3891", lane]);
    assert.deepEqual(await startup(), noWorktree, "zero ahead preserves startup output");
    const beforeCommit = git(["worktree", "list", "--porcelain"]);
    const otherHarnesses = [
      { CODEX_THREAD_ID: undefined, CLAUDECODE: undefined },
      { CODEX_THREAD_ID: undefined, CLAUDECODE: "1" },
      { ...codex, CLAUDECODE: "1" },
    ];
    const baseline = [];
    for (const env of otherHarnesses) baseline.push(await startup(tempDir, undefined, env));

    git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "worker completed"], lane);
    const head = git(["rev-parse", "HEAD"], lane);
    const tmp = path.join(tempDir, "tmp");
    const before = readdirSync(tmp, { recursive: true }).sort();
    const resumed = await startup();
    for (const [index, env] of otherHarnesses.entries()) {
      assert.deepEqual(await startup(tempDir, undefined, env), baseline[index], JSON.stringify(env));
    }
    assert.deepEqual(resumed.laneCommits, { branch: "issue-3891", head });
    assert.match(resumed.nextAction, new RegExp(`pre-PR review.*${head}`));
    assert.deepEqual(await startup(tempDir, beforeCommit), resumed, "live HEAD wins over the pre-commit listing");
    const { warnings: stalled, ...unchanged } = await startup(tempDir, beforeCommit, { ...codex, STALL_BASE: "1" });
    assert.deepEqual(unchanged, noWorktree);
    assert.equal(stalled.length, 1);
    assert.match(stalled[0], /laneCommits.*ETIMEDOUT/);
    await withTempDir(async (foreign) => {
      initGitFixture(foreign, { branch: "master", remote: "git@github.com:mfittko/dev-loops.git" });
      const previous = process.env.GIT_DIR;
      try {
        process.env.GIT_DIR = path.join(foreign, ".git");
        assert.deepEqual((await startup()).laneCommits, resumed.laneCommits, "base detection ignores a foreign Git directory");
      } finally {
        if (previous === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = previous;
      }
    });
    assert.doesNotMatch(resumed.nextAction, /dispatch|plan or implement/i);
    const envelope = buildDevLoopHandoffEnvelope(resumed, {}, {}, { repoSlug: "mfittko/dev-loops", repoRoot: tempDir });
    assert.equal(envelope.nextAction, resumed.nextAction);
    assert.deepEqual(await startup(lane), resumed);
    assert.deepEqual(readdirSync(tmp, { recursive: true }).sort(), before);

    git(["update-ref", "-d", "refs/remotes/origin/main"]);
    const { warnings, ...failedRead } = await startup();
    assert.deepEqual(failedRead, noWorktree);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /laneCommits.*origin\/main/);

    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
    renameSync(lane, `${lane}-moved`);
    mkdirSync(lane);
    assert.deepEqual(await startup(), noWorktree, "a stale registration and replacement directory carry no committed progress");
    await withTempDir(async (foreign) => {
      git(["clone", "--quiet", tempDir, foreign]);
      git(["worktree", "add", "--quiet", "-b", "issue-3891", lane, "origin/issue-3891"], foreign);
      assert.equal(git(["rev-parse", "HEAD"], lane), head);
      assert.deepEqual(await startup(), noWorktree, "the same branch in another clone is not this lane");
    });
  });
});

test("--issue assigned_to_other fails closed naming the foreign assignee (no readiness bundle)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Issue #511 is assigned to foreign-dev, not the current viewer/);
    assert.match(result.stderr, /Have the owner unassign it, or pick a different item/);
    assert.doesNotMatch(result.stderr, /--review/);
  }, { prefix: "resolve-dev-loop-ownership-issue-other-" });
});

test("--issue: a claim-contested race's raced-past loser sees only the tiebreak winner and fails closed foreign (convergence backstop)", async () => {
  // Shape of the interleaving this pins: the pickup tiebreak winner removed
  // the loser's login (resolve-active-board-item.mjs), so by the time the
  // raced-past loser reaches its own startup gate, gh reports only the
  // winner as assignee — never both, never the loser itself.
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "tiebreak-winner" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "raced-past-loser" }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Issue #511 is assigned to tiebreak-winner, not the current viewer/);
  }, { prefix: "resolve-dev-loop-ownership-issue-raced-past-loser-" });
});

test("--issue unassigned fails closed naming the exact claim command (no readiness bundle)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /Issue #511 is not claimed by any contributor.*re-run the same command with --claim.*dev-loops-run scripts\/github\/edit-issue\.mjs --repo mfittko\/dev-loops --issue 511 --add-assignee @me/s,
    );
    assert.doesNotMatch(result.stderr, /--review/);
  }, { prefix: "resolve-dev-loop-ownership-issue-unassigned-" });
});

test("--issue assigned to the viewer (assigned_to_me) proceeds", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "local_implementation");
  }, { prefix: "resolve-dev-loop-ownership-issue-me-" });
});

test("DEVLOOPS_OWNERSHIP_BYPASS=1 skips the ownership gate for read-only inspection (e.g. info.mjs)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // Foreign-owned and unclaimed would normally fail closed; the bypass lets a
    // read-only preview through without ever calling gh api user.
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
  }, { prefix: "resolve-dev-loop-ownership-bypass-" });
});

test("--issue assigned_to_copilot is unchanged: proceeds and never resolves a viewer login", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // No "api user" entry at all: if the copilot short-circuit regressed and
    // the gate tried to resolve a viewer login anyway, the unmatched claims-mode
    // call would fail closed and this test would catch that regression.
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "copilot-swe-agent" }] }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
  }, { prefix: "resolve-dev-loop-ownership-issue-copilot-" });
});

test("--issue fails closed with a distinct reason when the viewer login cannot be resolved", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "someone" }] }) },
      { assertArgs: ["api", "user"], exitCode: 1, stderr: "gh: not authenticated\n" },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Unable to resolve the current GitHub viewer login/);
    assert.match(result.stderr, /cannot verify or claim single-contributor ownership/);
  }, { prefix: "resolve-dev-loop-ownership-issue-viewer-fail-" });
});

test("--pr assigned_to_other fails closed naming the foreign assignee", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "foreign-dev" }], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /PR #740 is assigned to foreign-dev, not the current viewer/);
    assert.match(result.stderr, /read-only review that needs no ownership.*dev-loops loop startup --pr 740 --review/s);
  }, { prefix: "resolve-dev-loop-ownership-pr-other-" });
});

test("--issue --claim on an unassigned issue claims once and proceeds", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      { assertArgs: ["issue", "edit", "511", "--repo", "mfittko/dev-loops", "--add-assignee", "@me"], stdout: "" },
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "511", "--claim"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
    assert.equal(await editCalls(ghStub), 1);
  }, { prefix: "resolve-dev-loop-claim-issue-" });
});

test("--issue --claim under test mode without the stub attestation refuses before any gh edit (issue 3104)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      { assertArgs: ["issue", "edit", "511", "--repo", "mfittko/dev-loops", "--add-assignee", "@me"], stdout: "" },
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    // Subprocess: the guard reads test mode from the executing process only.
    const env = { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }), NODE_ENV: "test" };
    delete env.DEV_LOOPS_GH_STUB;
    const result = await runNodeHelper(scriptPath, ["--issue", "511", "--claim"], { cwd: tempDir, env });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    const payload = JSON.parse(result.stderr.trim());
    assert.equal(payload.ok, false);
    assert.match(payload.error, /^GitHub write helper "startup claim" was called in test mode without an injected stub/);
    assert.match(payload.error, /refusing to reach a live GitHub write path/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-unstubbed-" });
});

test("--pr --claim on an unassigned PR claims once and proceeds", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["pr", "edit", "740", "--repo", "mfittko/dev-loops", "--add-assignee", "@me"], stdout: "" },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).ok, true);
    assert.equal(await editCalls(ghStub), 1);
  }, { prefix: "resolve-dev-loop-claim-pr-" });
});

test("--pr --claim on a foreign-assigned PR still refuses and performs no write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "foreign-dev" }], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /PR #740 is assigned to foreign-dev/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-other-" });
});

async function editCalls(ghStub) {
  const log = await readFile(ghStub.ghLogPath, "utf8");
  return log.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((args) => args[1] === "edit").length;
}

const claimEnv = (ghStub) => ({ ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) });
const viewerEntry = { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) };

test("--issue --claim on a foreign-assigned issue refuses and performs no write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
      viewerEntry,
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "511", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Issue #511 is assigned to foreign-dev, not the current viewer/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-issue-other-" });
});

test("--claim on a viewer-assigned PR is a no-op", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
      },
      viewerEntry,
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-noop-" });
});

test("--pr --claim fails closed when the claim write fails", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["pr", "edit", "740"], exitCode: 1, stderr: "boom" },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /could not be claimed/);
  }, { prefix: "resolve-dev-loop-claim-pr-fail-" });
});

test("--pr --claim with a foreign-owned linked issue refuses before any claim write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [{ number: 41 }], body: "" }),
      },
      { assertArgs: ["issue", "view", "41"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
      viewerEntry,
      parentEntry(41),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /linked issue #41 is assigned to foreign-dev/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-linked-" });
});

test("--pr --claim on a closed unassigned PR does not claim", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "CLOSED", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(await editCalls(ghStub), 0);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^pr_not_open: PR #740 is closed/);
    assert.doesNotMatch(result.stderr, /re-run the same command/);
  }, { prefix: "resolve-dev-loop-claim-pr-closed-" });
});

test("--pr --claim with a failing pr view refuses and performs no write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["pr", "view", "740"], exitCode: 1, stderr: "timeout" },
      { assertArgs: ["pr", "edit", "740"], stdout: "" },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /could not be claimed/);
    assert.match(result.stderr, /could not be read.*fail closed.*--claim was not applied/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-readfail-" });
});

test("--issue --claim with a failing assignees read refuses and performs no write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], exitCode: 1, stderr: "timeout" },
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
      { assertArgs: ["issue", "edit", "511"], stdout: "" },
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "511", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /could not be claimed/);
    assert.match(result.stderr, /--claim was not applied/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-issue-readfail-" });
});

test("--pr --claim with an unreadable linked issue refuses and performs no write", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [{ number: 41 }], body: "" }),
      },
      { assertArgs: ["issue", "view", "41"], exitCode: 1, stderr: "timeout" },
      { assertArgs: ["pr", "edit", "740"], stdout: "" },
      viewerEntry,
      parentEntry(41),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /linked issue #?41 could not be read/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-linked-readfail-" });
});

for (const route of ["--issue", "--pr"]) test(`${route} --claim with a failing parent read refuses and performs no write`, async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const entries = route === "--issue"
      ? [noLinkedPrGraphqlEntry(),
        { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
        { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
        { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) }]
      : [{ assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [{ number: 511 }], body: "" }) },
        { assertArgs: ["issue", "view", "511"], stdout: JSON.stringify({ assignees: [] }) }];
    const ghStub = await writeGhStubHelper(tempDir, [...entries, viewerEntry,
      { assertArgs: ["api", "graphql", "number=511", PARENT_QUERY_ARG], exitCode: 1, stderr: "timeout" },
      { assertArgs: [route.slice(2), "edit"], stdout: "" },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode([route, route === "--issue" ? "511" : "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /parent\{number/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-parent-readfail-" });
});

test("--issue --claim on a closed unassigned issue does not claim", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "CLOSED" }) },
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "511", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--claim was not applied/);
    assert.doesNotMatch(result.stderr, /re-run the same command/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-issue-closed-" });
});

test("--issue --claim fails closed when the claim write fails", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
      { assertArgs: ["issue", "edit", "511"], exitCode: 1, stderr: "boom" },
      parentEntry(511),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--issue", "511", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /could not be claimed/);
  }, { prefix: "resolve-dev-loop-claim-issue-fail-" });
});

test("--pr --claim on a foreign PR with a foreign linked issue prints the PR foreign-owner text", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "foreign-dev" }], closingIssuesReferences: [{ number: 41 }], body: "" }),
      },
      { assertArgs: ["issue", "view", "41"], stdout: JSON.stringify({ assignees: [{ login: "other-dev" }] }) },
      viewerEntry,
      parentEntry(41),
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /PR #740 is assigned to foreign-dev/);
    assert.equal(await editCalls(ghStub), 0);
  }, { prefix: "resolve-dev-loop-claim-pr-foreign-linked-" });
});

test("--pr unassigned fails closed naming the exact claim command", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /PR #740 is not claimed by any contributor.*re-run the same command with --claim.*dev-loops-run scripts\/github\/edit-pr\.mjs --repo mfittko\/dev-loops --pr 740 --add-assignee @me/s,
    );
    assert.match(result.stderr, /read-only review that needs no ownership.*dev-loops loop startup --pr 740 --review/s);
  }, { prefix: "resolve-dev-loop-ownership-pr-unassigned-" });
});

test("--pr assigned to the viewer proceeds", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    // Byte-unchanged plain --pr path (issue #1362): --ui-review must never
    // change the default routing outcome when the flag is absent.
    assert.equal(parsed.selectedStrategy, "copilot_pr_followup");
    assert.equal(parsed.canonicalStateSummary.loopState, "pr_followup_start");
  }, { prefix: "resolve-dev-loop-ownership-pr-me-" });
});

test("#2456: --pr on an existing draft PR routes into draft_gate instead of the pr_draft stop", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "init"], { cwd: tempDir, stdio: "ignore" });
    const checkout = path.join(tempDir, "tmp", "worktrees", "issue-2456");
    execFileSync("git", ["worktree", "add", "--quiet", "-b", "issue-2456", checkout], { cwd: tempDir, stdio: "ignore" });
    const prData = {
      number: 740, url: "https://github.com/mfittko/dev-loops/pull/740",
      headRefName: "issue-2456", headRefOid: execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim(),
      headRepository: { name: "dev-loops" }, headRepositoryOwner: { login: "mfittko" },
      author: { login: "copilot-swe-agent" }, state: "OPEN", isDraft: true, mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "",
    };
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        assertArgContains: ["isDraft"],
        stdout: JSON.stringify(prData),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify(prData) },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "copilot_pr_followup");
    assert.equal(parsed.draftStart.reviewGate, "draft_gate");
    assert.equal(parsed.draftStart.preflight, "dev-loops loop gate-coordination --repo mfittko/dev-loops --pr 740");
    assert.match(parsed.nextAction, /existing draft: a valid start target/);
    assert.match(parsed.nextAction, /Do not mark ready or request Copilot review until a clean current-head draft_gate verdict exists/);
    // The startup output feeds `loop build-envelope`: the envelope must carry
    // the draft-start nextAction and must not be a stop (reconcile) envelope.
    const startupPath = path.join(tempDir, "startup.json");
    await writeFile(startupPath, result.stdout);
    const envelopeResult = await runNodeHelper(path.resolve("scripts/loop/build-handoff-envelope.mjs"), ["--input", startupPath, "--repo", "mfittko/dev-loops"], {
      cwd: tempDir, env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(envelopeResult.code, 0, envelopeResult.stderr);
    const envelope = JSON.parse(envelopeResult.stdout);
    assert.equal(envelope.cwd, realpathSync(checkout));
    assert.equal(envelope.nextAction, parsed.draftStart.nextAction);
    assert.equal(Object.hasOwn(envelope, "routeKind"), false);
    assert.equal(Object.hasOwn(envelope, "selectedStrategy"), false);
    assert.notEqual(envelope.stopRules[0], "reconcile");
    assert.equal(validateHandoffEnvelope(envelope).ok, true);
  }, { prefix: "resolve-dev-loop-draft-start-" });
});

// A merged or closed draft PR refuses with pr_not_open (see the pr_not_open tests).
test("#2456: --pr on a non-draft or Copilot-assigned draft PR and --review/--ui-review on a draft PR carry no draftStart", async () => {
  const viewer = [{ login: "test-viewer" }];
  const copilot = [{ login: "copilot-swe-agent" }];
  for (const [pr, extra] of [
    [{ state: "OPEN", isDraft: false, mergedAt: null, assignees: viewer }, []],
    [{ state: "OPEN", isDraft: true, mergedAt: null, assignees: viewer }, ["--review"]],
    [{ state: "OPEN", isDraft: true, mergedAt: null, assignees: copilot }, []],
    [{ state: "OPEN", isDraft: true, mergedAt: null, assignees: viewer }, ["--ui-review"]],
  ]) {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const ghStub = await writeGhStubHelper(tempDir, [
        {
          assertArgs: ["pr", "view", "740"],
          stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, ...pr, closingIssuesReferences: [], body: "" }),
        },
        { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      ], { matchMode: "claims" });
      const result = await runNode(["--pr", "740", ...extra], {
        cwd: tempDir,
        env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).draftStart, undefined);
    }, { prefix: "resolve-dev-loop-no-draft-start-" });
  }
});

test("3105 AC49: a ready, viewer-assigned PR carries readyStart whatever its author; Copilot-assigned, --review and bypass carry none", async () => {
  const viewer = [{ login: "test-viewer" }];
  for (const [assignees, extra, bypass, expected] of [
    [viewer, [], false, true],
    [[{ login: "copilot-swe-agent" }], [], false, false],
    [viewer, ["--review"], false, false],
    [viewer, ["--ui-review"], false, false],
    [viewer, [], true, false],
  ]) {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "init"], { cwd: tempDir, stdio: "ignore" });
      const checkout = path.join(tempDir, "tmp", "worktrees", "issue-3105");
      execFileSync("git", ["worktree", "add", "--quiet", "-b", "issue-3105", checkout], { cwd: tempDir, stdio: "ignore" });
      const prData = {
        number: 3239, url: "https://github.com/mfittko/dev-loops/pull/3239", headRefName: "issue-3105",
        headRefOid: execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim(),
        headRepository: { name: "dev-loops" }, headRepositoryOwner: { login: "mfittko" },
        author: { login: "some-human" }, state: "OPEN", isDraft: false, mergedAt: null, assignees, closingIssuesReferences: [{ number: 3105 }], body: "",
      };
      const ghStub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["pr", "view", "3239"], stdout: JSON.stringify(prData) },
        { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
        { assertArgs: ["issue", "view", "3105"], stdout: JSON.stringify({ assignees: viewer }) },
        { assertArgs: ["pr", "view", "3239"], stdout: JSON.stringify(prData) },
        parentEntry(3105),
      ], { matchMode: "claims" });
      const env = { ...ghStub.env, ...resolverTestEnv(bypass ? {} : { DEVLOOPS_OWNERSHIP_BYPASS: undefined }) };
      const result = await runNode(["--pr", "3239", ...extra], { cwd: tempDir, env });
      assert.equal(result.code, 0, result.stderr);
      const parsed = JSON.parse(result.stdout);
      assert.equal(parsed.draftStart, undefined);
      if (!expected) return assert.equal(parsed.readyStart, undefined, JSON.stringify([assignees, extra, bypass]));
      assert.equal(parsed.readyStart.reviewGate, "pre_approval_gate");
      assert.equal(parsed.readyStart.preflight, "dev-loops loop gate-coordination --repo mfittko/dev-loops --pr 3239");
      assert.equal(parsed.nextAction, parsed.readyStart.nextAction);
      const startupPath = path.join(tempDir, "startup.json");
      await writeFile(startupPath, result.stdout);
      const order = await runNodeHelper(path.resolve("scripts/loop/emit-coordinator-work-order.mjs"), ["--input", startupPath, "--repo", "mfittko/dev-loops"], { cwd: tempDir, env });
      assert.equal(order.code, 0, order.stderr || order.stdout);
      assert.match(JSON.parse(order.stdout).workOrder.handoff.nextAction, /loop gate-coordination --repo mfittko\/dev-loops --pr 3239/);
    }, { prefix: "resolve-dev-loop-ready-start-" });
  }
});

test("#2456: --input strips an injected draftStart", async () => {
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "pr", issue: null, pr: 740 },
        ownership: "copilot",
        nextActor: "user",
        status: "active",
        authorization: "authorized",
      },
      artifactState: "open",
      issueLinkageResolution: "not_applicable",
      loopState: "pr_followup_start",
      draftStart: { reviewGate: "draft_gate", preflight: "injected", nextAction: "injected" },
      readyStart: { reviewGate: "pre_approval_gate", preflight: "injected", nextAction: "injected" },
    });
    const result = await runNode(["--input", inputPath], {
      cwd: tempDir,
      env: { ...process.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.draftStart, undefined);
    assert.equal(parsed.readyStart, undefined);
    assert.doesNotMatch(parsed.nextAction, /injected/);
  }, { prefix: "resolve-dev-loop-input-draft-start-" });
});

for (const [flag, strategy] of [["--review", "review"], ["--ui-review", "ui_review"]]) {
  test(`--pr ${flag} stays exempt from the author guard when the PR author is missing`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const ghStub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }) },
      ], { matchMode: "claims" });
      const result = await runNode(["--pr", "740", flag], {
        cwd: tempDir,
        env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).selectedStrategy, strategy);
    });
  });
}

test("--pr --ui-review routes to the ui_review strategy end-to-end (issue #1362)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--ui-review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "ui_review");
    assert.equal(parsed.canonicalStateSummary.loopState, "pr_ui_review_start");
    assert.equal(parsed.canonicalStateSummary.requiresAsyncDispatch, false);
    assert.deepEqual(parsed.requiredReads, [
      "skills/docs/public-dev-loop-contract.md",
      "skills/ui-review/SKILL.md",
    ]);
  }, { prefix: "resolve-dev-loop-ui-review-pr-" });
});

test("--pr --review routes to the read-only review strategy without lifecycle evidence or write-capable route packs", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "review");
    assert.equal(parsed.canonicalStateSummary.loopState, "pr_review_start");
    assert.equal(parsed.canonicalStateSummary.requiresAsyncDispatch, false);
    assert.deepEqual(parsed.requiredReads, [
      "skills/docs/public-dev-loop-contract.md",
      "skills/review/SKILL.md",
    ]);
    assert.equal(STRATEGY_OWNERSHIP_GATE.review, false);
    // `gateReviewEvidence` is a routing INPUT (`--input`) that no route ever
    // echoes onto the emitted bundle, so asserting its absence here could
    // never fail. Assert the gate that actually varies instead: the read-only
    // review gate must be selected ahead of the ownership-derived write-capable
    // gates (`external_pr_followup` / `reviewer_fixer`, and the copilot path
    // asserted here), which `public-dev-loop-routing-startup.test.mjs` pins for
    // the foreign- and reviewer-owned shapes this resolver hardcodes to copilot.
    assert.equal(parsed.canonicalStateSummary.selectedGate, "review");
  }, { prefix: "resolve-dev-loop-review-pr-" });
});

test("--pr --review succeeds on foreign PR ownership without resolving the viewer login", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "foreign-dev" }], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).selectedStrategy, "review");
  }, { prefix: "resolve-dev-loop-review-pr-foreign-" });
});

test("--pr --review succeeds on an unassigned PR without resolving the viewer login", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).selectedStrategy, "review");
  }, { prefix: "resolve-dev-loop-review-pr-unassigned-" });
});

test("--pr --ui-review succeeds on foreign PR ownership (ui_review is exempt from the ownership gate, issue #1444)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // No "api user" entry: ui_review is exempt from the ownership gate
    // (STRATEGY_OWNERSHIP_GATE.ui_review === false), so the viewer login is
    // never resolved — a reviewer can run a UI review against a foreign PR.
    // If the exemption regressed, the unstubbed claims-mode call would fail
    // closed and this test would catch it.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "foreign-dev" }], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--ui-review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "ui_review");
  }, { prefix: "resolve-dev-loop-ui-review-pr-foreign-" });
});

test("--pr --ui-review succeeds on an unassigned PR (ui_review is exempt from the ownership gate, issue #1444)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--ui-review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "ui_review");
  }, { prefix: "resolve-dev-loop-ui-review-pr-unassigned-" });
});

test("--pr --ui-review skips the linked-issue foreign-ownership check too (issue #1444)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // Linked issue #511 is foreign-owned, but NO stub entry for its assignee
    // read and NO "api user" entry: a ui_review PR must never reach the
    // linked-issue ownership loop at all.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          assignees: [],
          closingIssuesReferences: [{ number: 511 }],
          body: "",
        }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--ui-review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "ui_review");
  }, { prefix: "resolve-dev-loop-ui-review-pr-linked-issue-foreign-" });
});

test("--pr --review skips the linked-issue foreign-ownership check too (issue #2459)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // Linked issue #511 is foreign-owned, but NO stub entry for its assignee
    // read and NO "api user" entry: a review PR must never reach the
    // linked-issue ownership loop at all. If the exemption regressed, the
    // unstubbed claims-mode call would fail closed and this test would catch it.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          assignees: [],
          closingIssuesReferences: [{ number: 511 }],
          body: "",
        }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--review"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.selectedStrategy, "review");
  }, { prefix: "resolve-dev-loop-review-pr-linked-issue-foreign-" });
});

test("--pr assigned to copilot-swe-agent takes the unchanged copilot path, not the ownership error", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // No "api user" entry: a copilot assignee must never need the viewer login.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "copilot-swe-agent" }], closingIssuesReferences: [], body: "" }),
      },
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
    assertOperatorBriefing(parsed);
  }, { prefix: "resolve-dev-loop-ownership-pr-copilot-" });
});

test("PR assigned to copilot skips the linked-issue ownership check entirely", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // Linked issue #511 is foreign-owned, but NO stub entry for its assignee
    // read and NO "api user" entry: a copilot-assigned PR must short-circuit
    // BEFORE the linked-issue loop, so neither gh call is ever made. If that
    // short-circuit regressed, the unstubbed claims-mode call would fail
    // closed and this test would catch it.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          assignees: [{ login: "copilot-swe-agent" }],
          closingIssuesReferences: [{ number: 511 }],
          body: "",
        }),
      },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
  }, { prefix: "resolve-dev-loop-ownership-pr-copilot-linked-issue-" });
});

test("viewer-login memo is reset per buildAutoResolvedInput invocation (no stale-viewer reuse across calls)", async () => {
  // In-process (not runNode/subprocess) on purpose: a subprocess pair resets
  // module state for free and would never exercise the memo bug this pins.
  // ghJson reads the AMBIENT process.env (not a passed env), so the two
  // in-process calls below swap process.env between them and restore it in
  // finally.
  const tempDirAlice = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-viewer-memo-alice-"));
  const tempDirBob = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-viewer-memo-bob-"));
  const savedEnv = { ...process.env };
  try {
    await initRepoWithOrigin(tempDirAlice);
    await initRepoWithOrigin(tempDirBob);
    // Same issue #12, same assignee (alice) in both stubs — only the VIEWER
    // (gh api user) differs between the two calls.
    const ghStubAlice = await writeGhStubHelper(tempDirAlice, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=12", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "12", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "alice" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "alice" }) },
      parentEntry(12),
    ], { matchMode: "claims" });
    const ghStubBob = await writeGhStubHelper(tempDirBob, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=12", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "12", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "alice" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "bob" }) },
      parentEntry(12),
    ], { matchMode: "claims" });

    // Call 1: viewer is alice, issue #12 is assigned to alice -> sole owner,
    // proceeds. This memoizes "alice" as the viewer login (pre-fix behavior).
    Object.assign(process.env, ghStubAlice.env);
    const resultAlice = buildAutoResolvedInput({ issue: 12, cwd: tempDirAlice });
    assert.equal(resultAlice.currentState.target.issue, 12);
    assert.equal(resultAlice.issueAssignmentState, "unassigned"); // assigned_to_me maps to "unassigned" for the pure evaluator

    // Call 2: viewer is now bob, but the SAME issue #12 is still (only)
    // assigned to alice. Without resetting the memo, this call would reuse
    // the cached "alice" login (never calling `gh api user` at all, so
    // ghStubBob's "bob" answer would never even be consulted), classify
    // alice === alice as assigned_to_me, and wrongly proceed. With the reset,
    // it must resolve "bob" fresh and fail closed as foreign.
    Object.assign(process.env, ghStubBob.env);
    assert.throws(
      () => buildAutoResolvedInput({ issue: 12, cwd: tempDirBob }),
      /Issue #12 is assigned to alice, not the current viewer/,
    );
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    await rm(tempDirAlice, { recursive: true, force: true });
    await rm(tempDirBob, { recursive: true, force: true });
  }
});

test("--issue co-assigned to the viewer AND another human is contested (assigned_to_other), not assigned_to_me", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }, { login: "someone-else" }] }) },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    // foreignLogins excludes the viewer: only the other human is named.
    assert.match(result.stderr, /Issue #511 is assigned to someone-else, not the current viewer/);
    assert.doesNotMatch(result.stderr, /test-viewer/);
  }, { prefix: "resolve-dev-loop-ownership-issue-contested-" });
});

test("--pr continuation fails closed when the PR's linked issue is assigned to another human", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          assignees: [{ login: "test-viewer" }],
          closingIssuesReferences: [{ number: 511 }],
          body: "",
        }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "foreign-dev" }] }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /PR #740's linked issue #511 is assigned to foreign-dev, not the current viewer/);
    assert.match(result.stderr, /the issue owner owns the whole loop/);
    assert.match(
      result.stderr,
      /read-only review that needs no ownership.*dev-loops loop startup --pr 740 --review/s,
    );
  }, { prefix: "resolve-dev-loop-ownership-pr-linked-issue-other-" });
});

test("--pr continuation proceeds when the linked issue is merely unassigned (only foreign ownership blocks)", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          assignees: [{ login: "test-viewer" }],
          closingIssuesReferences: [{ number: 511 }],
          body: "",
        }),
      },
      { assertArgs: ["api", "user"], stdout: JSON.stringify({ login: "test-viewer" }) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [] }) },
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined }) },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.ok, true);
  }, { prefix: "resolve-dev-loop-ownership-pr-linked-issue-unassigned-" });
});

// ---------------------------------------------------------------------------
// Ownership gate SCOPING to code-changing sub-loops only (issue #1444, ADR
// 0042, refining ADR 0033's universal gate): ui_review and wait_watch are
// pure read/observe strategies and must never be blocked by the
// single-contributor ownership gate; every code-changing or merge-authority
// strategy stays gated, and an unknown/unlisted strategy fails closed.
// ---------------------------------------------------------------------------

test("STRATEGY_OWNERSHIP_GATE exempts review, ui_review, and wait_watch; every write-capable listed strategy is gated", () => {
  assert.equal(STRATEGY_OWNERSHIP_GATE.review, false);
  assert.equal(STRATEGY_OWNERSHIP_GATE.ui_review, false);
  assert.equal(STRATEGY_OWNERSHIP_GATE.wait_watch, false);
  for (const gatedStrategy of [
    "local_implementation",
    "issue_intake",
    "copilot_pr_followup",
    "external_pr_followup",
    "reviewer_fixer",
    "final_approval",
  ]) {
    assert.equal(STRATEGY_OWNERSHIP_GATE[gatedStrategy], true, `expected ${gatedStrategy} to be gated`);
  }
});

test("ownershipGateAppliesToStrategy fails closed (gated) for an unknown/unlisted strategy", () => {
  assert.equal(ownershipGateAppliesToStrategy("some_future_strategy_not_in_the_map"), true);
  assert.equal(ownershipGateAppliesToStrategy(undefined), true);
});

test("ownershipGateAppliesToStrategy is exempt for review, ui_review, and wait_watch, gated for the rest", () => {
  assert.equal(ownershipGateAppliesToStrategy("review"), false);
  assert.equal(ownershipGateAppliesToStrategy("ui_review"), false);
  assert.equal(ownershipGateAppliesToStrategy("wait_watch"), false);
  assert.equal(ownershipGateAppliesToStrategy("local_implementation"), true);
  assert.equal(ownershipGateAppliesToStrategy("final_approval"), true);
});

test("wait_watch (state-derived, e.g. via --input) is exempt: a waiting canonical state with a foreign-assigned PR succeeds", () => {
  const result = buildResolveDevLoopStartupResult({
    artifactState: "open",
    loopState: "waiting",
    currentState: {
      target: { kind: "pr", issue: null, pr: 740, linkedPr: null, branch: null, phase: null },
      ownership: "external_human",
      nextActor: "external_human",
      status: "waiting",
      authorization: "authorized",
    },
  }, { env: resolverTestEnv() });
  assert.equal(result.ok, true);
  assert.equal(result.selectedStrategy, "wait_watch");
});

test("wait_watch (state-derived) is exempt: a waiting canonical state with an unassigned PR succeeds", () => {
  const result = buildResolveDevLoopStartupResult({
    artifactState: "open",
    loopState: "waiting",
    currentState: {
      target: { kind: "pr", issue: null, pr: 740, linkedPr: null, branch: null, phase: null },
      ownership: "local",
      nextActor: "local",
      status: "waiting",
      authorization: "authorized",
    },
  }, { env: resolverTestEnv() });
  assert.equal(result.ok, true);
  assert.equal(result.selectedStrategy, "wait_watch");
});

test("wait_watch narrows initial reading and fresh re-entry restores destination contracts", async () => {
  const input = {
    artifactState: "open",
    loopState: "waiting_for_copilot_review",
    currentState: {
      target: { kind: "pr", pr: 740 },
      ownership: "copilot", nextActor: "copilot",
      status: "waiting", authorization: "authorized",
    },
  };
  const options = { env: resolverTestEnv(), cwd: os.tmpdir() };
  const waiting = buildResolveDevLoopStartupResult(input, options);
  const watchReads = ["skills/docs/public-dev-loop-contract.md", "skills/docs/wait-watch-procedure.md"];
  assert.deepEqual(waiting.requiredReads, watchReads);
  const envelope = buildDevLoopHandoffEnvelope(waiting, {}, {}, { repoSlug: "owner/repo", repoRoot: os.tmpdir() });
  assert.equal(validateHandoffEnvelope(envelope).ok, true);
  assert.deepEqual(envelope.requiredReads, watchReads);
  const words = (await Promise.all(watchReads.map(file => readFile(new URL(`../../${file}`, import.meta.url), "utf8"))))
    .reduce((total, content) => total + content.trim().split(/\s+/u).length, 0);
  assert.ok(words <= 23_531 / 2, `wait route loads ${words} words against the 23,531-word baseline`);

  for (const [status, nextActor, strategy] of [
    ["active", "copilot", "copilot_pr_followup"],
    ["active", "reviewer", "reviewer_fixer"],
    ["blocked", "user", "none"],
  ]) {
    const refreshed = buildResolveDevLoopStartupResult({
      ...input, loopState: status === "blocked" ? "blocked_needs_user_decision" : "unresolved_feedback_present",
      currentState: { ...input.currentState, status, nextActor },
    }, options);
    assert.equal(refreshed.selectedStrategy, strategy);
    if (strategy === "none") {
      assert.equal(refreshed.canonicalStateSummary.routeKind, "stop");
      assert.throws(() => buildDevLoopHandoffEnvelope(refreshed, {}, {}, {
        repoSlug: "owner/repo", repoRoot: os.tmpdir(),
      }), /null resolverOutput.selectedStrategy/);
      continue;
    }
    const next = buildDevLoopHandoffEnvelope(refreshed, {}, {}, { repoSlug: "owner/repo", repoRoot: os.tmpdir() });
    assert.equal(validateHandoffEnvelope(next).ok, true);
    assert.deepEqual(next.requiredReads, refreshed.requiredReads);
    assert.equal(next.requiredReads.includes("skills/docs/wait-watch-procedure.md"), false);
    assert.ok(next.requiredReads.includes("skills/copilot-pr-followup/SKILL.md"));
    assert.equal(next.requiredReads.includes("skills/docs/retrospective-checkpoint-contract.md"), false);
  }
});

// ---------------------------------------------------------------------------
// Lightweight PR-body-as-spec modifier (issue #1025)
// ---------------------------------------------------------------------------

test("parseResolveDevLoopStartupCliArgs parses --lightweight as a modifier on --issue", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--issue", "1025", "--lightweight"]);
  assert.equal(opts.lightweight, true);
  assert.equal(opts.issue, 1025);
});

test("parseResolveDevLoopStartupCliArgs defaults lightweight to false", () => {
  assert.equal(parseResolveDevLoopStartupCliArgs(["--issue", "1025"]).lightweight, false);
});

test("parseResolveDevLoopStartupCliArgs rejects --lightweight combined with --plan-file (opposites)", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--plan-file", "p.md", "--lightweight"]),
    /opposites/i,
  );
});

test("parseResolveDevLoopStartupCliArgs rejects --lightweight without --issue", () => {
  assert.throws(
    () => parseResolveDevLoopStartupCliArgs(["--pr", "7", "--lightweight"]),
    /modifier for the --issue/i,
  );
});

test("parseResolveDevLoopStartupCliArgs accepts --lightweight ALONE (issue-less PR-first, #1210)", () => {
  const opts = parseResolveDevLoopStartupCliArgs(["--lightweight"]);
  assert.equal(opts.lightweight, true);
  assert.equal(opts.issue, undefined);
  assert.equal(opts.pr, undefined);
  assert.equal(opts.inputPath, undefined);
  assert.equal(opts.planFile, undefined);
  assert.equal(opts.spike, undefined);
});

test("buildResolveDevLoopStartupResult threads canonicalSpecSource:pr_body onto the result", () => {
  const input = {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    canonicalSpecSource: "pr_body",
    currentState: {
      target: { kind: "local_phase", issue: 1025, pr: null, linkedPr: null, branch: null, phase: "issue-1025" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
  const result = buildResolveDevLoopStartupResult(input, { env: resolverTestEnv() });
  assert.equal(result.selectedStrategy, "local_implementation");
  assert.equal(result.canonicalSpecSource, "pr_body");
});

test("buildResolveDevLoopStartupResult omits canonicalSpecSource on the default (non-lightweight) path", () => {
  const input = {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    currentState: {
      target: { kind: "local_phase", issue: 1025, pr: null, linkedPr: null, branch: null, phase: "issue-1025" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
  const result = buildResolveDevLoopStartupResult(input, { env: resolverTestEnv() });
  assert.equal("canonicalSpecSource" in result, false);
});

test("ADDITIVE: --lightweight only adds canonicalSpecSource; the rest of the resolver output is unchanged", () => {
  const baseInput = {
    intent: "start_issue_locally",
    mode: "bounded_handoff",
    targetPreference: "prefer_local",
    artifactState: "not_applicable",
    issueLinkageResolution: "not_applicable",
    issueReadiness: "not_applicable",
    issueAssignmentState: "not_applicable",
    loopState: "implementation_pending",
    currentState: {
      target: { kind: "local_phase", issue: 1025, pr: null, linkedPr: null, branch: null, phase: "issue-1025" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "authorized",
    },
  };
  const opts = { env: resolverTestEnv() };
  const def = buildResolveDevLoopStartupResult(structuredClone(baseInput), opts);
  const lite = buildResolveDevLoopStartupResult({ ...structuredClone(baseInput), canonicalSpecSource: "pr_body" }, opts);
  assert.equal(lite.canonicalSpecSource, "pr_body");
  const liteNormalized = { ...lite };
  delete liteNormalized.canonicalSpecSource;
  assert.deepEqual(liteNormalized, def);
});

test("runCli --issue --lightweight threads canonicalSpecSource:pr_body onto the emitted result (end-to-end)", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
    await mkdir(path.join(tempDir, ".pi", "dev-loop"), { recursive: true });
    // phase-docs inputSource short-circuits buildAutoResolvedInput before any gh
    // call, so the empty gh stub (exits non-zero on any call) proves zero side effects.
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nstrategy: local-first\ninputSource: phase-docs\n",
      "utf8",
    );
    const ghStub = await writeGhStubHelper(tempDir, []);
    const result = await runNode(["--issue", "1025", "--lightweight"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.canonicalSpecSource, "pr_body");
  }, { prefix: "resolve-dev-loop-lightweight-e2e-" });
});

function initTempGitRepo(tempDir) {
  execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir, stdio: "ignore" });
}

// Issue-less scope is measured merge-base(default branch)...working tree, so
// these fixtures put the change on a feature branch off main (matching the
// real PR-first shape): initial commit on main, then a feature branch.
async function initFeatureBranchRepo(tempDir) {
  initTempGitRepo(tempDir);
  await writeFile(path.join(tempDir, "a.mjs"), "line1\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["branch", "-M", "main"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", "feature"], { cwd: tempDir, stdio: "ignore" });
}

test("runCli --lightweight ALONE (no --issue): light mode disabled fails closed with a distinct reason (AC2)", async () => {
  await withTempDir(async (tempDir) => {
    initTempGitRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: false\n    maxFiles: 3\n    maxLines: 200\n",
      "utf8",
    );
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /lightMode\.enabled/);
    assert.match(result.stderr, /localImplementation\.issueless/);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

test("runCli --lightweight ALONE (no --issue): undetectable scope (no commits) fails closed with a distinct reason (AC2)", async () => {
  await withTempDir(async (tempDir) => {
    initTempGitRepo(tempDir);
    // No commits at all: no default-branch merge-base is resolvable — undetectable scope.
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /measurable change scope/);
    assert.match(result.stderr, /localImplementation\.issueless/);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

test("runCli --lightweight ALONE (no --issue): MULTI-COMMIT above-threshold branch fails closed even though the LAST commit is tiny (AC2, merge-base scoping)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 3\n",
      "utf8",
    );
    // Commit 1 on the branch is already over the 3-line threshold.
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\nline3\nline4\nline5\n", "utf8");
    execFileSync("git", ["commit", "-am", "big change"], { cwd: tempDir, stdio: "ignore" });
    // Commit 2 (the HEAD~1..HEAD diff) is a single line — a HEAD~1-only scope
    // measure would fail OPEN here; the merge-base measure must not.
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\nline3\nline4\nline5\nline6\n", "utf8");
    execFileSync("git", ["commit", "-am", "tiny follow-up"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /stay within the light-mode threshold/);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

test("runCli --lightweight ALONE (no --issue): DIRTY-TREE above-threshold changes fail closed even with clean under-threshold commits (AC2, merge-base scoping)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 3\n",
      "utf8",
    );
    // One tiny committed change (under threshold on its own)...
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\n", "utf8");
    execFileSync("git", ["commit", "-am", "small committed change"], { cwd: tempDir, stdio: "ignore" });
    // ...plus a large UNCOMMITTED change: the working tree is part of the scope.
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\n", "utf8");
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /stay within the light-mode threshold/);
    assert.match(result.stderr, /localImplementation\.issueless/);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

test("runCli --lightweight ALONE (no --issue): invalid config returns needs_reconcile naming the config failure", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nnot_a_real_key: true\n", "utf8");
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.equal(parsed.bundle.configError.reason, "config_load_failed");
    assert.doesNotMatch(result.stdout, /lightMode\.enabled/);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

for (const claudeCode of [undefined, "1"]) test(`runCli with an unknown .devloops key (CLAUDECODE=${claudeCode ?? "unset"}) returns needs_reconcile with configError and never resolves requireRetrospective from defaults`, async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nworkflow:\n  requireRetrospective: true\nfutureKnob: true\n",
      "utf8",
    );
    const ghStub = await writeGhStubHelper(tempDir, []);
    const env = { ...ghStub.env, ...resolverTestEnv(), CLAUDECODE: claudeCode };
    if (claudeCode === undefined) delete env.CLAUDECODE;
    const result = await runNode(["--issue", "511"], { cwd: tempDir, env });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.equal(parsed.selectedStrategy, "none");
    assert.equal(parsed.bundle.selectedStrategy, null);
    assert.equal(parsed.bundle.loopState, "unknown");
    assert.equal(parsed.bundle.executionMode, "bounded_handoff");
    assert.equal(parsed.bundle.configError.reason, "config_load_failed");
    assert.deepEqual(parsed.bundle.configError.unknownKeys, ["futureKnob"]);
    assert.equal(typeof parsed.bundle.configError.runningVersion, "string");
    assert.match(parsed.nextAction, /futureKnob/);
    assert.match(parsed.nextAction, /config_load_failed/);
    // Resolving requireRetrospective from defaults would route through the retrospective checkpoint gate.
    assert.doesNotMatch(JSON.stringify(parsed), /retrospective/i);
    assertOperatorBriefing(parsed);
  }, { prefix: "resolve-dev-loop-config-fail-closed-" });
});

test("runCli --lightweight ALONE (no --issue): under-threshold change resolves issue-less PR-first (AC-adjacent success path)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 200\n",
      "utf8",
    );
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\n", "utf8");
    execFileSync("git", ["commit", "-am", "small change"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.canonicalSpecSource, "pr_body");
    assert.equal(parsed.canonicalStateSummary.target.issue, null);
    assertOperatorBriefing(parsed);
  }, { prefix: "resolve-dev-loop-issueless-" });
});

test("runCli --lightweight ALONE: issueless.enabled allows an OVER-threshold change (#1349 AC)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 3\n  issueless: true\n",
      "utf8",
    );
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\nline3\nline4\nline5\nline6\n", "utf8");
    execFileSync("git", ["commit", "-am", "big change"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.selectedStrategy, "local_implementation");
    assert.equal(parsed.canonicalSpecSource, "pr_body");
    assert.equal(parsed.canonicalStateSummary.target.issue, null);
  }, { prefix: "resolve-dev-loop-issueless-optin-" });
});

test("runCli --lightweight ALONE: issueless.enabled allows startup even with lightMode disabled (#1349 full decoupling)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: false\n    maxFiles: 3\n    maxLines: 200\n  issueless: true\n",
      "utf8",
    );
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\n", "utf8");
    execFileSync("git", ["commit", "-am", "small change"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.canonicalSpecSource, "pr_body");
  }, { prefix: "resolve-dev-loop-issueless-optin-" });
});

test("runCli --lightweight ALONE: issueless.enabled=false keeps the over-threshold fail-closed behavior (#1349 default unchanged)", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(
      path.join(tempDir, ".devloops"),
      "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 3\n  issueless: false\n",
      "utf8",
    );
    await writeFile(path.join(tempDir, "a.mjs"), "line1\nline2\nline3\nline4\nline5\nline6\n", "utf8");
    execFileSync("git", ["commit", "-am", "big change"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNode(["--lightweight"], { cwd: tempDir });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /stay within the light-mode threshold/);
  }, { prefix: "resolve-dev-loop-issueless-optin-" });
});

test("resolveIssuelessLightweightEligibility scopes git merge-base/diff to the given cwd, not process.cwd() (review: bind cwd like other git calls in this file)", async () => {
  // Outer dir: a plain non-repo directory. If the merge-base/detectScope git
  // calls fell back to inheriting process.cwd() instead of the explicit cwd
  // param, running them from here would fail to find any default-branch ref.
  const outerDir = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-cwd-outer-"));
  // Inner dir: the actual small under-threshold repo the caller intends to target.
  const innerRepoDir = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-cwd-inner-"));
  const originalCwd = process.cwd();
  try {
    await initFeatureBranchRepo(innerRepoDir);
    await writeFile(path.join(innerRepoDir, "a.mjs"), "line1\nline2\n", "utf8");
    execFileSync("git", ["commit", "-am", "small change"], { cwd: innerRepoDir, stdio: "ignore" });
    const config = {
      version: 1,
      localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 200 } },
    };
    process.chdir(outerDir);
    const result = resolveIssuelessLightweightEligibility(config, innerRepoDir);
    assert.equal(result.eligible, true, JSON.stringify(result));
    assert.equal(result.scope.filesChanged, 1);
  } finally {
    process.chdir(originalCwd);
    await rm(outerDir, { recursive: true, force: true });
    await rm(innerRepoDir, { recursive: true, force: true });
  }
});

// ── resolveIssuelessLightweightEligibility: workflow.baseBranch (#1368) ───

/**
 * A repo where "main" and a configured integration branch diverge enough that
 * measuring scope against one vs. the other flips eligibility:
 *   initial -> integration (BIG change, many lines) -> feature (small change)
 * "main" never advances past initial, so merge-base(main, feature) = initial
 * (diff includes the big integration change + the small one = over threshold).
 * merge-base(integration, feature) = the integration commit itself (diff is
 * only the small change = under threshold).
 */
async function initDivergedBaseBranchRepo(tempDir) {
  initTempGitRepo(tempDir);
  await writeFile(path.join(tempDir, "base.txt"), "line1\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["branch", "-M", "main"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", "integration"], { cwd: tempDir, stdio: "ignore" });
  const bigLines = Array.from({ length: 10 }, (_, i) => `big-line-${i}\n`).join("");
  await writeFile(path.join(tempDir, "big.mjs"), bigLines, "utf8");
  execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "big integration change"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", "feature"], { cwd: tempDir, stdio: "ignore" });
}

test("resolveIssuelessLightweightEligibility: unset workflow.baseBranch measures scope against the default-branch candidates (main) — over threshold", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    await writeFile(path.join(tempDir, "small.mjs"), "line1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "small feature change"], { cwd: tempDir, stdio: "ignore" });
    const config = {
      version: 1,
      localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 5 } },
    };
    const result = resolveIssuelessLightweightEligibility(config, tempDir);
    // main never advanced past "initial": diff includes the big integration
    // change too, well over the 5-line threshold.
    assert.equal(result.eligible, false, JSON.stringify(result));
    assert.equal(result.reason, "over_threshold");
  }, { prefix: "resolve-dev-loop-basebranch-unset-" });
});

test("resolveIssuelessLightweightEligibility: configured workflow.baseBranch overrides the candidate list, flipping eligibility", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    await writeFile(path.join(tempDir, "small.mjs"), "line1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "small feature change"], { cwd: tempDir, stdio: "ignore" });
    const config = {
      version: 1,
      workflow: { baseBranch: "integration" },
      localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 5 } },
    };
    const result = resolveIssuelessLightweightEligibility(config, tempDir);
    // Measured against "integration" (the configured base), the diff is only
    // the small feature change — under the 5-line threshold.
    assert.equal(result.eligible, true, JSON.stringify(result));
    assert.equal(result.scope.linesChanged, 1);
  }, { prefix: "resolve-dev-loop-basebranch-set-" });
});

// ── stacked branch: parent base (#4184) ───
const STACKED_CONFIG = { version: 1, localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 5 } } };

test("resolveIssuelessLightweightEligibility: an unchanged stacked branch passes against its explicit --base parent", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir); // feature has no commits of its own
    const result = resolveIssuelessLightweightEligibility(STACKED_CONFIG, tempDir, { base: "integration" });
    assert.equal(result.eligible, true, JSON.stringify(result));
    assert.equal(result.scope.linesChanged, 0);
  }, { prefix: "resolve-dev-loop-stacked-base-" });
});

test("resolveIssuelessLightweightEligibility: a stacked branch whose own change exceeds the threshold is refused with a recovery", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    await writeFile(path.join(tempDir, "own.mjs"), Array.from({ length: 10 }, (_, i) => `own-${i}\n`).join(""), "utf8");
    execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "own big change"], { cwd: tempDir, stdio: "ignore" });
    const result = resolveIssuelessLightweightEligibility(STACKED_CONFIG, tempDir, { base: "integration" });
    assert.equal(result.eligible, false, JSON.stringify(result));
    assert.equal(result.reason, "over_threshold");
    assert.equal(result.scope.linesChanged, 10, "measured against the parent, not main");
    let refusal;
    try { buildLightweightIssuelessInput({ config: STACKED_CONFIG, cwd: tempDir, base: "integration" }); } catch (error) { refusal = error; }
    assert.equal(refusal?.reason, "over_threshold");
    assert.match(refusal.recovery, /--base <parent-branch>/);
    assert.match(refusal.recovery, /--issue <n>/);
    assert.match(refusal.recovery, /localImplementation\.issueless/);
  }, { prefix: "resolve-dev-loop-stacked-over-" });
});

test("resolveIssuelessLightweightEligibility: --base values that are not another existing branch fail closed naming --base", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tempDir, encoding: "utf8" }).trim();
    execFileSync("git", ["update-ref", "refs/tags/v-tag", "HEAD"], { cwd: tempDir, stdio: "ignore" });
    for (const base of ["HEAD", "@", "HEAD~1", sha, "v-tag", "feature", "no-such-branch", "-x", "feature~1", "integration~1", "integration^", "main^{tree}"]) {
      const result = resolveIssuelessLightweightEligibility(STACKED_CONFIG, tempDir, { base });
      assert.equal(result.reason, "invalid_base", base);
      assert.throws(() => buildLightweightIssuelessInput({ config: STACKED_CONFIG, cwd: tempDir, base }), /--base/, base);
    }
  }, { prefix: "resolve-dev-loop-stacked-bad-base-" });
});

test("resolveIssuelessLightweightEligibility: a remote parent whose last segment equals the current branch, and a tracked parent, are accepted", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    execFileSync("git", ["update-ref", "refs/remotes/origin/team/feature", "HEAD"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["branch", "--set-upstream-to=integration"], { cwd: tempDir, stdio: "ignore" });
    for (const base of ["origin/team/feature", "integration"]) {
      const result = resolveIssuelessLightweightEligibility(STACKED_CONFIG, tempDir, { base });
      assert.equal(result.eligible, true, `${base}: ${JSON.stringify(result)}`);
    }
  }, { prefix: "resolve-dev-loop-stacked-remote-parent-" });
});

test("buildLightweightIssuelessInput: a git failure while checking --base names --base, not git diff", async () => {
  await withTempDir(async (tempDir) => {
    assert.throws(() => buildLightweightIssuelessInput({ config: STACKED_CONFIG, cwd: tempDir, base: "x" }), (error) => /--base/.test(error.message) && !/git diff failed/.test(error.message));
  }, { prefix: "resolve-dev-loop-stacked-nogit-" });
});

test("buildLightweightIssuelessInput: an invalid --base is refused even when issueless sanctions any scope", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    const config = { ...STACKED_CONFIG, localImplementation: { ...STACKED_CONFIG.localImplementation, issueless: true } };
    assert.throws(() => buildLightweightIssuelessInput({ config, cwd: tempDir, base: "integration^" }), /--base/);
    assert.ok(buildLightweightIssuelessInput({ config, cwd: tempDir, base: "integration" }));
  }, { prefix: "resolve-dev-loop-stacked-issueless-" });
});

test("parseResolveDevLoopStartupCliArgs: --base needs --lightweight alone and a non-dash value", () => {
  assert.equal(parseResolveDevLoopStartupCliArgs(["--lightweight", "--base", "feature-a"]).base, "feature-a");
  assert.throws(() => parseResolveDevLoopStartupCliArgs(["--lightweight", "--base", "--x"]), /--base/);
  assert.throws(() => parseResolveDevLoopStartupCliArgs(["--lightweight", "--base", "-x"]), /--base <branch> must not start with '-'/);
  assert.throws(() => parseResolveDevLoopStartupCliArgs(["--lightweight", "--base=-x"]), /--base <branch> must not start with '-'/);
  assert.throws(() => parseResolveDevLoopStartupCliArgs(["--base", "x"]), /--base/);
  for (const mode of [["--issue", "1"], ["--pr", "1"], ["--input", "f.json"], ["--plan-file", "p.md"], ["--spike", "s.md"]]) {
    assert.throws(() => parseResolveDevLoopStartupCliArgs([...mode, "--lightweight", "--base", "x"]), /--base/, mode[0]);
  }
});

test("runCli --lightweight --base: reaches the eligibility check, and an oversized stacked change is refused with a recovery field", async () => {
  await withTempDir(async (tempDir) => {
    await initDivergedBaseBranchRepo(tempDir);
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nlocalImplementation:\n  lightMode:\n    enabled: true\n    maxFiles: 3\n    maxLines: 5\n", "utf8");
    const ok = await runNode(["--lightweight", "--base", "integration", "--no-reconcile"], { cwd: tempDir });
    assert.equal(ok.code, 0, ok.stderr);
    const own = Array.from({ length: 10 }, (_, i) => `own-${i}\n`).join("");
    await writeFile(path.join(tempDir, "own.mjs"), own, "utf8");
    execFileSync("git", ["add", "own.mjs"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "own big change"], { cwd: tempDir, stdio: "ignore" });
    // A real process: the in-process runNode drops the typed refusal's recovery field.
    const refused = await runNodeHelper(scriptPath, ["--lightweight", "--base", "integration", "--no-reconcile"], { cwd: tempDir });
    assert.notEqual(refused.code, 0);
    const payload = JSON.parse(refused.stderr.trim().split("\n").pop());
    assert.equal(payload.reason, "over_threshold");
    assert.match(payload.recovery, /--base <parent-branch>.*--issue <n>.*localImplementation\.issueless/);
  }, { prefix: "resolve-dev-loop-stacked-cli-" });
});

test("runCli --input STRIPS an injected canonicalSpecSource (injection guard, end-to-end)", async () => {
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: {
        target: { kind: "local_branch", branch: "feature/local-route" },
        ownership: "local",
        nextActor: "local",
        status: "active",
        authorization: "authorized",
      },
      artifactState: "not_applicable",
      loopState: "active",
      // Malicious untrusted field: must be stripped, never re-attached to output.
      canonicalSpecSource: "pr_body",
    });
    const result = await runNode(["--input", inputPath], {
      cwd: tempDir,
      env: { ...process.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal("canonicalSpecSource" in parsed, false);
  }, { prefix: "resolve-dev-loop-injection-e2e-" });
});

// ---------------------------------------------------------------------------
// Retrospective checkpoint gate — derived at READ time, on every evaluation
// (cycle-scoped requireRetrospective). There is no write-time "arming" step
// and no write-time state: local ancestry bounds the newer commits and
// authoritative GitHub commit-to-PR associations classify them (injected
// here via `resolveHasNewerMerge`) — nothing is ever written back to the
// checkpoint file.
// ---------------------------------------------------------------------------

const RETROSPECTIVE_CONFIG = { workflow: { requireRetrospective: true } };

// Valid fresh-context provenance (issue #1870): a `complete` checkpoint MUST
// pin that the retro was a fresh-context pass seeded with the full tool-call
// record. Fixtures below that expect pass-through carry this; its absence
// fails closed like an inline self-authored retro.
const VALID_PROVENANCE = { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/retro/record.jsonl" };

function writeCheckpoint(tempDir, checkpoint) {
  const checkpointPath = path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json");
  mkdirSync(path.dirname(checkpointPath), { recursive: true });
  writeFileSync(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
}

function readCheckpointIfPresent(tempDir) {
  try {
    return JSON.parse(readFileSync(path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json"), "utf8"));
  } catch {
    return null;
  }
}

// A self-consistent local_implementation input — the "next start" the
// retrospective gate does or doesn't block.
function unrelatedLocalInput() {
  return {
    currentState: {
      target: { kind: "local_branch", branch: "feature/unrelated" },
      ownership: "local",
      nextActor: "local",
      status: "active",
      authorization: "needs_confirmation",
    },
    artifactState: "not_applicable",
    loopState: "active",
  };
}

// Stub standing in for the real git-ancestry-backed resolveHasNewerMergeSinceCheckpoint.
function fixedHasNewerMerge(value) {
  return () => value;
}

// Stub that fails the test if the git-ancestry check is ever invoked — used
// to pin that an unverifiable checkpoint (no recorded identity at all) fails
// closed WITHOUT even attempting the ancestry check (there is nothing to
// check ancestry against).
function unreachableHasNewerMerge() {
  return () => { throw new Error("resolveHasNewerMerge must not be called for this checkpoint"); };
}

test("buildResolveDevLoopStartupResult: THE ORIGINAL BUG, fixed — a complete checkpoint produces needs_reconcile once something has merged since its recorded discharge point, with no arming step ever run", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    // A `complete` checkpoint discharging an OLD cycle (#1577). Nothing in
    // this test ever writes `state: "required"` anywhere — there is no
    // arming mechanism left to have run.
    const staleCheckpoint = {
      state: "complete",
      completedAt: "2026-08-06T01:00:38.000Z",
      notes: "old cycle",
      identity: { repo: "mfittko/dev-loops", prNumber: 1577, mergeCommit: "oldsha1" },
    };
    writeCheckpoint(tempDir, staleCheckpoint);

    // The stub stands in for a real `git log oldsha1..origin/main` that found
    // a newer merge (#1610) the stale complete never discharged.
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(),
      cwd: tempDir,
      config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(true),
    });

    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "newer_merge_unidentified" }]);
    // The checkpoint on disk is byte-identical to what was seeded — a
    // read-time derivation never writes anything back.
    assert.deepEqual(readCheckpointIfPresent(tempDir), staleCheckpoint);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: a complete checkpoint with nothing merged since its discharge point passes through", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "complete",
      completedAt: "2026-08-08T01:00:00.000Z",
      notes: "followed the working agreement",
      identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
      provenance: VALID_PROVENANCE,
    });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(),
      cwd: tempDir,
      config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(false),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: a skipped checkpoint remains satisfied across direct-only history", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "skipped",
      completedAt: "2026-08-08T01:00:00.000Z",
      notes: "operator skip",
      identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
    });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(),
      cwd: tempDir,
      config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(false),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: complete WITHOUT fresh-context provenance (legacy inline self-authored retro) fails closed to MISSING under requireRetrospective", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "complete",
      completedAt: "2026-08-08T01:00:00.000Z",
      notes: "self-authored inline retro",
      identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
    });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(),
      cwd: tempDir,
      config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(false),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: 9002, mergeCommit: "cafef00d" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: skipped is cycle-scoped exactly like complete — a newer merge is not covered by an old skip", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "skipped",
      skippedAt: "2026-08-06T01:00:38.000Z",
      reason: "trivial docs change",
      identity: { repo: "mfittko/dev-loops", prNumber: 1577, mergeCommit: "oldsha1" },
    });

    // Nothing has merged since — the explicit skip holds.
    const noNewerMerge = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(false),
    });
    assert.notEqual(noNewerMerge.bundleKind, "needs_reconcile");
    assert.deepEqual(noNewerMerge.bundle.pendingRetrospectives, []);

    // Something merged since — not covered by the old skip.
    const newerMerge = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: fixedHasNewerMerge(true),
    });
    assert.notEqual(newerMerge.bundleKind, "needs_reconcile");
    assert.deepEqual(newerMerge.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "newer_merge_unidentified" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: no checkpoint file passes through (NONE) — the ancestry check never runs when there is no complete/skipped state to verify", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: a present-but-non-object checkpoint file fails closed (not NONE), without attempting the ancestry check", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, "not an object");
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_malformed" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: an unparseable checkpoint file fails closed", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    const checkpointPath = path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json");
    mkdirSync(path.dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "not valid json{{{", "utf8");
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_unreadable" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: a checkpoint file containing the JSON literal null fails closed to MISSING, not NONE", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    const checkpointPath = path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json");
    mkdirSync(path.dirname(checkpointPath), { recursive: true });
    writeFileSync(checkpointPath, "null\n", "utf8");
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_malformed" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// An unverifiable discharge claim (no recorded identity to check ancestry
// against at all) must not be trusted — it fails closed exactly like a
// confirmed newer merge, and never even reaches the injected ancestry check.

test("buildResolveDevLoopStartupResult: complete with no recorded identity at all fails closed to MISSING, without attempting the ancestry check", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, { state: "complete", completedAt: "2026-08-08T00:00:00.000Z", notes: "ok" });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: skipped with no recorded identity at all fails closed to MISSING, without attempting the ancestry check", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, { state: "skipped", skippedAt: "2026-08-08T00:00:00.000Z", reason: "trivial" });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: requireRetrospective unset never invokes the ancestry check — completely unaffected", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "complete",
      completedAt: "2026-08-08T01:00:00.000Z",
      notes: "ok",
      identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
    });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: { workflow: {} },
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: requireRetrospective false behaves identically to unset — no ancestry check", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "complete",
      completedAt: "2026-08-08T01:00:00.000Z",
      notes: "ok",
      identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
    });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: { workflow: { requireRetrospective: false } },
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.notEqual(result.bundleKind, "needs_reconcile");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Checkpoint path resolves from the REPO ROOT (the main checkout), not
// cwd-relative — a worktree, a subdirectory, and the main checkout must all
// address the exact same file (fix for a read/write path split: the
// checkpoint is gitignored and lives ONCE per repo, not once per worktree).
// ---------------------------------------------------------------------------

test("buildResolveDevLoopStartupResult: a checkpoint written only at the main checkout is found identically from the main checkout AND from a linked worktree", () => {
  const mainDir = mkdtempSync(path.join(os.tmpdir(), "resolve-dev-loop-root-main-"));
  const worktreeParent = mkdtempSync(path.join(os.tmpdir(), "resolve-dev-loop-root-wt-parent-"));
  const worktreeDir = path.join(worktreeParent, "linked");
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: mainDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainDir, stdio: "ignore" });
    execFileSync("git", ["commit", "--quiet", "--allow-empty", "-m", "init"], { cwd: mainDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "--quiet", worktreeDir, "-b", "linked-branch"], { cwd: mainDir, stdio: "ignore" });

    // "required" needs no identity/ancestry check at all (it maps straight
    // to MISSING) — this isolates the test to path resolution alone, not the
    // ancestry mechanism exercised elsewhere in this file. Seeded ONLY at the
    // main checkout: before the fix, resolving cwd-relative from `worktreeDir`
    // would find nothing there (ENOENT) and silently behave as NONE instead.
    writeCheckpoint(mainDir, { state: "required", triggeredAt: "2026-08-08T00:00:00.000Z" });

    const fromMain = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: mainDir,
      config: { workflow: { requireRetrospective: true } },
    });
    const fromWorktree = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: worktreeDir,
      config: { workflow: { requireRetrospective: true } },
    });

    assert.notEqual(fromMain.bundleKind, "needs_reconcile");
    assert.notEqual(fromWorktree.bundleKind, "needs_reconcile");
    assert.deepEqual(fromMain.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
    assert.deepEqual(fromWorktree.bundle.pendingRetrospectives, fromMain.bundle.pendingRetrospectives);
    assert.deepEqual(fromWorktree.bundleKind, fromMain.bundleKind);
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: mainDir, stdio: "ignore" }); } catch { /* best-effort */ }
    rmSync(mainDir, { recursive: true, force: true });
    rmSync(worktreeParent, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// resolveHasNewerMergeSinceCheckpoint — the real local git ancestry check.
// Fully hermetic: "origin" points at a local bare repo on disk (a filesystem
// path, never a network remote), so `git fetch` is instant and offline.
// ---------------------------------------------------------------------------

async function initLocalOriginRepo(tempDir) {
  const remoteRoot = `${tempDir}-remote`;
  const remoteDir = path.join(remoteRoot, "mfittko", "dev-loops.git");
  mkdirSync(path.dirname(remoteDir), { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet", remoteDir], { stdio: "ignore" });
  execFileSync("git", ["init", "--quiet"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-b", "main", "--quiet"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir, stdio: "ignore" });
  // "origin" is the real git@github.com:mfittko/dev-loops.git slug (so the
  // hardened, github.com-only detectRepoSlug resolves it, matching the repo
  // the fixtures below assert against). `url.*.insteadOf`/`pushInsteadOf`
  // can't redirect the transport without also breaking that: git's URL
  // rewriting is applied uniformly, so any config that redirects fetch also
  // makes `git remote get-url origin` report the rewritten (local) URL
  // instead of the github slug, which is exactly what detectRepoSlug reads.
  // Instead, `core.sshCommand` points at a fake ssh binary that intercepts
  // the `git-upload-pack`/`git-receive-pack` command github's ssh transport
  // would normally run remotely, and runs it against the local bare repo
  // directly — so both fetch and push stay fully hermetic and offline, while
  // `origin`'s configured (and reported) URL never changes.
  const remoteRunnerPath = path.join(remoteRoot, "fake-ssh.sh");
  const remoteRunnerLines = [
    "#!/usr/bin/env sh",
    'eval "last=\\${$#}"',
    "case \"$last\" in",
    `  *git-upload-pack*) exec git-upload-pack "${remoteDir}" ;;`,
    `  *git-receive-pack*) exec git-receive-pack "${remoteDir}" ;;`,
    "  *) exit 0 ;;",
    "esac",
  ];
  writeFileSync(remoteRunnerPath, `${remoteRunnerLines.join("\n")}\n`, { mode: 0o755 });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["config", "core.sshCommand", remoteRunnerPath], { cwd: tempDir, stdio: "ignore" });
  await writeFile(path.join(tempDir, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["commit", "--quiet", "-m", "init"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["push", "--quiet", "-u", "origin", "main"], { cwd: tempDir, stdio: "ignore" });
  const initialSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tempDir, encoding: "utf8" }).trim();
  return { remoteDir, initialSha };
}

function pushAnotherCommit(tempDir, message) {
  writeFileSync(path.join(tempDir, "CHANGES.md"), `${message}\n`, "utf8");
  execFileSync("git", ["add", "-A"], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["commit", "--quiet", "-m", message], { cwd: tempDir, stdio: "ignore" });
  execFileSync("git", ["push", "--quiet", "origin", "main"], { cwd: tempDir, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: tempDir, encoding: "utf8" }).trim();
}

test("resolveHasNewerMergeSinceCheckpoint: false when nothing has merged since the recorded commit", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-ancestry-fresh-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    assert.equal(
      resolveHasNewerMergeSinceCheckpoint({ mergeCommit: initialSha, baseBranch: "main", cwd: tempDir }),
      false,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: a direct commit after a checkpoint stays fresh", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-ancestry-stale-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    pushAnotherCommit(tempDir, "chore(release): direct base commit");
    const resolveCommitPullRequests = () => [];
    assert.equal(
      resolveHasNewerMergeSinceCheckpoint({
        mergeCommit: initialSha, baseBranch: "main", cwd: tempDir, resolveCommitPullRequests,
      }),
      false,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: a squash-merged PR on the configured base makes the checkpoint stale", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-pr-association-stale-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    const mergedSha = pushAnotherCommit(tempDir, "fix: squash merged PR (#42)");
    assert.equal(
      resolveHasNewerMergeSinceCheckpoint({
        mergeCommit: initialSha,
        baseBranch: "main",
        cwd: tempDir,
        resolveCommitPullRequests: ({ commitSha }) => commitSha === mergedSha
          ? [{ number: 42, state: "MERGED", merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" }, merge_commit_sha: mergedSha }]
          : [],
      }),
      true,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: a qualifying merged PR after a direct commit makes the checkpoint stale", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-mixed-history-stale-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    const directSha = pushAnotherCommit(tempDir, "chore(release): direct base commit");
    const mergedSha = pushAnotherCommit(tempDir, "fix: squash merged PR (#43)");
    const lookedUp = [];
    assert.equal(
      resolveHasNewerMergeSinceCheckpoint({
        mergeCommit: initialSha,
        baseBranch: "main",
        cwd: tempDir,
        resolveCommitPullRequests: ({ commitSha }) => {
          lookedUp.push(commitSha);
          return commitSha === mergedSha
            ? [{ number: 43, state: "MERGED", merged_at: "2026-09-07T10:01:00Z", base: { ref: "main" }, merge_commit_sha: mergedSha }]
            : [];
        },
      }),
      true,
    );
    assert.deepEqual(lookedUp, [directSha, mergedSha]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: an unmerged or wrong-base association does not qualify", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-pr-association-nonqualifying-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    pushAnotherCommit(tempDir, "direct commit with non-qualifying association");
    const assertFresh = (resolveCommitPullRequests) => assert.equal(
      resolveHasNewerMergeSinceCheckpoint({
        mergeCommit: initialSha,
        baseBranch: "main",
        cwd: tempDir,
        resolveCommitPullRequests,
      }),
      false,
    );
    assertFresh(() => [
      { number: 44, state: "OPEN", merged_at: null, base: { ref: "main" }, merge_commit_sha: null },
    ]);
    assertFresh(() => [
      { number: 45, state: "CLOSED", merged_at: null, base: { ref: "main" }, merge_commit_sha: null },
    ]);
    assertFresh(() => [
      { number: 46, state: "MERGED", merged_at: "2026-09-07T10:02:00Z", base: { ref: "release" }, merge_commit_sha: "another-valid-merge-sha" },
    ]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: unavailable or malformed association facts fail closed", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-pr-association-failure-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    pushAnotherCommit(tempDir, "newer commit");
    const run = (resolveCommitPullRequests) => resolveHasNewerMergeSinceCheckpoint({
      mergeCommit: initialSha,
      baseBranch: "main",
      cwd: tempDir,
      resolveCommitPullRequests,
    });
    // Unavailable lookup and non-array result.
    assert.equal(run(() => { throw new Error("API unavailable"); }), true);
    assert.equal(run(() => "bogus"), true);
    // Malformed association facts.
    for (const association of [
      { merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" } },
      { state: "WEIRD", merged_at: null, base: { ref: "main" }, merge_commit_sha: null },
      { state: "MERGED", merged_at: 42, base: { ref: "main" }, merge_commit_sha: "abc" },
      { state: "MERGED", merged_at: "not-a-date", base: { ref: "main" }, merge_commit_sha: "abc" },
      { state: "MERGED", merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" }, merge_commit_sha: "" },
      { state: "OPEN", merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" }, merge_commit_sha: null },
      { state: "OPEN", merged_at: null, base: { ref: "   " }, merge_commit_sha: null },
    ]) {
      assert.equal(run(() => [association]), true);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: a resolvable non-ancestor checkpoint fails closed", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-pr-association-harness-"));
  try {
    await initLocalOriginRepo(tempDir);
    execFileSync("git", ["checkout", "--orphan", "disconnected", "--quiet"], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "--allow-empty", "--quiet", "-m", "disconnected checkpoint"], { cwd: tempDir, stdio: "ignore" });
    const disconnectedSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tempDir, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "main", "--quiet"], { cwd: tempDir, stdio: "ignore" });
    let associationLookups = 0;
    assert.equal(resolveHasNewerMergeSinceCheckpoint({
      mergeCommit: disconnectedSha,
      baseBranch: "main",
      cwd: tempDir,
      resolveCommitPullRequests: () => { associationLookups += 1; return []; },
    }), true);
    assert.equal(associationLookups, 0, "non-ancestor checkpoints must fail before association classification");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolveHasNewerMergeSinceCheckpoint: fails closed (true) when the recorded commit cannot be resolved locally at all", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-ancestry-garbage-"));
  try {
    await initLocalOriginRepo(tempDir);
    assert.equal(
      resolveHasNewerMergeSinceCheckpoint({
        mergeCommit: "0000000000000000000000000000000000dead", baseBranch: "main", cwd: tempDir,
      }),
      true,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Full CLI end-to-end: proves the actual bug is fixed through the
// real `resolve-dev-loop-startup.mjs --pr` entrypoint, with a real local git
// remote and stubbed authoritative commit-to-PR association. This exercises
// the exact command a dev-loop run invokes, not just the programmatic API.
// ---------------------------------------------------------------------------

test("resolve-dev-loop-startup.mjs --pr end-to-end: a squash-merged PR association makes a complete checkpoint stale", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-ancestry-e2e-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    // Something else merged to main after the checkpoint's recorded discharge
    // point — the real-world equivalent of another PR landing.
    const mergedSha = pushAnotherCommit(tempDir, "a later PR merged");
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n", "utf8");
    const staleCheckpoint = {
      state: "complete",
      completedAt: "2026-08-06T01:00:38.000Z",
      notes: "old cycle",
      identity: { repo: "mfittko/dev-loops", prNumber: 1577, mergeCommit: initialSha },
      provenance: VALID_PROVENANCE,
    };
    await mkdir(path.join(tempDir, ".pi"), { recursive: true });
    await writeFile(
      path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json"),
      `${JSON.stringify(staleCheckpoint, null, 2)}\n`,
      "utf8",
    );
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "9006"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          mergeCommit: null,
          assignees: [],
          closingIssuesReferences: [],
          body: "",
        }),
      },
      {
        assertArgs: ["api", "graphql", `oid=${mergedSha}`],
        stdout: graphCommitAssociations([{
          number: 9005,
          state: "MERGED",
          mergedAt: "2026-09-07T10:00:00Z",
          baseRefName: "main",
          mergeCommit: { oid: mergedSha },
        }]),
      },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "9006"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.notEqual(parsed.bundleKind, "needs_reconcile");
    // The stale checkpoint no longer blocks routing; the first qualifying newer
    // merge is reported as the pending obligation.
    assert.deepEqual(parsed.bundle.pendingRetrospectives, [{ pr: 9005, mergeCommit: mergedSha }]);

    // No write occurred: the checkpoint on disk is untouched.
    const checkpoint = JSON.parse(await readFile(path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json"), "utf8"));
    assert.deepEqual(checkpoint, staleCheckpoint);

    // Association is commit-scoped; broad PR-list proxy queries stay absent.
    const log = await readFile(ghStub.ghLogPath, "utf8");
    const calledArgs = log.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(
      calledArgs.every((args) => !(args[0] === "pr" && args[1] === "list")),
      `expected zero "gh pr list" calls, got: ${log}`,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

// ponytail: 4 scenarios x up to 10 sequential gh-graphql child-process
// spawns can exceed the default 5s test timeout under full-suite parallel
// load even though each spawn is fast in isolation; bump the ceiling rather
// than reduce coverage.
test("resolve-dev-loop-startup.mjs --pr: incomplete GraphQL association pagination fails closed", { timeout: 20000 }, async () => {
  const cases = [
    {
      name: "partial response with GraphQL errors",
      graphResponses: [JSON.stringify({
        errors: [{ message: "association lookup was only partially resolved" }],
        data: {
          repository: {
            object: {
              associatedPullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      })],
    },
    {
      name: "malformed pageInfo",
      graphResponses: [JSON.stringify({ data: { repository: { object: { associatedPullRequests: { nodes: [] } } } } })],
    },
    {
      name: "missing cursor",
      graphResponses: [graphCommitAssociations([], { hasNextPage: true, endCursor: null })],
    },
    {
      name: "page cap exhausted",
      graphResponses: Array.from({ length: 10 }, (_, index) => graphCommitAssociations([], {
        hasNextPage: true,
        endCursor: `cursor-${index + 1}`,
      })),
    },
  ];

  for (const scenario of cases) {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-graphql-fail-closed-"));
    try {
      const { initialSha } = await initLocalOriginRepo(tempDir);
      const newerSha = pushAnotherCommit(tempDir, `newer commit: ${scenario.name}`);
      await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n", "utf8");
      await mkdir(path.join(tempDir, ".pi"), { recursive: true });
      await writeFile(path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json"), `${JSON.stringify({
        state: "complete",
        completedAt: "2026-08-08T01:00:00.000Z",
        notes: "completed prior cycle",
        identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: initialSha },
        provenance: VALID_PROVENANCE,
      })}\n`, "utf8");
      const responses = [
        {
          assertArgs: ["pr", "view", "9012"],
          stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, mergeCommit: null, assignees: [], closingIssuesReferences: [], body: "" }),
        },
        ...scenario.graphResponses.map((stdout, index) => ({
          assertArgs: ["api", "graphql", `oid=${newerSha}`, ...(index > 0 ? [`after=cursor-${index}`] : [])],
          stdout,
        })),
      ];
      const ghStub = await writeGhStubHelper(tempDir, responses, { matchMode: "claims" });
      const result = await runNode(["--pr", "9012"], {
        cwd: tempDir,
        env: { ...ghStub.env, ...resolverTestEnv() },
      });
      assert.equal(result.code, 0, `${scenario.name}: ${result.stderr}`);
      const unverifiable = JSON.parse(result.stdout.trim());
      assert.notEqual(unverifiable.bundleKind, "needs_reconcile", scenario.name);
      assert.deepEqual(unverifiable.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "ancestry_or_association_unverifiable" }], scenario.name);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
      rmSync(`${tempDir}-remote`, { recursive: true, force: true });
    }
  }
});


test("startup → build-envelope CLI end-to-end: a direct-only newer commit does not block the documented path", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "resolve-dev-loop-ancestry-fresh-e2e-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    const directSha = pushAnotherCommit(tempDir, "chore(release): v1.0.2-pre.0");
    const checkout = path.join(tempDir, "tmp", "worktrees", "issue-9007");
    execFileSync("git", ["worktree", "add", "--quiet", "-b", "issue-9007", checkout], { cwd: tempDir, stdio: "ignore" });
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  requireRetrospective: true\n", "utf8");
    await mkdir(path.join(tempDir, ".pi"), { recursive: true });
    await writeFile(
      path.join(tempDir, ".pi", "dev-loop-retrospective-checkpoint.json"),
      `${JSON.stringify({
        state: "complete",
        completedAt: "2026-08-08T01:00:00.000Z",
        notes: "ok",
        identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: initialSha },
        provenance: { context: "fresh", seededFrom: "agent_tool_call_record", recordSource: "tmp/retro/record.jsonl" },
      }, null, 2)}\n`,
      "utf8",
    );
    const prData = {
      number: 9007, url: "https://github.com/mfittko/dev-loops/pull/9007",
      headRefName: "issue-9007", headRefOid: directSha, author: { login: "copilot-swe-agent" },
      headRepository: { name: "dev-loops" }, headRepositoryOwner: { login: "mfittko" },
      state: "OPEN",
      mergedAt: null,
      mergeCommit: null,
      assignees: [],
      closingIssuesReferences: [],
      body: "",
    };
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "9007"],
        stdout: JSON.stringify(prData),
      },
      { assertArgs: ["api", "graphql", `oid=${directSha}`], stdout: graphCommitAssociations() },
      { assertArgs: ["pr", "view", "9007"], stdout: JSON.stringify(prData) },
    ], { matchMode: "claims" });
    const cliPath = path.resolve("cli/index.mjs");
    const result = await runNodeHelper(cliPath, ["loop", "startup", "--pr", "9007"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout.trim());
    assert.equal(parsed.bundleKind, "resolved");
    assert.equal(parsed.selectedStrategy, "copilot_pr_followup");
    assert.equal(parsed.bundle.routeKind, "route");
    assert.equal(parsed.bundle.selectedGate, "copilot_pr_followup");
    assert.equal(parsed.bundle.selectedStrategy, "copilot_pr_followup");
    assert.equal(parsed.canonicalStateSummary.loopState, "pr_followup_start");

    const resolverPath = await writeTempJson(tempDir, "resolver-output.json", parsed);
    const envelopeResult = await runNodeHelper(cliPath, [
      "loop", "build-envelope", "--input", resolverPath, "--repo", "mfittko/dev-loops",
    ], { cwd: tempDir, env: { ...ghStub.env, ...resolverTestEnv() } });
    assert.equal(envelopeResult.code, 0, envelopeResult.stderr);
    const envelope = JSON.parse(envelopeResult.stdout.trim());
    assert.equal(envelope.cwd, realpathSync(checkout));
    assert.equal(envelope.nextAction, parsed.bundle.nextAction);
    assert.equal(envelope.currentGate, "draft");
    assert.equal(envelope.routeKind, undefined);
    assert.equal(envelope.selectedStrategy, undefined);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("resolve-dev-loop-startup.mjs --pr end-to-end: requireRetrospective unset makes zero extra git/gh calls for the retrospective check", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // No .devloops at all — requireRetrospective defaults to false.
    const ghStub = await writeGhStubHelper(tempDir, [
      {
        assertArgs: ["pr", "view", "9008"],
        stdout: JSON.stringify({
          author: { login: "copilot-swe-agent" },
          state: "OPEN",
          mergedAt: null,
          mergeCommit: null,
          assignees: [],
          closingIssuesReferences: [],
          body: "",
        }),
      },
    ], { matchMode: "claims", logCalls: true });
    const result = await runNode(["--pr", "9008"], {
      cwd: tempDir,
      env: { ...ghStub.env, ...resolverTestEnv() },
    });
    assert.equal(result.code, 0, result.stderr);
    const log = await readFile(ghStub.ghLogPath, "utf8");
    const calledArgs = log.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(
      calledArgs.every((args) => !(args[0] === "pr" && args[1] === "list")),
      `expected zero "gh pr list" calls, got: ${log}`,
    );
  }, { prefix: "resolve-dev-loop-ancestry-off-e2e-" });
});

test("resolver returns needs_reconcile for local_implementation when the worktree's core link escapes (#1627)", () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "resolver-core-escape-"));
  try {
    const { worktreeDir } = writeWorktreeEnv(tempDir);
    // The forbidden state: the worktree's node_modules/@dev-loops/core resolves
    // into the MAIN checkout's dependency tree, not its own packages/core.
    mkdirSync(path.join(worktreeDir, "packages", "core"), { recursive: true });
    const mainCore = path.join(tempDir, "node_modules", "@dev-loops", "core");
    mkdirSync(mainCore, { recursive: true });
    const scope = path.join(worktreeDir, "node_modules", "@dev-loops");
    mkdirSync(scope, { recursive: true });
    symlinkSync(mainCore, path.join(scope, "core"));

    const env = {
      ...process.env,
      PATH: `${tempDir}${path.delimiter}${process.env.PATH || ""}`,
    };

    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "local_phase", issue: 1627, phase: "issue-1627" },
          ownership: "local",
          nextActor: "local",
          status: "active",
          authorization: "authorized",
        },
        loopState: "implementation_pending",
        artifactState: "not_applicable",
        issueLinkageResolution: "not_applicable",
      },
      { env, cwd: worktreeDir },
    );

    assert.equal(result.ok, true);
    assert.equal(result.bundleKind, "needs_reconcile");
    assert.equal(result.selectedStrategy, "none");
    assert.equal(result.bundle.bundleKind, "needs_reconcile");
    assert.equal(result.bundle.routeKind, "needs_reconcile");
    assert.equal(result.bundle.selectedGate, "fail_closed_reconcile");
    assert.equal(result.bundle.selectedStrategy, null);
    assert.equal(result.bundle.nextAction, result.nextAction);
    const envelope = buildDevLoopHandoffEnvelope(result, loadDevLoopConfig(worktreeDir), {}, {
      repoSlug: "mfittko/dev-loops",
      repoRoot: tempDir,
    });
    assert.equal(envelope.routeKind, "needs_reconcile");
    assert.equal(envelope.nextAction, result.nextAction);
    assert.equal(validateHandoffEnvelope(envelope).ok, true);
    assert.ok(
      result.nextAction.includes("node_modules/@dev-loops/core"),
      `nextAction should mention the core link, got: ${result.nextAction}`,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: two parallel units both start while one retro is pending and both carry the same obligation (#2488)", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, {
      state: "required",
      identity: { repo: "mfittko/dev-loops", prNumber: 2679, mergeCommit: "d3adb33f" },
    });
    const pending = [{ pr: 2679, mergeCommit: "d3adb33f" }];
    const baseline = buildResolveDevLoopStartupResult(unrelatedLocalInput(), { env: resolverTestEnv(), cwd: tempDir, config: {} });
    for (let unit = 0; unit < 2; unit += 1) {
      const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), { env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG });
      assert.equal(result.bundleKind, baseline.bundleKind);
      assert.equal(result.selectedStrategy, baseline.selectedStrategy);
      assert.deepEqual(result.bundle.pendingRetrospectives, pending);
    }
    // Enforcement off: no obligation is reported.
    assert.deepEqual(baseline.bundle.pendingRetrospectives, []);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: none, complete and skipped checkpoints report no pending retrospective (#2488)", () => {
  for (const state of ["none", "complete", "skipped"]) {
    const tempDir = stampRepoWithOrigin();
    try {
      writeCheckpoint(tempDir, state === "none" ? { state } : {
        state,
        completedAt: "2026-08-08T01:00:00.000Z",
        identity: { repo: "mfittko/dev-loops", prNumber: 9002, mergeCommit: "cafef00d" },
        ...(state === "complete" ? { provenance: VALID_PROVENANCE } : { reason: "no findings" }),
      });
      const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
        env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG, resolveHasNewerMerge: fixedHasNewerMerge(false),
      });
      assert.deepEqual(result.bundle.pendingRetrospectives, [], state);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
});

test("buildResolveDevLoopStartupResult: a required record whose repo differs only in case keeps its identity", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    writeCheckpoint(tempDir, { state: "required", identity: { repo: "MFittko/dev-loops", prNumber: 7, mergeCommit: "a786237ad6f7e9bc4facdc64c14a0dbf3e1c5f2c" } });
    const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
      env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
      resolveHasNewerMerge: unreachableHasNewerMerge(),
    });
    assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: 7, mergeCommit: "a786237ad6f7e9bc4facdc64c14a0dbf3e1c5f2c" }]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: a required record naming another repo yields checkpoint_foreign_repo with null identity", () => {
  const tempDir = stampRepoWithOrigin();
  try {
    for (const state of ["required", "missing"]) {
      writeCheckpoint(tempDir, { state, identity: { repo: "other/elsewhere", prNumber: 7, mergeCommit: "a786237ad6f7e9bc4facdc64c14a0dbf3e1c5f2c" } });
      const result = buildResolveDevLoopStartupResult(unrelatedLocalInput(), {
        env: resolverTestEnv(), cwd: tempDir, config: RETROSPECTIVE_CONFIG,
        resolveHasNewerMerge: unreachableHasNewerMerge(),
      });
      assert.deepEqual(result.bundle.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_foreign_repo" }], state);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("inspectNewerMergeSinceCheckpoint: an association number that is not a positive integer is unidentifiable with a reason", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-association-number-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    const mergedSha = pushAnotherCommit(tempDir, "fix: squash merged PR (#44)");
    for (const number of [0, -1, 1.5, "44", null, undefined]) {
      const inspected = inspectNewerMergeSinceCheckpoint({
        mergeCommit: initialSha,
        baseBranch: "main",
        cwd: tempDir,
        resolveCommitPullRequests: () => [{ number, state: "MERGED", merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" }, merge_commit_sha: mergedSha }],
      });
      assert.deepEqual(inspected, { stale: true, pending: null, reason: "association_number_invalid" }, String(number));
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

test("buildResolveDevLoopStartupResult: an async-start rejection carries pendingRetrospectives at the top level, not under bundle", async () => {
  await withTempDir(async (tempDir) => {
    const piDir = path.join(tempDir, ".pi");
    await mkdir(piDir, { recursive: true });
    await writeFile(path.join(piDir, "dev-loop-retrospective-checkpoint.json"), JSON.stringify({ state: "required" }), "utf8");
    const result = buildResolveDevLoopStartupResult(
      {
        currentState: {
          target: { kind: "issue", issue: 89, linkedPr: 92 },
          ownership: "copilot",
          nextActor: "copilot",
          status: "active",
          authorization: "needs_confirmation",
        },
        artifactState: "open",
        issueLinkageResolution: "resolved_linked_pr",
        loopState: "unresolved_feedback_present",
      },
      { env: resolverTestEnv({ DEVLOOPS_RUN_ID: undefined }), cwd: tempDir, config: { workflow: { requireRetrospective: true } } },
    );
    assert.equal(result.ok, false);
    assert.equal(result.asyncStartContract, "rejected");
    assert.deepEqual(result.pendingRetrospectives, [{ pr: null, mergeCommit: null, reason: "checkpoint_identity_missing" }]);
    assert.equal(result.bundle, undefined);
  }, { prefix: "resolve-dev-loop-startup-" });
});

test("inspectNewerMergeSinceCheckpoint: names the oldest newer merge, in git rev-list --reverse order", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "retro-oldest-merge-"));
  try {
    const { initialSha } = await initLocalOriginRepo(tempDir);
    const firstSha = pushAnotherCommit(tempDir, "fix: first merged PR (#51)");
    const secondSha = pushAnotherCommit(tempDir, "fix: second merged PR (#52)");
    const merged = new Map([[firstSha, 51], [secondSha, 52]]);
    const lookedUp = [];
    const result = inspectNewerMergeSinceCheckpoint({
      mergeCommit: initialSha,
      baseBranch: "main",
      cwd: tempDir,
      resolveCommitPullRequests: ({ commitSha }) => {
        lookedUp.push(commitSha);
        return merged.has(commitSha)
          ? [{ number: merged.get(commitSha), state: "MERGED", merged_at: "2026-09-07T10:00:00Z", base: { ref: "main" }, merge_commit_sha: commitSha }]
          : [];
      },
    });
    assert.deepEqual(result.pending, { pr: 51, mergeCommit: firstSha });
    assert.deepEqual(lookedUp, [firstSha]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(`${tempDir}-remote`, { recursive: true, force: true });
  }
});

// Startup eligibility and gate dispatch share one cap predicate (weighted logic LOC and non-doc files).
test("resolveIssuelessLightweightEligibility and resolveGateDispatchMode agree on the same diffs; config-source edits fail closed", async () => {
  const { resolveGateDispatchMode } = await import("@dev-loops/core/config");
  const { evaluateWorkingTreeSizeBudget } = await import("../../scripts/loop/check-size-budget.mjs");
  const cases = [
    // Small code change plus a large doc: weighted LOC stays under the cap.
    { name: "small", files: { "a.mjs": "const a = 1;\nconst b = 2;\n", "note.md": "doc\n".repeat(50) }, eligible: true, reason: "under_threshold" },
    { name: "big", files: { "a.mjs": "const a = 1;\n".repeat(30) }, eligible: false, reason: "over_threshold" },
    // File-count half of the predicate: raw count over maxFiles is refused; docs do not count.
    { name: "many-files", files: { "a.mjs": "const a = 1;\n", "b.mjs": "const b = 1;\n", "c.mjs": "const c = 1;\n", "d.mjs": "const d = 1;\n" }, eligible: false, reason: "over_threshold" },
    { name: "docs-not-counted", files: { "a.mjs": "const a = 1;\n", "b.mjs": "const b = 1;\n", "c.mjs": "const c = 1;\n", "x.md": "doc\n", "y.md": "doc\n" }, eligible: true, reason: "under_threshold" },
    // Unclassified source reads 0 logic LOC but the size outcome is a size-unavailable escalate: both callers refuse.
    { name: "unclassified", files: { "big.xyz": "line\n".repeat(400) }, eligible: false, reason: "size_outcome_unavailable", dispatchReason: "size_outcome_escalate" },
  ];
  const config = { version: 1, localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 10 } } };
  for (const c of cases) {
    await withTempDir(async (tempDir) => {
      await initFeatureBranchRepo(tempDir);
      for (const [name, body] of Object.entries(c.files)) await writeFile(path.join(tempDir, name), body, "utf8");
      execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "change"], { cwd: tempDir, stdio: "ignore" });
      const eligibility = resolveIssuelessLightweightEligibility(config, tempDir);
      assert.equal(eligibility.eligible, c.eligible, `${c.name}: ${JSON.stringify(eligibility)}`);
      const base = execFileSync("git", ["rev-parse", "main"], { cwd: tempDir, encoding: "utf8" }).trim();
      const sizeOutcome = evaluateWorkingTreeSizeBudget({ config, base, repoRoot: tempDir });
      const dispatch = resolveGateDispatchMode(config, "preApproval", { changedFiles: Object.keys(c.files), sizeOutcome });
      assert.equal(dispatch.mode === "inline", c.eligible, `${c.name}: ${JSON.stringify(dispatch)}`);
      if (!c.eligible) assert.equal(dispatch.reason, c.dispatchReason ?? eligibility.reason);
      assert.equal(eligibility.reason ?? "under_threshold", c.eligible ? "under_threshold" : c.reason);
    }, { prefix: `resolve-dev-loop-shared-cap-${c.name}-` });
  }
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(path.join(tempDir, ".devloops"), "{}\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "config"], { cwd: tempDir, stdio: "ignore" });
    const result = resolveIssuelessLightweightEligibility(config, tempDir);
    assert.deepEqual([result.eligible, result.reason], [false, "config_source_touch"]);
  }, { prefix: "resolve-dev-loop-shared-cap-config-" });
});

test("resolveIssuelessLightweightEligibility: missing size evidence fails closed as size_outcome_unavailable; config-source touch is its own reason", async () => {
  const config = { version: 1, localImplementation: { lightMode: { enabled: true, maxFiles: 3, maxLines: 10 } } };
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    await writeFile(path.join(tempDir, "a.mjs"), "const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: tempDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "change"], { cwd: tempDir, stdio: "ignore" });
    const reason = (deps) => resolveIssuelessLightweightEligibility(config, tempDir, deps).reason;
    assert.equal(reason({ evaluateSize: () => ({ wholeLogicLoc: Number.NaN }) }), "size_outcome_unavailable");
    assert.equal(reason({ evaluateSize: () => { throw new Error("boom"); } }), "size_outcome_unavailable");
    assert.equal(reason({ detectChangedFiles: () => ({ ok: false, files: null, error: "boom" }), evaluateSize: () => ({ wholeLogicLoc: 1 }) }), "size_outcome_unavailable");
    assert.equal(reason({ evaluateSize: () => ({ outcome: "block", wholeLogicLoc: 0 }) }), "size_outcome_unavailable");
    assert.equal(reason({ evaluateSize: () => ({ outcome: "block", wholeLogicLoc: 5 }) }), "size_outcome_unavailable");
    assert.equal(reason({ evaluateSize: () => null }), "size_outcome_unavailable");
    assert.equal(reason({ evaluateSize: () => ({ wholeLogicLoc: -1 }) }), "size_outcome_unavailable");
    assert.equal(resolveIssuelessLightweightEligibility(config, tempDir, { evaluateSize: () => ({ outcome: "pass", wholeLogicLoc: 1 }) }).eligible, true);
    // Any non-pass outcome is ineligible: a size-unavailable escalate stays out of the lightweight path (ADR 0212).
    assert.equal(reason({ evaluateSize: () => ({ outcome: "escalate", wholeLogicLoc: 1 }) }), "size_outcome_unavailable");
    assert.equal(reason({ detectChangedFiles: () => ({ ok: true, files: [".devloops"] }), evaluateSize: () => ({ wholeLogicLoc: 1 }) }), "config_source_touch");
    const over = resolveIssuelessLightweightEligibility(config, tempDir, { detectChangedFiles: () => ({ ok: true, files: ["a.mjs"] }), evaluateSize: () => ({ wholeLogicLoc: 99 }) });
    assert.deepEqual([over.reason, over.fileCount, over.wholeLogicLoc], ["over_threshold", 1, 99]);
  }, { prefix: "resolve-dev-loop-eligibility-seams-" });
});

// Issue 3224 AC1: `loop startup --claim` gives the lane a run id only in a linked worktree.
async function runClaimStartup(cwd, runId, { setup = true } = {}) {
  if (setup) {
    execFileSync("git", ["remote", "add", "origin", "git@github.com:mfittko/dev-loops.git"], { cwd, stdio: "ignore" });
    await writeFile(path.join(cwd, ".devloops"), "version: 1\nstrategy: local-first\ninputSource: phase-docs\n", "utf8");
  }
  const ghStub = await writeGhStubHelper(cwd, []);
  return runNode(["--issue", "1025", "--claim"], { cwd, env: { ...ghStub.env, [NATIVE_PI_SESSION_MARKER]: undefined, ...resolverTestEnv({ DEVLOOPS_RUN_ID: runId }) } });
}

test("runCli --claim from a linked worktree writes the run-context file and reports runContext", async () => {
  await withTempDir(async (tempDir) => {
    const main = path.join(tempDir, "main");
    await mkdir(main);
    await initFeatureBranchRepo(main);
    const lane = path.join(tempDir, "lane");
    execFileSync("git", ["worktree", "add", "-b", "issue-1025", lane], { cwd: main, stdio: "ignore" });
    const result = await runClaimStartup(lane);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.runContext.minted, true);
    assert.equal(JSON.parse(readFileSync(path.join(lane, ".pi", "dev-loop-run-context.json"), "utf8")).runId, parsed.runContext.runId);
  }, { prefix: "resolve-dev-loop-claim-lane-" });
});

test("runCli --claim from the main checkout refuses with the ensure-worktree command and the worktree path", async () => {
  await withTempDir(async (tempDir) => {
    await initFeatureBranchRepo(tempDir);
    const result = await runClaimStartup(tempDir);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.equal(parsed.runContext, undefined);
    assert.match(parsed.nextAction, /linked worktree/);
    assert.match(parsed.nextAction, /loop ensure-worktree --repo-root \S+ --issue 1025/);
    assert.ok(parsed.nextAction.includes(path.join("tmp", "worktrees", "dev-loops", "issue-1025")));
    assert.throws(() => readFileSync(path.join(tempDir, ".pi", "dev-loop-run-context.json")), { code: "ENOENT" });
  }, { prefix: "resolve-dev-loop-claim-main-" });
});

test("withClaimRunContext refuses outside a linked worktree except on native Codex", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "startup-claim-main-"));
  try {
    mkdirSync(path.join(root, ".git"));
    const ok = { ok: true, selectedStrategy: "copilot_pr_followup", bundle: { pendingRetrospectives: [] } };
    const refused = withClaimRunContext(ok, { claim: true, env: {}, cwd: root, repoRoot: root, pr: 9 });
    assert.equal(refused.bundleKind, "needs_reconcile");
    assert.match(refused.nextAction, /loop ensure-worktree --repo-root \S+ --pr 9/);
    assert.deepEqual(withClaimRunContext(ok, { claim: true, env: { CODEX_THREAD_ID: "thread-1" }, cwd: root, pr: 9 }), ok);
    // Pi and env-id lanes proceed from the main checkout with the resolved id and no file.
    for (const [env, runId] of [[{ PI_SUBAGENT_RUN_ID: "pi-run" }, "pi-run"], [{ DEVLOOPS_RUN_ID: "env-run" }, "env-run"]]) {
      const started = withClaimRunContext(ok, { claim: true, env, cwd: root, repoRoot: root, pr: 9 });
      assert.deepEqual(started.runContext, { runId, minted: false, statePath: null });
      assert.notEqual(started.bundleKind, "needs_reconcile");
    }
    // A needs_reconcile or no-strategy result keeps its own nextAction and writes no file.
    for (const stop of [{ ok: true, bundleKind: "needs_reconcile", nextAction: "re-grill" }, { ok: true, selectedStrategy: "none", nextAction: "re-grill" }]) {
      assert.deepEqual(withClaimRunContext(stop, { claim: true, env: {}, cwd: root, repoRoot: root, pr: 9 }), stop);
    }
    assert.throws(() => readFileSync(path.join(root, ".pi", "dev-loop-run-context.json")), { code: "ENOENT" });
    // A repo root with a space is quoted in the emitted command.
    const spaced = path.join(root, "My Repos");
    mkdirSync(path.join(spaced, ".git"), { recursive: true });
    const spacedRefusal = withClaimRunContext(ok, { claim: true, env: {}, cwd: spaced, repoRoot: spaced, pr: 9 });
    assert.ok(spacedRefusal.nextAction.includes(`--repo-root '${spaced}' cli/index.mjs loop ensure-worktree --repo-root '${spaced}' --pr 9`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("issue and PR worktree retries preserve the original optional repo check and modifiers", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd, { remote: "git@github.com:org/b.git", commit: null });
    const started = { ok: true, selectedStrategy: "copilot_pr_followup", bundle: {} };
    for (const [target, flags] of [
      [{ issue: 511, lightweight: true }, ["--issue", "511", "--claim", "--lightweight", "--no-reconcile"]],
      [{ pr: 740 }, ["--pr", "740", "--claim", "--no-reconcile"]],
    ]) {
      for (const repo of [undefined, " Org/A ", "org/a'b"]) {
        const refusal = withClaimRunContext(started, { ...target, claim: true, env: {}, cwd, repo, reconcile: false });
        const retry = refusal.nextAction.match(/then re-run `loop startup ([^`]+)`/u)?.[1];
        assert.ok(retry, refusal.nextAction);
        // Tokenize at the shell boundary without running startup through the shell.
        const words = execFileSync("/bin/sh", ["-c", `set -- ${retry}; printf '%s\\0' "$@"`], { encoding: "utf8", timeout: 5000 }).split("\0").slice(0, -1);
        const parsed = parseResolveDevLoopStartupCliArgs(words);
        assert.equal(parsed.repo, repo);
        assert.deepEqual(words, repo === undefined ? flags : [...flags, `--repo=${repo}`]);
        if (repo !== undefined) {
          const rejected = await runNode(words, { cwd, env: {} });
          assert.equal(rejected.code, 1);
          assert.match(rejected.stderr, /does not match the resolved repository org\/b/);
          assert.throws(() => readFileSync(runContextPath(cwd)), { code: "ENOENT" });
          assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
        }
      }
    }
  });
});

test("--claim refuses with a remedy when the run-context file is a symlink (PR 3235)", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "startup-claim-symlink-"));
  try {
    writeFileSync(path.join(root, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    mkdirSync(path.join(root, ".pi"));
    symlinkSync(path.join(root, "elsewhere"), path.join(root, ".pi", "dev-loop-run-context.json"));
    const refused = withClaimRunContext({ ok: true, selectedStrategy: "copilot_pr_followup", bundle: {} }, { claim: true, env: {}, cwd: root, issue: 1 });
    assert.equal(refused.bundleKind, "needs_reconcile");
    assert.match(JSON.stringify(refused), /symlink.*rm /s);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude loop startup refreshes lastHeartbeatAt only when the resolved run id matches the file (issue 1963)", async () => {
  await withTempDir(async (tempDir) => {
    writeFileSync(path.join(tempDir, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    mkdirSync(path.join(tempDir, ".pi"));
    const file = path.join(tempDir, ".pi", "dev-loop-run-context.json");
    const stamped = { runId: "devloops-lane", mintedAt: "2026-11-30T00:00:00.000Z", lastHeartbeatAt: "2026-11-30T01:00:00.000Z" };
    writeFileSync(file, JSON.stringify(stamped));
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: { target: { kind: "pr", issue: 89, pr: 92 }, ownership: "copilot", nextActor: "user", status: "approval_ready", authorization: "needs_confirmation" },
      artifactState: "open",
      issueLinkageResolution: "not_applicable",
    });
    // A foreign run id (the loop info preview) writes nothing.
    await runNode(["--input", inputPath], { cwd: tempDir, env: { CLAUDECODE: "1", DEVLOOPS_RUN_ID: "info-readonly-placeholder" } });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), stamped);
    // Two matching startups keep runId and mintedAt, move only lastHeartbeatAt, and leave no temp file.
    for (let i = 0; i < 2; i++) {
      await runNode(["--input", inputPath], { cwd: tempDir, env: { CLAUDECODE: "1", DEVLOOPS_RUN_ID: "devloops-lane" } });
      const after = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(after.runId, stamped.runId);
      assert.equal(after.mintedAt, stamped.mintedAt);
      assert.ok(Date.parse(after.lastHeartbeatAt) > Date.parse(stamped.lastHeartbeatAt));
    }
    assert.deepEqual(readdirSync(path.join(tempDir, ".pi")).filter((n) => n.endsWith(".tmp")), []);
  }, { prefix: "startup-heartbeat-" });
});

test("loop startup --claim mints a run-context file that a later startup keeps and refreshes (issue 1963)", async () => {
  await withTempDir(async (tempDir) => {
    const main = path.join(tempDir, "main");
    await mkdir(main);
    await initFeatureBranchRepo(main);
    const lane = path.join(tempDir, "lane");
    execFileSync("git", ["worktree", "add", "-b", "issue-1025", lane], { cwd: main, stdio: "ignore" });
    const first = await runClaimStartup(lane);
    assert.equal(first.code, 0, first.stderr);
    const { runId } = JSON.parse(first.stdout).runContext;
    const file = path.join(lane, ".pi", "dev-loop-run-context.json");
    const minted = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(minted.runId, runId);
    // Backdate the heartbeat so the second startup's refresh is observable.
    const old = "2026-11-30T00:00:00.000Z";
    writeFileSync(file, JSON.stringify({ ...minted, lastHeartbeatAt: old }));
    const second = await runClaimStartup(lane, runId, { setup: false });
    assert.equal(second.code, 0, second.stderr);
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(after.runId, runId);
    assert.equal(after.mintedAt, minted.mintedAt);
    assert.ok(Date.parse(after.lastHeartbeatAt) > Date.parse(old));
  }, { prefix: "resolve-dev-loop-claim-heartbeat-" });
});

const grillStub = (tempDir, facts, assignees = []) => writeGhStubHelper(tempDir, [
  noLinkedPrGraphqlEntry(),
  grillGraphqlEntry(facts),
  { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees }) },
  parentEntry(735),
], { matchMode: "claims" });

for (const [label, slug, ok] of [["matching", "mfittko/dev-loops", true], ["case-insensitive", "MFittko/Dev-Loops", true], ["mismatching", "other/repo", false]]) {
  test(`--repo ${label} slug ${ok ? "resolves as without --repo" : "exits 1 with both slugs and a recovery"}`, async () => {
    await withTempDir(async (tempDir) => {
      await initRepoWithOrigin(tempDir);
      const stub = await grillStub(tempDir, {}, [{ login: "test-viewer" }]);
      const env = { ...stub.env, ...resolverTestEnv() };
      if (ok) {
        const result = await runNode(["--issue", "735", "--repo", slug], { cwd: tempDir, env });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).selectedStrategy, "local_implementation");
        return;
      }
      const result = await runNodeHelper(scriptPath, ["--issue", "735", "--repo", slug], { cwd: tempDir, env });
      assert.equal(result.code, 1);
      const failure = JSON.parse(result.stdout || result.stderr);
      assert.equal(failure.ok, false);
      assert.match(failure.error, /other\/repo/);
      assert.match(failure.error, /mfittko\/dev-loops/);
      assert.match(failure.recovery, /--repo mfittko\/dev-loops/);
    }, { prefix: "resolve-dev-loop-repo-flag-" });
  });
}

test("--repo with no origin to resolve exits 1 with a recovery that drops --repo", async () => {
  await withTempDir(async (tempDir) => {
    execFileSync("git", ["init"], { cwd: tempDir, stdio: "ignore" });
    const result = await runNodeHelper(scriptPath, ["--issue", "735", "--repo", "mfittko/dev-loops"], { cwd: tempDir, env: resolverTestEnv() });
    assert.equal(result.code, 1);
    const failure = JSON.parse(result.stdout || result.stderr);
    assert.equal(failure.ok, false);
    assert.match(failure.error, /cannot resolve the repository slug from origin/);
    assert.match(failure.recovery, /without --repo/);
  }, { prefix: "resolve-dev-loop-repo-flag-null-" });
});

test("a grill stop from the main checkout joins the worktree refusal with the real issue and main path", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, { comments: [] });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_WORKTREE_BYPASS: "0", CLAUDECODE: "1" }) };
    const parsed = JSON.parse((await runNode(["--issue", "735"], { cwd: tempDir, env })).stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.match(parsed.nextAction, /loop-grill 735 --auto/);
    assert.match(parsed.nextAction, /worktree isolation/);
    assert.match(parsed.nextAction, /dev-loops-run --repo-root \S+ cli\/index\.mjs loop ensure-worktree --repo-root \S+ --issue 735/);
    assert.match(parsed.nextAction, /to create\+provision the worktree at \S+issue-735, then/);
    assert.doesNotMatch(parsed.nextAction, /node scripts\/loop|--issue <n>|<main>|<kind>-<n>/);
  }, { prefix: "resolve-dev-loop-joint-refusal-" });
});

test("a worktree refusal names the dev-loops binary outside the Claude harness", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, { comments: [] });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_WORKTREE_BYPASS: "0" }) };
    delete env.CLAUDECODE;
    const parsed = JSON.parse((await runNode(["--issue", "735"], { cwd: tempDir, env })).stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.match(parsed.nextAction, /`dev-loops loop ensure-worktree --repo-root \S+ --issue 735`/);
    assert.doesNotMatch(parsed.nextAction, /dev-loops-run/);
  }, { prefix: "resolve-dev-loop-refusal-pi-launcher-" });
});

test("a clean-grill worktree refusal carries grillState", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, {}, [{ login: "test-viewer" }]);
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_WORKTREE_BYPASS: "0" }) };
    const parsed = JSON.parse((await runNode(["--issue", "735"], { cwd: tempDir, env })).stdout);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.match(parsed.nextAction, /ensure-worktree/);
    assert.deepEqual(parsed.grillState, { state: "grill_clean", reason: "provenance_recorded" });
  }, { prefix: "resolve-dev-loop-refusal-grill-state-" });
});

test("a grill stop names no worktree command when the worktree bypass is set or the route is not local", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, { comments: [] });
    const bypassed = JSON.parse((await runNode(["--issue", "735"], { cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } })).stdout);
    assert.doesNotMatch(bypassed.nextAction, /ensure-worktree/);
  }, { prefix: "resolve-dev-loop-joint-refusal-none-" });
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, { comments: [] });
    const env = { ...stub.env, ...resolverTestEnv({ DEVLOOPS_WORKTREE_BYPASS: "0" }) };
    const input ={ ...buildAutoResolvedInput({ issue: 735, cwd: tempDir, targetPreference: "prefer_github_first", env }), issueAssignmentState: "assigned_to_copilot" };
    const copilot = buildResolveDevLoopStartupResult(input, { cwd: tempDir, env });
    assert.match(copilot.nextAction, /loop-grill 735 --auto/);
    assert.doesNotMatch(copilot.nextAction, /ensure-worktree/);
  }, { prefix: "resolve-dev-loop-joint-refusal-copilot-" });
});

test("startup carries grillState equal to the detector's state and reason, and --input cannot inject it", async () => {
  const startup = (facts, assignees) => withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const stub = await grillStub(tempDir, facts, assignees);
    return JSON.parse((await runNode(["--issue", "735"], { cwd: tempDir, env: { ...stub.env, ...resolverTestEnv() } })).stdout);
  }, { prefix: "resolve-dev-loop-grill-state-run-" });
  const detect = (facts) => withTempDir(async (tempDir) => {
    const node = grilledFacts(facts);
    const bodyPath = path.join(tempDir, "body.md");
    const commentsPath = path.join(tempDir, "comments.json");
    await writeFile(bodyPath, node.body, "utf8");
    await writeFile(commentsPath, JSON.stringify(node.comments.nodes), "utf8");
    const stdout = captureStream();
    const runChild = async () => ({ code: 0, stdout: JSON.stringify(node), stderr: "" });
    await runDetectorCli(["--body-file", bodyPath, "--comments-file", commentsPath, "--repo", "mfittko/dev-loops", "--number", "735"], { stdout, stderr: captureStream(), runChild });
    const { state, reason } = JSON.parse(stdout.get());
    return { state, reason };
  }, { prefix: "resolve-dev-loop-grill-state-detector-" });
  for (const [facts, assignees] of [[{ comments: [] }, undefined], [{}, [{ login: "test-viewer" }]]]) {
    const grillState = (await startup(facts, assignees)).grillState;
    assert.deepEqual(grillState, await detect(facts));
    assert.equal(typeof grillState.state, "string");
  }
  assert.equal((await startup(null)).grillState, undefined);
  await withTempDir(async (tempDir) => {
    const inputPath = await writeTempJson(tempDir, "startup.json", {
      currentState: { target: { kind: "pr", issue: 89, pr: 92 }, ownership: "copilot", nextActor: "user", status: "approval_ready", authorization: "needs_confirmation" },
      artifactState: "open",
      issueLinkageResolution: "not_applicable",
      grillState: { state: "grill_clean", reason: "provenance_recorded" },
    });
    assert.equal(JSON.parse((await runNode(["--input", inputPath], { cwd: tempDir })).stdout).grillState, undefined);
  }, { prefix: "resolve-dev-loop-grill-state-" });
});

// Issue 3848: `--pr --claim` takes the PR runner claim for the lane run id.
const RUNNER_REPO = "mfittko/dev-loops";
const runnerStatePath = (cwd, pr = 740) => defaultRunnerCoordinationFilePathForTarget({ repo: RUNNER_REPO, pr }, cwd);
async function runPrStartup(tempDir, runId, argv = ["--pr", "740", "--claim"], extraEnv = {}) {
  // A fresh stub dir per run: a claims-mode stub is single-use.
  const prArg = argv.indexOf("--pr");
  const ghStub = await writeGhStubHelper(await mkdtemp(path.join(tempDir, "stub-")), [
    {
      assertArgs: ["pr", "view", prArg < 0 ? "740" : argv[prArg + 1]],
      stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
    },
    viewerEntry,
  ], { matchMode: "claims" });
  const result = await runNode(argv, { cwd: tempDir, env: { ...claimEnv(ghStub), [NATIVE_PI_SESSION_MARKER]: undefined, DEVLOOPS_RUN_ID: runId, ...extraEnv } });
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("--pr --claim after a handoff (activeRun null) takes a new runner claim", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: "old-run", cwd: tempDir });
    await handoffRunnerOwnership({ repo: RUNNER_REPO, pr: 740, env: { DEVLOOPS_RUN_ID: "old-run" }, cwd: tempDir });
    const parsed = await runPrStartup(tempDir, "lane-run");
    assert.deepEqual(parsed.runnerClaim, { status: "claimed_new", runId: "lane-run" });
    assert.equal(JSON.parse(readFileSync(runnerStatePath(tempDir), "utf8")).activeRun.runId, "lane-run");
  }, { prefix: "resolve-dev-loop-runner-claim-handoff-" });
});

test("--pr --claim with no runner state takes the claim; a repeat by the same run refreshes it", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const first = await runPrStartup(tempDir, "lane-run");
    assert.deepEqual(first.runnerClaim, { status: "claimed_new", runId: "lane-run" });
    const second = await runPrStartup(tempDir, "lane-run");
    assert.deepEqual(second.runnerClaim, { status: "refreshed", runId: "lane-run" });
    assert.notEqual(second.bundleKind, "needs_reconcile");
  }, { prefix: "resolve-dev-loop-runner-claim-new-" });
});

test("--pr --claim with a foreign runner owner stops with active_run_exists and leaves the state unchanged", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: "owner-run", cwd: tempDir });
    const before = readFileSync(runnerStatePath(tempDir), "utf8");
    const parsed = await runPrStartup(tempDir, "lane-run");
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.equal(parsed.reason, "active_run_exists");
    assert.match(parsed.nextAction, /already owned by run owner-run/);
    assert.equal(parsed.runnerClaim, undefined);
    assert.equal(readFileSync(runnerStatePath(tempDir), "utf8"), before);
  }, { prefix: "resolve-dev-loop-runner-claim-foreign-" });
});

async function initPrClaimWorktree(root, { enclosing = false } = {}) {
  const main = path.join(root, "main");
  const outer = path.join(root, "outer");
  const lane = path.join(enclosing ? outer : root, "lane");
  await mkdir(main);
  initGitFixture(main, { branch: "main", remote: `git@github.com:${RUNNER_REPO}.git` });
  if (enclosing) runGitFixture(main, ["worktree", "add", "-q", "-b", "outer", outer]);
  runGitFixture(main, ["worktree", "add", "-q", "-b", "pr-740", lane]);
  return lane;
}

function initPrClaimMain(cwd) {
  initGitFixture(cwd, { remote: `git@github.com:${RUNNER_REPO}.git`, commit: null });
}

async function withForeignGitOverrides(tempDir, setup) {
  const foreign = path.join(tempDir, "foreign");
  await mkdir(foreign);
  initGitFixture(foreign, { branch: "foreign", commit: null });
  await writeFile(path.join(foreign, "tracked"), "foreign\n");
  runGitFixture(foreign, ["add", "tracked"]);
  runGitFixture(foreign, ["commit", "-qm", "foreign"]);
  const gitDir = path.join(foreign, ".git");
  const snapshot = () => ({
    config: readFileSync(path.join(gitDir, "config"), "utf8"),
    index: readFileSync(path.join(gitDir, "index")),
    head: runGitFixture(foreign, ["symbolic-ref", "HEAD"]),
    refs: runGitFixture(foreign, ["show-ref"]),
  });
  const before = snapshot();
  const overrides = { GIT_DIR: gitDir, GIT_WORK_TREE: foreign, GIT_INDEX_FILE: path.join(gitDir, "index") };
  const previous = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
  try {
    Object.assign(process.env, overrides);
    return await setup();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    assert.deepEqual(snapshot(), before);
  }
}

test("PR claim fixtures ignore ambient Git directory, worktree and index overrides", async () => {
  await withTempDir(async (tempDir) => {
    const fixture = path.join(tempDir, "fixture");
    const main = path.join(tempDir, "main-only");
    await mkdir(fixture);
    await mkdir(main);
    const lane = await withForeignGitOverrides(tempDir, async () => {
      const lane = await initPrClaimWorktree(fixture);
      initPrClaimMain(main);
      return lane;
    });
    assert.equal(runGitFixture(lane, ["branch", "--show-current"]), "pr-740");
    assert.equal(runGitFixture(main, ["remote", "get-url", "origin"]), `git@github.com:${RUNNER_REPO}.git`);
  });
});

const piClaimEnv = (id, parent = "main-session") => ({
  [NATIVE_PI_SESSION_MARKER]: id,
  [NATIVE_PI_CHILD_MARKER]: "1",
  [NATIVE_PI_PARENT_SESSION_MARKER]: parent,
});

test("Pi --pr --claim persists and reuses the run id that a nested writer uses to heartbeat", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const argv = ["--pr", "740", "--claim"];
    const env = piClaimEnv("coordinator");
    const runId = "pi-session-coordinator";
    const file = path.join(lane, ".pi", "dev-loop-run-context.json");
    const first = await runPrStartup(lane, undefined, argv, env);
    assert.deepEqual(first.runnerClaim, { status: "claimed_new", runId });
    assert.deepEqual(first.runContext, { runId, minted: false, statePath: file });
    const { mintedAt } = JSON.parse(readFileSync(file, "utf8"));
    const repeat = await runPrStartup(lane, undefined, argv, env);
    assert.deepEqual(repeat.runnerClaim, { status: "refreshed", runId });
    assert.deepEqual(repeat.runContext, first.runContext);
    const retained = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(retained.mintedAt, mintedAt);
    assert.ok(retained.lastHeartbeatAt);
    const writer = await ensureAsyncRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, requireExisting: true, env: piClaimEnv("reviewer", "gate") });
    assert.equal(writer.status, "owner_confirmed", writer.message);
    assert.equal(writer.runId, runId);
  }, { prefix: "resolve-dev-loop-pi-runner-claim-" });
});

test("a competing Pi --pr --claim leaves the incumbent's lane file and runner claim unchanged", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const owner = "pi-session-incumbent";
    const claimFile = runnerStatePath(lane);
    const laneFile = path.join(lane, ".pi", "dev-loop-run-context.json");
    const claimed = await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: owner, cwd: lane });
    assert.equal(claimed.status, "claimed_new");
    const contextBefore = JSON.stringify({ runId: owner, mintedAt: "2026-11-16T00:00:00Z" });
    await mkdir(path.dirname(laneFile), { recursive: true });
    await writeFile(laneFile, contextBefore);
    const claimBefore = readFileSync(claimFile, "utf8");
    for (const env of [piClaimEnv("competitor"), { DEVLOOPS_RUN_ID: "neutral-competitor" }, { PI_SUBAGENT_RUN_ID: "legacy-competitor" }]) {
      const parsed = await runPrStartup(lane, undefined, ["--pr", "740", "--claim"], env);
      assert.equal(parsed.bundleKind, "needs_reconcile");
      assert.equal(parsed.reason, "active_run_exists");
      assert.match(parsed.nextAction, /already owned by run pi-session-incumbent/);
      assert.equal(parsed.runnerClaim, undefined);
      assert.equal(parsed.runContext, undefined);
      assert.equal(readFileSync(laneFile, "utf8"), contextBefore);
      assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    }
  }, { prefix: "resolve-dev-loop-pi-runner-contender-" });
});

test("a carrier-free Pi successor can follow stale startup recovery and publish for its child", async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const a = piClaimEnv("A");
    const b = piClaimEnv("B");
    const started = await runPrStartup(lane, undefined, undefined, a);
    const { runId, statePath } = started.runContext;
    await recordExitSignalForRunner({ repo: RUNNER_REPO, pr: 740, cwd: lane, runId });
    const refused = await runPrStartup(lane, undefined, undefined, b);
    assert.equal(refused.reason, "active_run_exists");
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).runId, runId);
    const remedy = /Run: pr-runner-coordination\.mjs (takeover --repo [\w/-]+ --pr 740(?: --run-id pi-session-B)?)\./u.exec(refused.nextAction);
    assert.ok(remedy, refused.nextAction);
    const runner = (args, env) => runNodeHelper(path.resolve("scripts/loop/pr-runner-coordination.mjs"), args, {
      cwd: lane, env: resolverTestEnv({ DEVLOOPS_RUN_ID: undefined, ...env }),
    });
    const args = ["--repo", RUNNER_REPO, "--pr", "740"];
    for (const [extra, env] of [[[], { ...b, DEVLOOPS_RUN_ID: "pi-session-B" }], [["--run-id", "pi-session-B"], b]]) {
      const refusedExplicit = await runner(["claim", ...args, ...extra], env);
      assert.equal(refusedExplicit.code, 1, refusedExplicit.stderr);
      assert.match(JSON.parse(refusedExplicit.stderr).message, /takeover --repo mfittko\/dev-loops --pr 740 --run-id pi-session-B\./u);
    }
    const takeover = await runner(remedy[1].split(" "), b);
    assert.equal(takeover.code, 0, takeover.stderr);
    assert.equal(JSON.parse(takeover.stdout).status, "taken_over");
    assert.equal(JSON.parse(takeover.stdout).runId, "pi-session-B");
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).runId, "pi-session-B");
    const child = await runner(["assert", ...args, "--require-existing"], piClaimEnv("child", "B"));
    assert.equal(child.code, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).status, "owner_confirmed");
    assert.equal(JSON.parse(child.stdout).runId, "pi-session-B");
    const handed = await runner(["handoff", ...args], b);
    assert.equal(handed.code, 0, handed.stderr);
    assert.equal(JSON.parse(handed.stdout).status, "handoff_recorded");
    assert.throws(() => readFileSync(statePath), { code: "ENOENT" });
  });
});

async function runLinkedIssueStartup(lane, env, flags = [], pr = 740, { claim = true } = {}) {
  const stub = await writeGhStubHelper(await mkdtemp(path.join(lane, "stub-")), [
    { assertArgs: ["api", "graphql"], stdout: linkedPrGraphql(pr) },
    { assertArgs: ["pr", "view", String(pr)], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", assignees: [{ login: "test-viewer" }], closingIssuesReferences: [{ number: 735 }] }) },
    { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
    viewerEntry,
    parentEntry(735),
  ], { matchMode: "claims" });
  const result = await runNode(["--issue", "735", ...(claim ? ["--claim"] : []), ...flags], { cwd: lane, env: { ...claimEnv(stub), [NATIVE_PI_SESSION_MARKER]: undefined, DEVLOOPS_RUN_ID: undefined, ...env } });
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("Pi --issue --claim honors a linked PR's existing owner without taking a PR claim", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const claimFile = runnerStatePath(lane);
    const laneFile = path.join(lane, ".pi", "dev-loop-run-context.json");
    const startIssue = (id) => runLinkedIssueStartup(lane, piClaimEnv(id));
    const noRecord = await startIssue("incumbent");
    assert.deepEqual(noRecord.runContext, { runId: "pi-session-incumbent", minted: false, statePath: laneFile });
    assert.equal(noRecord.runnerClaim, undefined);
    assert.throws(() => readFileSync(claimFile), { code: "ENOENT" });
    await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: "pi-session-incumbent", cwd: lane });
    const contextBefore = readFileSync(laneFile, "utf8");
    const claimBefore = readFileSync(claimFile, "utf8");
    const refused = await startIssue("competitor");
    assert.equal(refused.reason, "active_run_exists");
    assert.match(refused.nextAction, /pi-session-incumbent.*Wait for it/);
    assert.equal(refused.runnerClaim, undefined);
    assert.equal(readFileSync(laneFile, "utf8"), contextBefore);
    const sameOwner = await startIssue("incumbent");
    assert.equal(sameOwner.runContext.runId, "pi-session-incumbent");
    assert.equal(sameOwner.runnerClaim, undefined);
    assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    await handoffRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, env: piClaimEnv("incumbent") });
    const released = readFileSync(claimFile, "utf8");
    const unowned = await startIssue("successor");
    assert.equal(unowned.runContext.runId, "pi-session-successor");
    assert.equal(unowned.runnerClaim, undefined);
    assert.equal(readFileSync(claimFile, "utf8"), released);
  }, { prefix: "resolve-dev-loop-pi-linked-pr-owner-" });
});

test("a linked Pi issue with an env-only run id still checks the linked PR owner", async () => {
  await withTempDir(async (root) => {
    const cwd = path.join(root, "claim-fixture");
    await mkdir(cwd);
    await withForeignGitOverrides(root, () => initPrClaimMain(cwd));
    const target = { repo: RUNNER_REPO, pr: 740, cwd, runId: "pi-session-A" };
    const owner = await claimRunnerOwnership(target);
    const before = readFileSync(owner.filePath, "utf8");
    const refused = await runLinkedIssueStartup(cwd, { ...piClaimEnv("B"), DEVLOOPS_RUN_ID: "pi-session-B" });
    assert.equal(refused.reason, "active_run_exists");
    assert.match(refused.nextAction, /pi-session-A.*Wait for it/);
    const matched = await runLinkedIssueStartup(cwd, { ...piClaimEnv("A"), DEVLOOPS_RUN_ID: target.runId });
    assert.equal(matched.runContext.runId, target.runId);
    assert.equal(matched.runContext.statePath, null);
    assert.equal(matched.runnerClaim, undefined);
    assert.equal(readFileSync(owner.filePath, "utf8"), before);
    assert.throws(() => readFileSync(runContextPath(cwd)), { code: "ENOENT" });
  });
});

for (const source of ["--pr", "--issue"]) test(`Pi ${source} --claim preserves a live lane for another PR`, async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const a = piClaimEnv("A");
    const b = piClaimEnv("B");
    const started = await runPrStartup(lane, undefined, undefined, a);
    const file = started.runContext.statePath;
    const before = readFileSync(file, "utf8");
    const incumbent = runnerStatePath(lane, 740);
    const claimBefore = readFileSync(incumbent, "utf8");
    const start = () => source === "--pr"
      ? runPrStartup(lane, undefined, ["--pr", "741", "--claim"], b)
      : runLinkedIssueStartup(lane, b, [], 741);

    const refused = await start();
    assert.equal(refused.reason, "active_run_exists");
    assert.match(refused.nextAction, /#740.*Wait/);
    assert.equal(refused.runContext, undefined);
    assert.equal(refused.runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(readFileSync(incumbent, "utf8"), claimBefore);
    const candidatePath = runnerStatePath(lane, 741);
    if (source === "--pr") assert.equal(JSON.parse(readFileSync(candidatePath)).activeRun, null);
    else assert.throws(() => readFileSync(candidatePath), { code: "ENOENT" });

    const child = await ensureAsyncRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, requireExisting: true, env: piClaimEnv("child", "A") });
    assert.equal(child.status, "owner_confirmed");
    assert.equal(child.runId, started.runContext.runId);
    await releaseRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, runId: child.runId });
    const successor = await start();
    assert.equal(successor.runContext?.runId, "pi-session-B", successor.nextAction);
    assert.equal(JSON.parse(readFileSync(file)).runId, "pi-session-B");
  });
});

test("foreground Pi --claim neither mints nor heartbeats a lane before PR ownership is settled", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const laneFile = path.join(lane, ".pi", "dev-loop-run-context.json");
    const claimFile = runnerStatePath(lane);
    const foreground = { [NATIVE_PI_SESSION_MARKER]: "foreground" };
    await writeFile(path.join(lane, ".devloops"), "version: 1\nworkflow:\n  asyncStartMode: allowed\n");
    const owner = "pi-session-incumbent";
    await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: owner, cwd: lane });
    const claimBefore = readFileSync(claimFile, "utf8");
    const startPr = () => runPrStartup(lane, undefined, ["--pr", "740", "--claim"], foreground);
    const startIssue = () => runLinkedIssueStartup(lane, foreground);
    for (const start of [startPr, startIssue]) {
      const refused = await start();
      assert.equal(refused.reason, "active_run_exists");
      assert.throws(() => readFileSync(laneFile), { code: "ENOENT" });
      assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    }
    await mkdir(path.dirname(laneFile), { recursive: true });
    const before = JSON.stringify({ runId: owner, mintedAt: "2026-11-16T00:00:00Z" });
    await writeFile(laneFile, before);
    for (const start of [startPr, startIssue]) {
      const refused = await start();
      assert.equal(refused.reason, "active_run_exists");
      assert.equal(readFileSync(laneFile, "utf8"), before);
      assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    }

    const handoff = await handoffRunnerOwnership({ repo: RUNNER_REPO, pr: 740, env: { DEVLOOPS_RUN_ID: owner }, cwd: lane });
    assert.equal(handoff.status, "handoff_recorded", handoff.message);
    const started = await startPr();
    assert.equal(started.runContext?.runId, "pi-session-foreground", started.nextAction);
    assert.equal(started.runContext.minted, false);
    assert.equal(started.runContext.statePath, laneFile);
    assert.equal(started.runnerClaim.runId, started.runContext.runId);
    assert.equal(JSON.parse(readFileSync(laneFile, "utf8")).runId, started.runContext.runId);
  });
});

function assertClaimRetry(nextAction, targetFlag, targetNumber, flags = []) {
  const retry = /re-run `loop startup ([^`]+)`/u.exec(nextAction);
  assert.ok(retry, nextAction);
  const args = retry[1].split(" ");
  assert.deepEqual(args, [targetFlag, String(targetNumber), "--claim", ...flags]);
  const options = parseResolveDevLoopStartupCliArgs(args);
  assert.equal(options.claim, true);
  assert.equal(options[targetFlag.slice(2)], targetNumber);
  assert.equal(options.lightweight, flags.includes("--lightweight"));
  assert.equal(shouldRunStartupReconcile(options), !flags.includes("--no-reconcile"));
}

for (const kind of ["directory", "symlink"]) {
  test(`Pi startup refuses a lane file ${kind} and gives a target-specific retry`, async () => {
    await withTempDir(async (tempDir) => {
      const lane = await initPrClaimWorktree(tempDir);
      const file = runContextPath(lane);
      await mkdir(path.dirname(file));
      if (kind === "directory") await mkdir(file);
      else symlinkSync(path.join(tempDir, "elsewhere"), file);
      const env = piClaimEnv("claimant");
      const issueFlags = ["--lightweight", "--no-reconcile"];
      const prFlags = ["--no-reconcile"];
      for (const [start, flag, n, flags] of [
        [() => runPrStartup(lane, undefined, ["--pr", "740", "--claim", ...prFlags], env), "--pr", 740, prFlags],
        [() => runLinkedIssueStartup(lane, env, issueFlags), "--issue", 735, issueFlags],
      ]) {
        const result = await start();
        assert.equal(result.bundleKind, "needs_reconcile");
        assert.match(result.nextAction, kind === "directory" ? /must be a regular file.*Move or remove/ : /Remove the symlink/);
        assertClaimRetry(result.nextAction, flag, n, flags);
        assert.throws(() => readFileSync(runnerStatePath(lane)), { code: "ENOENT" });
      }
    });
  });
}

for (const runId of ["pi-session-claimant", "bad id"]) {
  test(`Pi startup file identity handles carrier ${JSON.stringify(runId)} with or without a matching file`, async () => {
    for (const hasFile of [false, true]) {
      await withTempDir(async (tempDir) => {
        const lane = await initPrClaimWorktree(tempDir);
        const file = runContextPath(lane);
        const claimFile = runnerStatePath(lane);
        const mintedAt = "2026-11-16T00:00:00Z";
        if (hasFile) writeRunContext({ runId, root: lane, mintedAt });
        const before = hasFile ? readFileSync(file, "utf8") : null;
        const env = { ...piClaimEnv("session"), DEVLOOPS_RUN_ID: runId };
        if (runId === "bad id") {
          for (const [start, flag, n] of [
            [() => runPrStartup(lane, runId, undefined, env), "--pr", 740],
            [() => runLinkedIssueStartup(lane, env), "--issue", 735],
          ]) {
            const result = await start();
            assert.equal(result.bundleKind, "needs_reconcile");
            assert.match(result.nextAction, /invalid Pi run id.*run-id carrier/i);
            assertClaimRetry(result.nextAction, flag, n);
            assert.throws(() => readFileSync(claimFile), { code: "ENOENT" });
            if (hasFile) assert.equal(readFileSync(file, "utf8"), before);
            else assert.throws(() => readFileSync(file), { code: "ENOENT" });
          }
        } else {
          const result = await runPrStartup(lane, runId, undefined, env);
          assert.deepEqual(result.runContext, { runId, minted: false, statePath: file });
          assert.equal(JSON.parse(readFileSync(claimFile, "utf8")).activeRun.runId, runId);
          const saved = JSON.parse(readFileSync(file, "utf8"));
          assert.equal(saved.runId, runId);
          if (hasFile) assert.equal(saved.mintedAt, mintedAt);
        }
      });
    }
  });
}

test("Pi publication failure releases a new claim and restores a refreshed claim", async () => {
  for (const alreadyOwned of [false, true]) {
    await withTempDir(async (tempDir) => {
      const lane = await initPrClaimWorktree(tempDir);
      const runId = "pi-session-claimant";
      const laneFile = path.join(lane, ".pi", "dev-loop-run-context.json");
      if (alreadyOwned) await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId, cwd: lane });
      const before = alreadyOwned ? readFileSync(runnerStatePath(lane), "utf8") : null;
      const stub = await writeGhStubHelper(tempDir, [
        { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", assignees: [{ login: "test-viewer" }], closingIssuesReferences: [] }) },
        viewerEntry,
      ], { matchMode: "claims" });
      const rename = spyOn(fs, "renameSync").mockImplementation((_source, dest) => {
        assert.equal(dest, laneFile);
        assert.equal(JSON.parse(readFileSync(runnerStatePath(lane), "utf8")).activeRun.runId, runId);
        throw new Error("injected lane publication failure");
      });
      try {
        const result = await runNode(["--pr", "740", "--claim"], { cwd: lane, env: { ...claimEnv(stub), DEVLOOPS_RUN_ID: undefined, ...piClaimEnv("claimant") } });
        assert.equal(result.code, 1);
        assert.match(result.stderr, /injected lane publication failure/);
      } finally {
        rename.mockRestore();
      }
      const state = JSON.parse(readFileSync(runnerStatePath(lane), "utf8"));
      assert.equal(state.activeRun?.runId ?? null, alreadyOwned ? runId : null);
      if (alreadyOwned) assert.equal(readFileSync(runnerStatePath(lane), "utf8"), before);
      else assert.deepEqual(state.history.map(({ type }) => type), ["claim", "release"]);
      assert.throws(() => readFileSync(laneFile), { code: "ENOENT" });
    });
  }
});

test("Pi PR startup keeps the published claim when cleaning up the lane lock fails", async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const file = runContextPath(lane);
    const stub = await writeGhStubHelper(cwd, ownedPrEntries(), { matchMode: "claims" });
    const remove = fsPromises.rm;
    const unlock = spyOn(fsPromises, "rm").mockImplementation((target, options) => {
      if (target === `${file}.lock`) throw Object.assign(new Error("injected lane unlock failure"), { code: "EIO" });
      return remove(target, options);
    });
    try {
      const result = await runNode(["--pr", "740", "--claim"], { cwd: lane, env: { ...claimEnv(stub), DEVLOOPS_RUN_ID: undefined, ...piClaimEnv("claimant") } });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /injected lane unlock failure/u);
    } finally { unlock.mockRestore(); }
    assert.equal(JSON.parse(readFileSync(file, "utf8")).runId, "pi-session-claimant");
    assert.equal(JSON.parse(readFileSync(runnerStatePath(lane), "utf8")).activeRun?.runId, "pi-session-claimant");
  });
});

test("Pi publication failure rolls back before the first unlock and leaves a later same-timestamp owner intact", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const claimFile = runnerStatePath(lane);
    const laneFile = path.join(lane, ".pi", "dev-loop-run-context.json");
    const runId = "pi-session-claimant";
    const stub = await writeGhStubHelper(tempDir, ownedPrEntries(), { matchMode: "claims" });
    const lockPath = `${claimFile}.lock`;
    let claimedAt;
    let stateAtUnlock;
    const rename = spyOn(fs, "renameSync").mockImplementation((_source, dest) => {
      assert.equal(dest, laneFile);
      assert.ok(fs.existsSync(lockPath), "hold the PR lock during lane publication");
      assert.ok(fs.existsSync(`${laneFile}.lock`), "hold the lane lock during lane publication");
      claimedAt = JSON.parse(readFileSync(claimFile, "utf8")).activeRun.claimedAt;
      throw new Error("injected lane publication failure");
    });
    const remove = fsPromises.rm;
    const unlock = spyOn(fsPromises, "rm").mockImplementation(async (file, options) => {
      if (file !== lockPath) return remove(file, options);
      stateAtUnlock = JSON.parse(readFileSync(claimFile, "utf8"));
      await remove(file, options);
      unlock.mockRestore();
      if (stateAtUnlock.activeRun === null) {
        const successor = await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId, cwd: lane, now: claimedAt });
        assert.equal(successor.status, "claimed_new");
      }
    });
    try {
      const result = await runNode(["--pr", "740", "--claim"], { cwd: lane, env: { ...claimEnv(stub), DEVLOOPS_RUN_ID: undefined, ...piClaimEnv("claimant") } });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /injected lane publication failure/);
    } finally {
      unlock.mockRestore();
      rename.mockRestore();
    }
    const state = JSON.parse(readFileSync(claimFile, "utf8"));
    assert.equal(state.activeRun?.runId, runId);
    assert.equal(stateAtUnlock.activeRun, null);
    assert.equal(state.activeRun.claimedAt, claimedAt);
    assert.deepEqual(state.history.map(({ type }) => type), ["claim", "release", "claim"]);
  });
});

test("Pi startup rolls back a new claim without publishing to an enclosing lane if its .git disappears", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir, { enclosing: true });
    const outer = path.dirname(lane);
    writeRunContext({ runId: "pi-session-outer", root: outer });
    const outerBefore = readFileSync(runContextPath(outer), "utf8");
    const claimFile = runnerStatePath(lane);
    const gitFile = path.join(lane, ".git");
    const statSync = fs.statSync;
    const stat = spyOn(fs, "statSync").mockImplementation((target, options) => {
      if (target === gitFile && fs.existsSync(claimFile) && fs.existsSync(gitFile)) renameSync(gitFile, `${gitFile}.moved`);
      return statSync(target, options);
    });
    try {
      const result = await runPrStartup(lane, undefined, ["--pr", "740", "--claim", "--no-reconcile"], piClaimEnv("claimant"));
      assert.equal(result.bundleKind, "needs_reconcile");
      assert.match(result.nextAction, /run-context file.*Restore the lane/i);
      assertClaimRetry(result.nextAction, "--pr", 740, ["--no-reconcile"]);
      assert.equal(result.runnerClaim, undefined);
    } finally {
      stat.mockRestore();
      assert.equal(readFileSync(runContextPath(outer), "utf8"), outerBefore);
    }
    assert.throws(() => readFileSync(runContextPath(lane)), { code: "ENOENT" });
    const state = JSON.parse(readFileSync(claimFile, "utf8"));
    assert.equal(state.activeRun, null);
    assert.deepEqual(state.history.map(({ type }) => type), ["claim", "release"]);
  });
});

test("Pi startup finishes publication before the first unlock and leaves a successor's lane intact", async () => {
  await withTempDir(async (tempDir) => {
    const lane = await initPrClaimWorktree(tempDir);
    const claimFile = runnerStatePath(lane);
    const laneFile = runContextPath(lane);
    const remove = fsPromises.rm;
    let successor;
    let firstPublished;
    const unlock = spyOn(fsPromises, "rm").mockImplementation(async (file, options) => {
      if (file !== `${claimFile}.lock`) return remove(file, options);
      firstPublished = fs.existsSync(laneFile) ? JSON.parse(readFileSync(laneFile, "utf8")) : null;
      await remove(file, options);
      unlock.mockRestore();
      const handoff = await handoffRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, env: piClaimEnv("first") });
      assert.equal(handoff.status, "handoff_recorded", handoff.message);
      const started = await runPrStartup(lane, undefined, undefined, piClaimEnv("successor"));
      assert.equal(started.runContext?.runId, "pi-session-successor", started.nextAction);
      successor = { lane: readFileSync(laneFile, "utf8"), claim: readFileSync(claimFile, "utf8") };
    });
    try {
      const first = await runPrStartup(lane, undefined, undefined, piClaimEnv("first"));
      assert.equal(first.runnerClaim?.runId, "pi-session-first");
      assert.equal(firstPublished?.runId, first.runnerClaim.runId);
      assert.ok(firstPublished.lastHeartbeatAt);
      assert.equal(readFileSync(laneFile, "utf8"), successor.lane);
      assert.equal(readFileSync(claimFile, "utf8"), successor.claim);
    } finally {
      unlock.mockRestore();
    }
  });
});

for (const replacement of ["released", "reclaimed with the same id"]) {
  test(`Pi startup publishes before its acquisition is ${replacement}`, async () => {
    await withTempDir(async (tempDir) => {
      const lane = await initPrClaimWorktree(tempDir);
      const claimFile = runnerStatePath(lane);
      const lockPath = `${claimFile}.lock`;
      const opts = { repo: RUNNER_REPO, pr: 740, cwd: lane, runId: "pi-session-first" };
      let after;
      let published;
      const laneFile = runContextPath(lane);
      const remove = fsPromises.rm;
      const unlock = spyOn(fsPromises, "rm").mockImplementation(async (file, options) => {
        if (file !== lockPath) return remove(file, options);
        const { claimedAt } = JSON.parse(readFileSync(claimFile, "utf8")).activeRun;
        published = fs.existsSync(laneFile) ? readFileSync(laneFile, "utf8") : null;
        await remove(file, options);
        unlock.mockRestore();
        assert.equal((await releaseRunnerOwnership(opts)).status, "released");
        if (replacement !== "released") {
          assert.equal((await claimRunnerOwnership({ ...opts, now: claimedAt })).status, "claimed_new");
        }
        after = readFileSync(claimFile, "utf8");
      });
      try {
        const result = await runPrStartup(lane, undefined, undefined, piClaimEnv("first"));
        assert.equal(result.runnerClaim?.runId, opts.runId);
        assert.equal(JSON.parse(published)?.runId, opts.runId);
        assert.equal(readFileSync(laneFile, "utf8"), published);
        assert.equal(readFileSync(claimFile, "utf8"), after);
      } finally {
        unlock.mockRestore();
      }
    });
  });
}

test("--pr --claim with a corrupt runner state file fails closed with exit 1 and no started result", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: "old-run", cwd: tempDir });
    await writeFile(runnerStatePath(tempDir), "{not json", "utf8");
    const ghStub = await writeGhStubHelper(await mkdtemp(path.join(tempDir, "stub-")), [
      {
        assertArgs: ["pr", "view", "740"],
        stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: [], body: "" }),
      },
      viewerEntry,
    ], { matchMode: "claims" });
    const result = await runNode(["--pr", "740", "--claim"], { cwd: tempDir, env: { ...claimEnv(ghStub), DEVLOOPS_RUN_ID: "lane-run" } });
    assert.equal(result.code, 1);
    assert.equal(result.stdout.trim(), "");
  }, { prefix: "resolve-dev-loop-runner-claim-corrupt-" });
});

test("--pr --claim with no resolvable run id stops with needs_reconcile and writes no runner state", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    // asyncStartMode: allowed lets the detached start pass the async-context check without a run id.
    await writeFile(path.join(tempDir, ".devloops"), "version: 1\nworkflow:\n  asyncStartMode: allowed\n", "utf8");
    const parsed = await runPrStartup(tempDir, undefined);
    assert.equal(parsed.bundleKind, "needs_reconcile");
    assert.throws(() => readFileSync(runnerStatePath(tempDir), "utf8"), { code: "ENOENT" });
  }, { prefix: "resolve-dev-loop-runner-claim-norunid-" });
});

test("Pi main-checkout startup claims only identities ordinary writers can resolve", async () => {
  for (const [env, runId] of [
    [{ [NATIVE_PI_SESSION_MARKER]: "foreground" }, null],
    [{ DEVLOOPS_RUN_ID: "lane-740" }, "lane-740"],
    [piClaimEnv("child", "parent"), "pi-session-child"],
  ]) {
    await withTempDir(async (cwd) => {
      initPrClaimMain(cwd);
      await writeFile(path.join(cwd, ".devloops"), "version: 1\nworkflow:\n  asyncStartMode: allowed\n");
      const result = await runPrStartup(cwd, undefined, undefined, env);
      assert.throws(() => readFileSync(runContextPath(cwd)), { code: "ENOENT" });
      if (runId === null) {
        assert.match(result.nextAction, /loop ensure-worktree/);
        assert.equal(result.runnerClaim, undefined);
        assert.throws(() => readFileSync(runnerStatePath(cwd)), { code: "ENOENT" });
      } else {
        assert.deepEqual(result.runContext, { runId, minted: false, statePath: null });
        assert.equal(result.runnerClaim.runId, runId);
      }
    });
  }
});

test("a --pr start without --claim writes no runner state", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const parsed = await runPrStartup(tempDir, "lane-run", ["--pr", "740"]);
    assert.equal(parsed.runnerClaim, undefined);
    assert.throws(() => readFileSync(runnerStatePath(tempDir), "utf8"), { code: "ENOENT" });
  }, { prefix: "resolve-dev-loop-runner-claim-noflag-" });
});

for (const [session, refreshes] of [["A", true], ["B", false]]) {
  test(`Pi unlinked issue preview as ${session} ${refreshes ? "refreshes only its lane" : "preserves the other session's lane"}`, async () => {
    await withTempDir(async (cwd) => {
      const lane = await initPrClaimWorktree(cwd);
      const owner = await claimRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, runId: "pi-session-A" });
      const original = { runId: owner.runId, mintedAt: "2026-01-01T00:00:00Z", lastHeartbeatAt: "2026-01-01T00:01:00Z" };
      const file = writeRunContext({ runId: owner.runId, root: lane });
      await writeFile(file, JSON.stringify(original));
      const claimBefore = readFileSync(owner.filePath, "utf8");
      const stub = await writeGhStubHelper(await mkdtemp(path.join(cwd, "stub-")), [
        { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
        noLinkedPrGraphqlEntry(),
        { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
        { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
        viewerEntry,
        parentEntry(511),
      ], { matchMode: "claims" });
      const result = await runNode(["--issue", "511", "--no-reconcile"], { cwd: lane, env: {
        ...claimEnv(stub), DEVLOOPS_RUN_ID: undefined, [NATIVE_PI_SESSION_MARKER]: session,
      } });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).runnerClaim, undefined);
      assert.equal(readFileSync(owner.filePath, "utf8"), claimBefore);
      const after = readFileSync(file, "utf8");
      if (refreshes) {
        const { lastHeartbeatAt, ...rest } = JSON.parse(after);
        assert.ok(Date.parse(lastHeartbeatAt) > Date.parse(original.lastHeartbeatAt));
        assert.deepEqual(rest, { runId: original.runId, mintedAt: original.mintedAt });
      } else assert.equal(after, JSON.stringify(original));
    });
  });
}

test("Pi unlinked issue claims heartbeat only after accepting the lane id and path", async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const file = runContextPath(lane);
    const start = async (id) => {
      const stub = await writeGhStubHelper(await mkdtemp(path.join(cwd, "stub-")), [
        { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
        noLinkedPrGraphqlEntry(),
        { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
        { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
        viewerEntry,
        parentEntry(511),
      ], { matchMode: "claims" });
      const result = await runNode(["--issue", "511", "--claim", "--no-reconcile"], { cwd: lane, env: { ...claimEnv(stub), ...piClaimEnv("claimant"), DEVLOOPS_RUN_ID: id } });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const mintedAt = "2026-11-16T00:00:00Z";
    writeRunContext({ runId: "pi-session-claimant", root: lane, mintedAt });
    const accepted = await start("pi-session-claimant");
    assert.equal(accepted.runContext?.runId, "pi-session-claimant");
    const refreshed = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(refreshed.mintedAt, mintedAt);
    assert.ok(refreshed.lastHeartbeatAt);

    writeRunContext({ runId: "bad id", root: lane, mintedAt });
    const before = readFileSync(file, "utf8");
    const refused = await start("bad id");
    assert.match(refused.nextAction, /Invalid Pi run id/);
    assert.equal(readFileSync(file, "utf8"), before);

    // A non-regular entry must reach the path check without any path read. Simulate
    // the metadata instead of opening a real FIFO, which could hang the test.
    const actualLstat = fs.lstatSync;
    const lstat = spyOn(fs, "lstatSync").mockImplementation((target, options) => {
      const stat = actualLstat(target, options);
      if (target === file) Object.assign(stat, { isFile: () => false, isFIFO: () => true });
      return stat;
    });
    const actualRead = fs.readFileSync;
    let readIncompatible = false;
    const read = spyOn(fs, "readFileSync").mockImplementation((target, options) => {
      if (target === file) readIncompatible = true;
      return actualRead(target, options);
    });
    try {
      const incompatible = await start("pi-session-claimant");
      assert.match(incompatible.nextAction, /must be a regular file/);
      assert.equal(readIncompatible, false);
    } finally { read.mockRestore(); lstat.mockRestore(); }
    assert.throws(() => readFileSync(runnerStatePath(lane)), { code: "ENOENT" });

    const a = piClaimEnv("A");
    const incumbent = await runPrStartup(lane, undefined, undefined, a);
    const ownedFile = readFileSync(file, "utf8");
    const claimFile = runnerStatePath(lane);
    const ownedClaim = readFileSync(claimFile, "utf8");
    const conflict = await start("pi-session-B");
    assert.equal(conflict.reason, "active_run_exists");
    assert.match(conflict.nextAction, /#740.*Wait.*intended linked worktree/);
    assert.equal(conflict.runnerClaim, undefined);
    assert.equal(conflict.runContext, undefined);
    assert.equal(readFileSync(file, "utf8"), ownedFile);
    assert.equal(readFileSync(claimFile, "utf8"), ownedClaim);
    const reused = await start(incumbent.runnerClaim.runId);
    assert.deepEqual(reused.runContext, incumbent.runContext);
    assert.equal(reused.runnerClaim, undefined);
    assert.equal(readFileSync(claimFile, "utf8"), ownedClaim);
    const child = await ensureAsyncRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, requireExisting: true, env: piClaimEnv("child", "A") });
    assert.equal(child.status, "owner_confirmed");
    assert.equal(child.runId, incumbent.runnerClaim.runId);
    await releaseRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, runId: child.runId });
    const released = readFileSync(claimFile, "utf8");
    const successor = await start("pi-session-B");
    assert.equal(successor.runContext?.runId, "pi-session-B", successor.nextAction);
    assert.equal(successor.runnerClaim, undefined);
    assert.equal(readFileSync(claimFile, "utf8"), released);
    assert.deepEqual(readdirSync(path.dirname(claimFile)), [path.basename(claimFile)]);
  });
});

test("Pi --issue preview of a discovered open PR leaves a released owner and matching lane untouched", async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const env = piClaimEnv("claimant");
    const started = await runPrStartup(lane, undefined, ["--pr", "740", "--claim"], env);
    const { runId, statePath } = started.runContext;
    writeRunContext({ runId, root: lane, atomic: "replace" });
    const laneBefore = readFileSync(statePath, "utf8");
    const released = await releaseRunnerOwnership({ repo: RUNNER_REPO, pr: 740, cwd: lane, runId });
    assert.equal(released.status, "released");
    const before = readFileSync(released.filePath, "utf8");
    const preview = await runLinkedIssueStartup(lane, env, [], 740, { claim: false });
    assert.equal(preview.canonicalStateSummary.target.pr, 740);
    assert.equal(preview.runnerClaim, undefined);
    assert.equal(readFileSync(statePath, "utf8"), laneBefore);
    assert.equal(readFileSync(released.filePath, "utf8"), before);
  });
});

for (const source of ["--pr", "--input PR", "--input linked issue"]) test(`Pi ${source} startup heartbeats only its own lane, under the PR lock and without refreshing the runner claim`, async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const first = piClaimEnv("first");
    const other = piClaimEnv("other");
    const linkedIssue = source === "--input linked issue";
    const pr = source === "--pr" ? 740 : 92;
    const start = (env) => runPrStartup(lane, undefined, ["--pr", String(pr), "--claim"], env);
    const started = await start(first);
    const file = started.runContext.statePath;
    const claimFile = runnerStatePath(lane, pr);
    const claimBefore = readFileSync(claimFile, "utf8");
    // Fix the starting bytes so detecting a heartbeat does not depend on clock resolution.
    writeRunContext({ runId: started.runContext.runId, root: lane });
    const before = readFileSync(file, "utf8");
    const inputFor = (number, extra = {}) => ({
      currentState: {
        target: linkedIssue ? { kind: "issue", issue: 89, linkedPr: number } : { kind: "pr", pr: number },
        ownership: "copilot", nextActor: "copilot", status: "active", authorization: "authorized",
      },
      artifactState: "open", issueLinkageResolution: linkedIssue ? "resolved_linked_pr" : "not_applicable",
      loopState: linkedIssue ? "unresolved_feedback_present" : "pr_followup_start", ...extra,
    });
    const inputPath = await writeTempJson(cwd, "preview.json", inputFor(pr));
    const args = source === "--pr" ? ["--pr", String(pr), "--no-reconcile"] : ["--input", inputPath];
    const preview = (env) => runPrStartup(lane, undefined, args, env);
    if (source !== "--pr") {
      for (const [number, extra] of [[0, {}], ["92/other", {}], [pr, { intent: "review_pr" }], [pr, { intent: "inspect_state" }]]) {
        await writeTempJson(cwd, "preview.json", inputFor(number, extra));
        assert.equal((await preview(first)).runnerClaim, undefined);
        assert.equal(readFileSync(file, "utf8"), before);
        assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
      }
      await writeTempJson(cwd, "preview.json", inputFor(pr));
    }
    assert.equal((await preview(other)).runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal((await preview({ ...first, DEVLOOPS_OWNERSHIP_BYPASS: "1" })).runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), before);

    if (linkedIssue) {
      const opts = { repo: RUNNER_REPO, pr, cwd: lane, runId: started.runnerClaim.runId };
      const expired = JSON.parse(claimBefore);
      expired.activeRun.claimedAt = expired.activeRun.updatedAt = new Date(Date.now() - 60_000).toISOString();
      await writeFile(claimFile, JSON.stringify(expired));
      const expiredBytes = readFileSync(claimFile, "utf8");
      assert.equal((await preview({ ...first, DEVLOOPS_STALE_RUNNER_MAX_AGE_MS: "30000" })).runnerClaim, undefined);
      assert.equal(readFileSync(file, "utf8"), before, "expired matching owner must not heartbeat");
      assert.equal(readFileSync(claimFile, "utf8"), expiredBytes);
      await writeFile(claimFile, claimBefore);
      const signal = await recordExitSignalForRunner({ ...opts, now: JSON.parse(claimBefore).activeRun.claimedAt });
      assert.equal(signal.status, "exit_signal_recorded");
      const signaled = readFileSync(claimFile, "utf8");
      assert.equal((await preview(first)).runnerClaim, undefined);
      assert.equal(readFileSync(file, "utf8"), before, "matching owner with an exit signal must not heartbeat");
      assert.equal(readFileSync(claimFile, "utf8"), signaled);
      await writeFile(claimFile, claimBefore);
    }

    const realRename = fs.renameSync;
    let locked;
    let handingOff;
    let heartbeat;
    let claimDuringHeartbeat;
    const rename = spyOn(fs, "renameSync").mockImplementation((source, dest) => {
      if (dest !== file) return realRename(source, dest);
      locked = fs.existsSync(`${claimFile}.lock`);
      handingOff = handoffRunnerOwnership({ repo: RUNNER_REPO, pr, cwd: lane, env: first });
      realRename(source, dest);
      heartbeat = JSON.parse(readFileSync(file, "utf8"));
      claimDuringHeartbeat = readFileSync(claimFile, "utf8");
    });
    try {
      const previewResult = await preview(first);
      assert.equal(previewResult.runnerClaim, undefined);
      assert.equal(locked, true, previewResult.nextAction);
      const { lastHeartbeatAt, ...rest } = heartbeat;
      assert.ok(Date.parse(lastHeartbeatAt) > 0);
      assert.deepEqual(rest, JSON.parse(before));
      assert.equal(claimDuringHeartbeat, claimBefore);
    } finally { rename.mockRestore(); }
    assert.equal((await handingOff).status, "handoff_recorded");
    const successor = await start(other);
    const successorFile = readFileSync(file, "utf8");
    const successorClaim = readFileSync(claimFile, "utf8");
    assert.equal(successor.runnerClaim.runId, "pi-session-other");
    assert.equal((await preview(first)).runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), successorFile);
    assert.equal(readFileSync(claimFile, "utf8"), successorClaim);
  });
});

test("Pi UI review updates only its matching owner's lane heartbeat", async () => {
  await withTempDir(async (cwd) => {
    const lane = await initPrClaimWorktree(cwd);
    const first = piClaimEnv("first");
    const owner = { ...first, DEVLOOPS_RUN_ID: "pi-session-first" };
    const started = await runPrStartup(lane, undefined, undefined, first);
    const file = started.runContext.statePath;
    const claimFile = runnerStatePath(lane);
    const claimBefore = readFileSync(claimFile, "utf8");
    writeRunContext({ runId: owner.DEVLOOPS_RUN_ID, root: lane, mintedAt: "2026-01-01T00:00:00Z" });
    const before = readFileSync(file, "utf8");
    const preview = (flag, env) => runPrStartup(lane, undefined, ["--pr", "740", flag], env);
    for (const [flag, env] of [
      ["--ui-review", piClaimEnv("foreign")],
      ["--ui-review", { ...owner, DEVLOOPS_OWNERSHIP_BYPASS: "1" }],
      ["--review", owner],
    ]) {
      assert.equal((await preview(flag, env)).runnerClaim, undefined);
      assert.equal(readFileSync(file, "utf8"), before);
      assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    }
    assert.equal((await preview("--ui-review", owner)).runnerClaim, undefined);
    const { lastHeartbeatAt, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(Date.parse(lastHeartbeatAt) > 0);
    assert.deepEqual(rest, JSON.parse(before));
    assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    writeRunContext({ runId: "pi-session-foreign", root: lane });
    const mismatched = readFileSync(file, "utf8");
    assert.equal((await preview("--ui-review", owner)).runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), mismatched);
    assert.equal(readFileSync(claimFile, "utf8"), claimBefore);
    await releaseRunnerOwnership({ repo: RUNNER_REPO, pr: 740, runId: owner.DEVLOOPS_RUN_ID, cwd: lane });
    const released = readFileSync(claimFile, "utf8");
    writeFileSync(file, before);
    assert.equal((await preview("--ui-review", owner)).runnerClaim, undefined);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(readFileSync(claimFile, "utf8"), released);
  });
});

test("--issue --claim writes no runner state", async () => {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    const ghStub = await writeGhStubHelper(tempDir, [
      { assertArgs: ["issue", "view", "511", "state"], stdout: JSON.stringify({ state: "OPEN" }) },
      noLinkedPrGraphqlEntry(),
      { assertArgs: ["api", "graphql", "number=511", ".data.repository.issueOrPullRequest"], stdout: JSON.stringify(grilledFacts()) },
      { assertArgs: ["issue", "view", "511", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
      viewerEntry,
      parentEntry(511),
    ], { matchMode: "claims" });
    const result = await runNode(["--issue", "511", "--claim"], { cwd: tempDir, env: claimEnv(ghStub) });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).runnerClaim, undefined);
    assert.equal(readdirSync(tempDir).includes(".pi") && readdirSync(path.join(tempDir, ".pi")).includes("runner-coordination"), false);
  }, { prefix: "resolve-dev-loop-runner-claim-issue-" });
});

// Issue 3380: `loop startup` claims a started lane on the board, best effort. A simulated board
// (boardRunChild) answers every Projects call, so each test reads the calls and the final Status.
const BOARD_DEVLOOPS = "version: 1\ntracker:\n  board:\n    number: 7\n";
const ownedIssueEntries = (facts = {}) => [
  noLinkedPrGraphqlEntry(),
  grillGraphqlEntry(facts),
  { assertArgs: ["issue", "view", "735", "assignees"], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) },
  viewerEntry,
  parentEntry(735),
];
const ownedPrEntries = (closing = []) => [
  { assertArgs: ["pr", "view", "740"], stdout: JSON.stringify({ author: { login: "copilot-swe-agent" }, state: "OPEN", mergedAt: null, assignees: [{ login: "test-viewer" }], closingIssuesReferences: closing, body: "" }) },
  viewerEntry,
  ...closing.flatMap(({ number }) => [{ assertArgs: ["issue", "view", String(number)], stdout: JSON.stringify({ assignees: [{ login: "test-viewer" }] }) }, parentEntry(number)]),
];
// Runs `loop startup` in tempDir against the simulated board; `emittedAt` is the call count when the bundle was written.
async function runBoardLane(tempDir, argv, { entries, board = new Map(), failOn = null, env = {}, log = [], overrideAdd = null }) {
  const stub = await writeGhStubHelper(await mkdtemp(path.join(tempDir, "stub-")), entries, { matchMode: "claims" });
  const stdout = captureStream();
  const stderr = captureStream();
  let emittedAt = null;
  const write = stdout.write;
  stdout.write = (chunk) => { emittedAt ??= log.length; write(chunk); };
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    const adapter = createPiAdapter({ cwd: tempDir, env: { ...stub.env, ...resolverTestEnv({ DEVLOOPS_OWNERSHIP_BYPASS: undefined, ...env }) } });
    const board0 = boardRunChild({ board, log, failOn, repo: "mfittko/dev-loops" });
    // `overrideAdd` replaces the answer of the add mutation: a never-settling promise or a canned child result.
    const runChild = overrideAdd === null ? board0 : (command, args, childEnv, stdinText, opts) => (args.some((arg) => arg.includes("addProjectV2ItemById")) ? overrideAdd(opts) : board0(command, args));
    await runCli(argv, { stdout, stderr, adapter, runChild });
    return { code: process.exitCode ?? 0, parsed: JSON.parse(stdout.get()), stderr: stderr.get(), emittedAt, log, board };
  } finally {
    process.exitCode = previousExitCode;
  }
}
async function withBoardRepo(fn, { devloops = BOARD_DEVLOOPS } = {}) {
  await withTempDir(async (tempDir) => {
    await initRepoWithOrigin(tempDir);
    if (devloops) await writeFile(path.join(tempDir, ".devloops"), devloops, "utf8");
    await fn(tempDir);
  }, { prefix: "resolve-dev-loop-board-claim-" });
}
const countKind = (log, kind) => log.filter((entry) => entry.kind === kind).length;
const CLAIM_KINDS = ["projectItems(", "addProjectV2ItemById", "updateProjectV2ItemFieldValue"];
const claimCalls = (log) => log.filter((entry) => CLAIM_KINDS.includes(entry.kind));

for (const [label, initial, lookups, adds] of [
  ["missing", undefined, 1, 1],
  ["in Backlog", "Backlog", 2, 0],
  ["in Next Up", "Next Up", 2, 0],
  ["On hold", "On hold", 2, 0],
  // The add path sets the Status of a card that has none (issue 3380 slice queue), so no second lookup runs.
  ["with no Status", null, 1, 0],
  ["already In Progress", "In Progress", 1, 0],
]) {
  test(`3380: a started issue lane puts a card ${label} in In Progress, calling the add path once and the move path at most once`, async () => {
    await withBoardRepo(async (tempDir) => {
      const board = new Map(initial === undefined ? [] : [[735, initial]]);
      const lane = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), board });
      assert.equal(lane.code, 0, lane.stderr);
      assert.equal(lane.stderr, "");
      assert.equal(board.get(735), "In Progress");
      assert.equal(countKind(lane.log, "projectItems("), lookups);
      assert.equal(countKind(lane.log, "addProjectV2ItemById"), adds);
      assert.equal(countKind(lane.log, "updateProjectV2ItemFieldValue"), initial === "In Progress" ? 0 : 1);
      // No whole-board listing before the bundle; the startup reconcile lists the board once, after it.
      assert.equal(lane.log.slice(0, lane.emittedAt).some((entry) => entry.kind === "items(first:100"), false);
      assert.equal(countKind(lane.log, "items(first:100"), 1);
    });
  });
}

test("3380: a started PR lane claims its closing issue, or the PR when it closes none, with or without --claim", async () => {
  await withBoardRepo(async (tempDir) => {
    const closing = await runBoardLane(tempDir, ["--pr", "740"], { entries: ownedPrEntries([{ number: 41 }]), board: new Map([[41, "Backlog"]]) });
    assert.equal(closing.board.get(41), "In Progress");
    assert.equal(closing.board.has(740), false);
    const bare = await runBoardLane(tempDir, ["--pr", "740", "--claim"], { entries: ownedPrEntries() });
    assert.equal(bare.board.get(740), "In Progress");
  });
});

for (const [label, failOn, initial] of [["an add", "addProjectV2ItemById", undefined], ["a move", "updateProjectV2ItemFieldValue", "Backlog"]]) {
  test(`3380: ${label} failure at startup writes one stderr line and leaves the bundle, exit code and next action unchanged`, async () => {
    await withBoardRepo(async (tempDir) => {
      const reachable = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), board: new Map(initial ? [[735, initial]] : []) });
      const failed = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), board: new Map(initial ? [[735, initial]] : []), failOn });
      assert.equal(failed.code, 0);
      assert.deepEqual(failed.parsed, reachable.parsed);
      assert.equal(failed.parsed.nextAction, reachable.parsed.nextAction);
      assert.match(failed.stderr, /^loop startup: board claim for item 735 failed: .*gh: simulated board failure\n$/);
      assert.equal(failed.board.get(735), initial);
    });
  });

  test(`3380: after ${label} failure at startup, the next startup of the same lane repairs the card with no record kept`, async () => {
    await withBoardRepo(async (tempDir) => {
      const board = new Map(initial ? [[735, initial]] : []);
      await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), board, failOn });
      assert.notEqual(board.get(735), "In Progress");
      const repaired = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), board });
      assert.equal(repaired.stderr, "");
      assert.equal(board.get(735), "In Progress");
      assert.deepEqual(readdirSync(tempDir).filter((name) => !name.startsWith("stub-")).sort(), [".devloops", ".git"]);
    });
  });
}

test("3380: a multi-line gh error or a non-JSON gh answer at startup still writes one stderr line and leaves the bundle unchanged", async () => {
  await withBoardRepo(async (tempDir) => {
    const reachable = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries() });
    for (const [overrideAdd, expected] of [
      [async () => ({ code: 1, stdout: "", stderr: "gh: first line\n  second line\n" }), /first line second line/],
      [async () => ({ code: 0, stdout: "not json", stderr: "" }), /failed: [^\n]+\n$/],
    ]) {
      const failed = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), overrideAdd });
      assert.equal(failed.code, 0);
      assert.deepEqual(failed.parsed, reachable.parsed);
      assert.match(failed.stderr, /^loop startup: board claim for item 735 failed: [^\n]+\n$/);
      assert.match(failed.stderr, expected);
    }
  });
});

test("3380: a hung gh board claim times out at the startup budget, writes one stderr line and leaves the bundle unchanged", async () => {
  await withBoardRepo(async (tempDir) => {
    const reachable = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries() });
    // Shrink only the startup budget timer so the test does not wait the real 20 s.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 20000 ? 20 : ms, ...rest);
    try {
      const hung = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), overrideAdd: () => new Promise(() => {}) });
      assert.equal(hung.code, 0);
      assert.deepEqual(hung.parsed, reachable.parsed);
      assert.equal(hung.parsed.nextAction, reachable.parsed.nextAction);
      assert.match(hung.stderr, /^loop startup: board claim for item 735 failed: [^\n]+\n$/);
      assert.match(hung.stderr, /no answer within 20000 ms/);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });
});

test("3380: a board claim whose first call answers just before the budget starts no add or move call after the deadline", async () => {
  await withBoardRepo(async (tempDir) => {
    const log = [];
    const realNow = Date.now;
    // The clock jumps past the 20 s budget once the item lookup has answered.
    Date.now = () => realNow() + (countKind(log, "projectItems(") >= 1 ? 25000 : 0);
    try {
      const late = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), log });
      assert.equal(late.code, 0);
      assert.equal(countKind(log, "addProjectV2ItemById"), 0);
      assert.equal(countKind(log, "updateProjectV2ItemFieldValue"), 0);
      assert.equal(late.board.has(735), false);
      assert.match(late.stderr, /^loop startup: board claim for item 735 failed: [^\n]*deadline[^\n]*\n$/);
    } finally {
      Date.now = realNow;
    }
  });
});

test("3380: the board claim passes a backoff sleep that refuses every backoff retry", async () => {
  await withBoardRepo(async (tempDir) => {
    let sleepOutcome = null;
    const overrideAdd = async (opts) => {
      sleepOutcome = await opts.sleep(30000).then(() => "resolved", (error) => error.message);
      return { code: 0, stdout: "{}", stderr: "" };
    };
    await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries(), overrideAdd });
    assert.match(sleepOutcome, /deadline/);
    assert.match(sleepOutcome, /rate limit or transport failure/);
  });
});

test("3380: no board claim runs for a review route, a grill stop, a strategy outside the ownership gate, --no-reconcile or the ownership bypass", async () => {
  await withBoardRepo(async (tempDir) => {
    const cases = [
      ["review route", ["--pr", "740", "--review"], { entries: ownedPrEntries() }],
      ["ui_review", ["--pr", "740", "--ui-review"], { entries: ownedPrEntries() }],
      ["grill stop", ["--issue", "735"], { entries: ownedIssueEntries({ comments: [] }) }],
      ["--no-reconcile", ["--issue", "735", "--no-reconcile"], { entries: ownedIssueEntries() }],
      ["ownership bypass", ["--issue", "735"], { entries: ownedIssueEntries(), env: { DEVLOOPS_OWNERSHIP_BYPASS: "1" } }],
    ];
    for (const [label, argv, options] of cases) {
      const lane = await runBoardLane(tempDir, argv, options);
      assert.deepEqual(claimCalls(lane.log), [], label);
      assert.equal(lane.board.size, 0, label);
      assert.equal(lane.stderr, "", label);
    }
    // wait_watch is the other strategy the ownership gate leaves out (ADR 0042).
    assert.equal(ownershipGateAppliesToStrategy("wait_watch"), false);
    assert.equal(ownershipGateAppliesToStrategy("ui_review"), false);
  });
});

test("3380: a repo with no board configured is never blocked by the board claim", async () => {
  await withBoardRepo(async (tempDir) => {
    const lane = await runBoardLane(tempDir, ["--issue", "735"], { entries: ownedIssueEntries() });
    assert.equal(lane.code, 0);
    assert.equal(lane.parsed.selectedStrategy, "local_implementation");
    assert.deepEqual(lane.log, []);
    assert.equal(lane.stderr, "");
  }, { devloops: null });
});
