import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildDevLoopHandoffEnvelope, CANONICAL_SPEC_SOURCE } from "@dev-loops/core/loop/handoff-envelope";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { buildCoordinatorWorkOrder } from "@dev-loops/core/loop/coordinator-work-order";
import { REFINEMENT_ARTIFACT_SPEC_SOURCE } from "@dev-loops/core/loop/pr-gate-coordination";
import { buildPlanFilePromotionMarker } from "@dev-loops/core/loop/plan-file-promote-contract";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";
import { loadRefinementArtifact } from "../../scripts/loop/detect-pr-gate-coordination-state.mjs";
import { DEFAULT_TEST_PR_BODY, initGitFixture, resolverTestEnv, runGitFixture, runNode, writeGhStub } from "../_helpers.mjs";

const root = path.resolve(".");
const cli = path.join(root, "cli/index.mjs");
const builder = path.join(root, "scripts/loop/build-handoff-envelope.mjs");
const emitter = path.join(root, "scripts/loop/emit-coordinator-work-order.mjs");
const puller = path.join(root, "scripts/github/pull-work-order.mjs");
const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();

async function fixture(fn, { directory = "tmp/worktrees/dev-loops/issue-2588", prChanges = {} } = {}) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "pr-worktree-binding-")));
  const main = path.join(temp, "main");
  await mkdir(main);
  initGitFixture(main, { branch: "main", remote: "https://github.com/o/r.git" });
  const checkout = path.join(main, directory);
  runGitFixture(main, ["worktree", "add", "-q", "-b", "issue-2588", checkout]);
  const pr = {
    number: 2848, state: "OPEN", isDraft: true, mergedAt: null,
    headRefName: "issue-2588", headRefOid: runGitFixture(main, ["rev-parse", "HEAD"]),
    headRepository: { name: "r" }, headRepositoryOwner: { login: "o" },
    url: "https://github.com/o/r/pull/2848", author: { login: "mfittko" },
    assignees: [{ login: "mfittko" }], closingIssuesReferences: [], body: DEFAULT_TEST_PR_BODY,
    ...prChanges,
  };
  const bin = path.join(temp, "bin");
  await mkdir(bin);
  const stub = await writeGhStub(bin, [{ stdout: JSON.stringify(pr) }], { repeatLastOnOverflow: true });
  const env = { ...stub.env, ...resolverTestEnv() };
  const input = path.join(temp, "startup.json");
  const startup = await runNode(cli, ["loop", "startup", "--pr", "2848", "--no-reconcile"], { cwd: checkout, env });
  assert.equal(startup.code, 0, startup.stderr);
  const resolved = JSON.parse(startup.stdout);
  assert.equal(resolved.selectedStrategy, "external_pr_followup");
  if (pr.isDraft) assert.equal(resolved.draftStart.reviewGate, "draft_gate");
  await writeFile(input, startup.stdout);
  const build = (extra = {}) => runNode(builder, ["--input", input, "--repo", "o/r"], { cwd: main, env, ...extra });
  const emit = (harness = "codex", extra = {}) => runNode(emitter, ["--input", input, "--repo", "o/r", "--harness", harness, "--entry", "direct"], { cwd: main, env, ...extra });
  const changePr = async (changes) => writeFile(stub.sequencePath, JSON.stringify([{ stdout: JSON.stringify({ ...pr, ...changes }) }]));
  try {
    await fn({ temp, main, checkout, input, env, pr, resolved, build, emit, changePr, bin, stub });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

test("real startup, envelope, MAIN emission and CLI pull preserve the PR route for every harness", async () => {
  await fixture(async (f) => {
    const result = await f.build();
    assert.equal(result.code, 0, result.stderr);
    const envelope = JSON.parse(result.stdout);
    const settings = (await loadDevLoopConfigStrict({ repoRoot: f.main })).config;
    const expected = buildDevLoopHandoffEnvelope(f.resolved, settings, {}, { repoSlug: "o/r", repoRoot: f.main });
    assert.equal(envelope.cwd, f.checkout);
    assert.deepEqual(envelope.target, { kind: "pr", repo: "o/r", pr: 2848 });
    assert.equal(envelope.nextAction, f.resolved.bundle.nextAction);
    assert.match(envelope.nextAction, /existing draft: a valid start target/);
    assert.match(envelope.nextAction, /gate-coordination --repo o\/r --pr 2848/);
    assert.deepEqual(envelope.stopRules, expected.stopRules);
    assert.deepEqual(envelope.requiredReads, expected.requiredReads);
    const authority = await loadRefinementArtifact({ repo: "o/r", prData: f.pr, prDraft: true });
    assert.equal(authority.status, "present");
    assert.equal(authority.specSource, REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY);
    assert.equal(authority.finding, null);
    assert.deepEqual(authority.acItems, ["covered by the test"]);
    assert.deepEqual(authority.dodItems, ["tests pass"]);
    assert.equal(envelope.specSource, CANONICAL_SPEC_SOURCE.PR_BODY);
    const { derivedAt } = envelope.gateState;
    assert.ok(!Number.isNaN(Date.parse(derivedAt)));
    const expectedHandoff = buildCoordinatorWorkOrder({ envelope }).workOrder.handoff;
    for (const harness of ["pi", "claude", "codex"]) {
      const emission = await f.emit(harness);
      assert.equal(emission.code, 0, emission.stderr);
      const out = JSON.parse(emission.stdout);
      const plan = JSON.parse(await readFile(out.planPath, "utf8"));
      // The context pins each handoff read (ADR 2482), so the reads compare by path.
      const { requiredReads: pinnedReads, ...handoff } = plan.workOrder.handoff;
      const { requiredReads: expectedReads, ...expectedRest } = expectedHandoff;
      assert.deepEqual(handoff, expectedRest);
      assert.deepEqual(pinnedReads.map((read) => read.path), expectedReads);
      if (harness === "codex") {
        assert.deepEqual(plan.workOrder.codexBootstrap.cwd, { processCwd: f.main, repositoryRoot: f.main, branch: "main" });
        for (const contract of plan.workOrder.codexBootstrap.contracts) {
          assert.equal(contract.digest, createHash("sha256").update(await readFile(contract.absolutePath)).digest("hex"));
        }
      } else assert.equal(Object.hasOwn(plan.workOrder, "codexBootstrap"), false);
      const pulled = await runNode(puller, [out.executionIdentity], { cwd: f.main, env: f.env });
      assert.equal(pulled.code, 0, pulled.stderr);
      assert.equal(pulled.stdout, await readFile(path.join(path.dirname(out.planPath), `order-${out.executionIdentity}.md`), "utf8"));
      const threeFlag = await runNode(puller, ["--ref", out.workOrderRef, "--digest", `sha256:${"0".repeat(64)}`, "--execution", out.executionIdentity], { cwd: f.main, env: f.env });
      assert.equal(threeFlag.code, 2);
    }
    assert.equal(existsSync(path.join(f.main, "tmp/worktrees/dev-loops/pr-2848")), false);
    assert.deepEqual(JSON.parse(await readFile(f.input, "utf8")), f.resolved);
  });
}, 30000);

test("single live closing issue binds startup and every harness emission to the issue unit", async () => {
  await fixture(async (f) => {
    assert.equal(f.resolved.canonicalStateSummary.target.issue, 3144);
    for (const harness of ["pi", "claude", "codex"]) {
      const emission = await f.emit(harness);
      assert.equal(emission.code, 0, emission.stderr);
      const out = JSON.parse(emission.stdout);
      const { workOrder } = JSON.parse(await readFile(out.planPath, "utf8"));
      assert.deepEqual(workOrder.target, { kind: "pr", repo: "o/r", pr: 2848, issue: 3144 });
      assert.equal(workOrder.handoff.target.issue, 3144);
    }
  }, { prChanges: { closingIssuesReferences: [{ number: 3144 }] } });
}, 30000);

const SLICE_ISSUE_BODY = "## AC / DoD matrix\n\n| Criterion outcome | Required completion evidence |\n|---|---|\n| the feature works end to end | a focused test proves the feature works |\n\n## Non-goals\n\n- None.\n";

test("a Refs slice-line PR with an empty closing list binds the slice issue at startup, emission and successor resume", async () => {
  await fixture(async (f) => {
    assert.equal(f.resolved.canonicalStateSummary.target.issue, 3144);
    for (const harness of ["pi", "claude", "codex"]) {
      const emission = await f.emit(harness);
      assert.equal(emission.code, 0, emission.stderr);
      const { workOrder } = JSON.parse(await readFile(JSON.parse(emission.stdout).planPath, "utf8"));
      assert.deepEqual(workOrder.target, { kind: "pr", repo: "o/r", pr: 2848, issue: 3144 });
      assert.equal(workOrder.handoff.target.issue, 3144);
    }
    const successor = await runNode(cli, ["loop", "startup", "--pr", "2848", "--no-reconcile"], { cwd: f.checkout, env: f.env });
    assert.equal(successor.code, 0, successor.stderr);
    assert.equal(JSON.parse(successor.stdout).canonicalStateSummary.target.issue, 3144);
    const authority = await loadRefinementArtifact({ repo: "o/r", prData: f.pr, prDraft: true },
      { runChild: async () => ({ code: 0, stdout: `${JSON.stringify({ body: SLICE_ISSUE_BODY })}\n`, stderr: "" }) });
    assert.equal(authority.linkedIssue, 3144);
    assert.equal(authority.specSource, "linked_issue");
  }, { prChanges: { body: "Refs #3144 [slice: s1]", closingIssuesReferences: [] } });
}, 30000);

test("a slice line changed to another issue or removed after startup refuses emission instead of retargeting", async () => {
  await fixture(async (f) => {
    for (const body of ["Refs #900 [slice: s1]", DEFAULT_TEST_PR_BODY]) {
      await f.changePr({ body });
      const emission = await f.emit();
      assert.notEqual(emission.code, 0);
      assert.match(emission.stdout + emission.stderr, /closing issue changed since startup.*#3144/);
    }
  }, { prChanges: { body: "Refs #3144 [slice: s1]", closingIssuesReferences: [] } });
}, 30000);

test("an issue linked after a null startup record refuses emission, even when assigned to someone else", async () => {
  await fixture(async (f) => {
    assert.equal(f.resolved.canonicalStateSummary.target.issue, null);
    await f.changePr({ closingIssuesReferences: [{ number: 900, assignees: [{ login: "foreign-dev" }] }] });
    const emission = await f.emit();
    assert.notEqual(emission.code, 0);
    assert.match(emission.stdout + emission.stderr, /closing issue changed since startup.*recorded no issue.*#900/);
  });
}, 30000);

test("a recorded closing issue that changes or disappears between startup and emission refuses instead of retargeting", async () => {
  await fixture(async (f) => {
    for (const changed of [[{ number: 900 }], []]) {
      await f.changePr({ closingIssuesReferences: changed });
      const emission = await f.emit();
      assert.notEqual(emission.code, 0);
      assert.match(emission.stdout + emission.stderr, /closing issue changed since startup.*#3144/);
    }
  }, { prChanges: { closingIssuesReferences: [{ number: 3144 }] } });
}, 30000);

test("multiple live closing issues refuse emission with deterministic candidates", async () => {
  await fixture(async (f) => {
    await f.changePr({ closingIssuesReferences: [{ number: 42 }, { number: 7 }, { number: 42 }] });
    const emission = await f.emit();
    assert.notEqual(emission.code, 0);
    assert.equal(JSON.parse(emission.stdout).ok, false);
    assert.match(emission.stdout + emission.stderr, /multiple closing issues.*#7, #42/);
    assert.equal(JSON.parse(emission.stderr).recovery, "dev-loops loop startup --issue 7");
  });
});

test("a recorded closing issue still emits when the live PR also closes a secondary issue", async () => {
  await fixture(async (f) => {
    await f.changePr({ closingIssuesReferences: [{ number: 3144 }, { number: 3145 }] });
    const emission = await f.emit();
    assert.equal(emission.code, 0, emission.stderr);
  }, { prChanges: { closingIssuesReferences: [{ number: 3144 }] } });
}, 30000);

test("a recorded closing issue absent from several live closing issues refuses with recovery", async () => {
  await fixture(async (f) => {
    await f.changePr({ closingIssuesReferences: [{ number: 3144 }, { number: 3145 }] });
    const emission = await f.emit();
    assert.notEqual(emission.code, 0);
    assert.equal(JSON.parse(emission.stderr).recovery, "dev-loops loop startup --issue 3144");
  }, { prChanges: { closingIssuesReferences: [{ number: 3146 }] } });
}, 30000);

const FOREIGN_REPO = { name: "other", owner: { login: "x" } };
for (const [label, closes, issue] of [
  ["a foreign-only PR binds no issue", [{ number: 3144, repository: FOREIGN_REPO }], undefined],
  ["a local plus a foreign reference binds the local issue", [{ number: 3144, repository: { name: "r", owner: { login: "o" } } }, { number: 7, repository: FOREIGN_REPO }], 3144],
]) test(`cross-repository closing references at startup and emission: ${label}`, async () => {
  await fixture(async (f) => {
    assert.equal(f.resolved.canonicalStateSummary.target.issue, issue ?? null);
    const emission = await f.emit();
    assert.equal(emission.code, 0, emission.stderr);
    const { workOrder } = JSON.parse(await readFile(JSON.parse(emission.stdout).planPath, "utf8"));
    assert.deepEqual(workOrder.target, { kind: "pr", repo: "o/r", pr: 2848, ...(issue ? { issue } : {}) });
    if (!issue) assert.equal(workOrder.handoff.specSource, CANONICAL_SPEC_SOURCE.PR_BODY);
  }, { prChanges: { closingIssuesReferences: closes } });
}, 30000);

for (const [state, changes] of [["closed", { state: "CLOSED" }], ["merged", { state: "MERGED", mergedAt: "2026-11-01T00:00:00Z" }]]) {
  test(`build-handoff-envelope refuses with pr_not_open when the PR is ${state} after startup`, async () => {
    await fixture(async (f) => {
      await f.changePr(changes);
      const built = await f.build();
      assert.equal(built.code, 1);
      const refusal = JSON.parse(built.stderr);
      assert.match(refusal.error, new RegExp(`^pr_not_open: PR #2848 is ${state}`));
      assert.equal(refusal.reason, "pr_not_open");
      assert.deepEqual(refusal.detail, { state });
      assert.equal(refusal.recovery, "operator: reopen the PR or start a new target");
    });
  }, 30000);
}

for (const strategy of ["ui_review", " ui_review "]) for (const state of ["first review", "detached resume"]) {
  test(`UI-review startup-to-envelope preserves provisioning for ${state}${strategy === "ui_review" ? "" : " with padded strategy"}`, async () => {
    await fixture(async (f) => {
      if (state === "first review") runGitFixture(f.main, ["worktree", "remove", "--force", f.checkout]);
      else runGitFixture(f.checkout, ["checkout", "-q", "--detach", f.pr.headRefOid]);
      const registrations = runGitFixture(f.main, ["worktree", "list", "--porcelain"]);
      const startup = await runNode(cli, ["loop", "startup", "--pr", "2848", "--ui-review", "--no-reconcile"], { cwd: f.main, env: f.env });
      assert.equal(startup.code, 0, startup.stderr);
      const resolved = JSON.parse(startup.stdout);
      assert.equal(resolved.selectedStrategy, "ui_review");
      assert.equal(resolved.bundle.selectedStrategy, "ui_review");
      resolved.bundle.selectedStrategy = strategy;
      await writeFile(f.input, JSON.stringify(resolved));
      const built = await f.build();
      assert.equal(built.code, 0, built.stderr);
      const envelope = JSON.parse(built.stdout);
      const settings = (await loadDevLoopConfigStrict({ repoRoot: f.main })).config;
      const expected = buildDevLoopHandoffEnvelope(resolved, settings, {}, { repoSlug: "o/r", repoRoot: f.main });
      assert.equal(envelope.cwd, f.checkout);
      assert.deepEqual(envelope.target, { kind: "pr", repo: "o/r", pr: 2848 });
      assert.equal(envelope.nextAction, resolved.bundle.nextAction);
      assert.deepEqual(envelope.requiredReads, expected.requiredReads);
      assert.deepEqual(envelope.stopRules, expected.stopRules);
      assert.deepEqual(envelope.acceptance, expected.acceptance);
      assert.equal(envelope.worktreeRequired, true);
      assert.equal(runGitFixture(f.main, ["worktree", "list", "--porcelain"]), registrations);
      assert.equal(existsSync(f.checkout), state === "detached resume");
      if (state === "detached resume") assert.equal(runGitFixture(f.checkout, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
      assert.deepEqual(JSON.parse(await readFile(f.input, "utf8")), resolved);
    }, { directory: "tmp/worktrees/dev-loops/pr-2848" });
  });
}

test("ready issue-less startup derives validated body authority and emits on every harness", async () => {
  await fixture(async (f) => {
    const authority = await loadRefinementArtifact({ repo: "o/r", prData: f.pr,
      prDraft: false, prClosed: false, prMerged: false });
    assert.equal(authority.status, "unknown");
    assert.equal(authority.finding, null);
    assert.equal(authority.prBodySpecValid, true);
    assert.match(authority.reason, /enforcement applies only to draft PRs.*pr_body, valid/);
    assert.equal(authority._onlyEnforcedWhenDraft, false);
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    assert.equal(JSON.parse(built.stdout).specSource, CANONICAL_SPEC_SOURCE.PR_BODY);
    for (const harness of ["pi", "claude", "codex"]) {
      const emitted = await f.emit(harness);
      assert.equal(emitted.code, 0, emitted.stderr);
      const plan = JSON.parse(await readFile(JSON.parse(emitted.stdout).planPath, "utf8"));
      assert.equal(plan.workOrder.handoff.specSource, CANONICAL_SPEC_SOURCE.PR_BODY);
    }
    assert.deepEqual(JSON.parse(await readFile(f.input, "utf8")), f.resolved);
  }, { prChanges: { isDraft: false } });
}, 30000);

for (const [label, changes, status, source] of [
  ["invalid live body", { body: "No formal scope." }, "missing", REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY],
  ["invalid ready body", { isDraft: false, body: "No formal scope." }, "unknown", REFINEMENT_ARTIFACT_SPEC_SOURCE.PR_BODY],
  ["ready promoted plan", { isDraft: false, body: `${buildPlanFilePromotionMarker("docs/plans/unit.md")}\n\n${DEFAULT_TEST_PR_BODY}` }, "unknown", REFINEMENT_ARTIFACT_SPEC_SOURCE.PLAN_FILE],
  ["ready linked issue", { isDraft: false, closingIssuesReferences: [{ number: 900 }] }, "unknown", REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE],
  ["promoted plan", { body: `${buildPlanFilePromotionMarker("docs/plans/unit.md")}\n\n${DEFAULT_TEST_PR_BODY}` }, "present", REFINEMENT_ARTIFACT_SPEC_SOURCE.PLAN_FILE],
  ["linked issue", { closingIssuesReferences: [{ number: 900 }] }, "missing", REFINEMENT_ARTIFACT_SPEC_SOURCE.LINKED_ISSUE],
]) test(`${label} cannot acquire PR-body authority from the startup snapshot`, async () => {
  await fixture(async (f) => {
    await f.changePr(changes);
    const live = { ...f.pr, ...changes };
    const authority = await loadRefinementArtifact({ repo: "o/r", prData: live,
      prDraft: live.isDraft, prClosed: false, prMerged: false }, { env: f.env });
    assert.equal(authority.status, status);
    assert.equal(authority.specSource, source);
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(built.stdout);
    assert.equal(Object.hasOwn(envelope, "specSource"), false);
    if (label === "invalid ready body") {
      assert.equal(authority.prBodySpecValid, false);
      assert.equal(authority.finding, null);
      const emitted = await f.emit();
      assert.notEqual(emitted.code, 0);
      assert.match(emitted.stderr, /coordinator target names no issue number/);
    }
    assert.equal(envelope.cwd, f.checkout);
    assert.deepEqual(envelope.target, { kind: "pr", repo: "o/r", pr: 2848,
      ...(changes.closingIssuesReferences ? { issue: 900 } : {}) });
    assert.equal(envelope.nextAction, f.resolved.bundle.nextAction);
    assert.deepEqual(JSON.parse(await readFile(f.input, "utf8")), f.resolved);
    // Startup records the same closing issue, so only the authority source varies.
  }, { prChanges: changes.closingIssuesReferences ? { closingIssuesReferences: changes.closingIssuesReferences } : {} });
});

for (const location of ["top", "bundle"]) test(`already bound ${location} authority keeps its precedence`, async () => {
  await fixture(async (f) => {
    const resolved = structuredClone(f.resolved);
    const authority = location === "top" ? resolved : resolved.bundle;
    authority.canonicalSpecSource = CANONICAL_SPEC_SOURCE.PHASE_DOC;
    if (location === "top") resolved.bundle.canonicalSpecSource = CANONICAL_SPEC_SOURCE.PR_BODY;
    await writeFile(f.input, JSON.stringify(resolved));
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    assert.equal(JSON.parse(built.stdout).specSource, CANONICAL_SPEC_SOURCE.PHASE_DOC);
  });
});

for (const directory of ["tmp/worktrees/dev-loops/pr-2848", "../outside-prefix"]) {
  test(`registered PR checkout ${directory} is admitted without a naming convention`, async () => {
    await fixture(async (f) => {
      const result = await f.build();
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).cwd, f.checkout);
    }, { directory });
  });
}

test("local committed delivery ahead of the PR and ambient directory overrides do not change binding", async () => {
  await fixture(async (f) => {
    runGitFixture(f.checkout, ["commit", "-q", "--allow-empty", "-m", "local delivery"]);
    const foreign = path.join(f.temp, "foreign");
    await mkdir(foreign);
    initGitFixture(foreign, { branch: "issue-2588", remote: "https://github.com/foreign/r.git" });
    const result = await f.build({ env: { ...f.env, GIT_DIR: path.join(foreign, ".git"), GIT_WORK_TREE: foreign } });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).cwd, f.checkout);
    assert.notEqual(runGitFixture(f.checkout, ["rev-parse", "HEAD"]), f.pr.headRefOid);
  });
});

async function refused(f, refusal, label = refusal) {
  const result = await f.emit();
  assert.equal(result.code, 1, `${label}: ${result.stdout}`);
  assert.equal(JSON.parse(result.stdout).refusal, refusal, `${label}: ${result.stderr}`);
  assert.equal(existsSync(path.join(f.main, "tmp/coordinator-work-orders")), false, label);
  assert.equal(existsSync(path.join(f.main, "tmp/worktrees/dev-loops/pr-2848")), false, label);
}

for (const kind of ["PR", " pr "]) {
  test(`normalized PR kind ${JSON.stringify(kind)} binds the verified checkout`, async () => {
    await fixture(async (f) => {
      f.resolved.bundle.activeArtifact.kind = kind;
      await writeFile(f.input, JSON.stringify(f.resolved));
      const built = await f.build();
      assert.equal(built.code, 0, built.stderr);
      assert.equal(JSON.parse(built.stdout).cwd, f.checkout);
      const emitted = await f.emit();
      assert.equal(emitted.code, 0, emitted.stderr);
      const plan = JSON.parse(await readFile(JSON.parse(emitted.stdout).planPath, "utf8"));
      assert.equal(plan.workOrder.handoff.cwd, f.checkout);
      assert.equal(existsSync(path.join(f.main, "tmp/worktrees/dev-loops/pr-2848")), false);
    });
  });

  test(`normalized PR kind ${JSON.stringify(kind)} refuses a missing association`, async () => {
    await fixture(async (f) => {
      f.resolved.bundle.activeArtifact.kind = kind;
      await writeFile(f.input, JSON.stringify(f.resolved));
      runGitFixture(f.main, ["worktree", "remove", "--force", f.checkout]);
      await refused(f, "pr_worktree_not_found");
    });
  });
}

test("live fork, wrong PR, repository and branch facts fail closed", async () => {
  await fixture(async (f) => {
    for (const [label, changes] of [
      ["fork", { headRepositoryOwner: { login: "foreign" } }],
      ["wrong PR", { number: 999 }],
      ["wrong repository URL", { url: "https://github.com/foreign/r/pull/2848" }],
      ["missing repository", { headRepository: null }],
      ["invalid branch", { headRefName: "bad\nbranch" }],
    ]) {
      await f.changePr(changes);
      await refused(f, "pr_worktree_identity_mismatch", label);
      // One refusal also goes through the builder command, which pins its stderr shape.
      if (label === "fork") {
        const built = await f.build();
        assert.equal(built.code, 1, label);
        assert.equal(JSON.parse(built.stderr).refusal, "pr_worktree_identity_mismatch", built.stderr);
      }
    }
  });
}, 30000);

test("foreign local repository is refused despite the same branch name", async () => {
  await fixture(async (f) => {
    runGitFixture(f.main, ["remote", "set-url", "origin", "https://github.com/foreign/r.git"]);
    await refused(f, "pr_worktree_repository_mismatch");
  });
});

for (const state of ["wrong-branch", "detached", "unregistered-directory"]) test(`${state} never grants association`, async () => {
  await fixture(async (f) => {
    if (state === "wrong-branch") runGitFixture(f.checkout, ["checkout", "-q", "-b", "other"]);
    if (state === "detached") runGitFixture(f.checkout, ["checkout", "-q", "--detach"]);
    if (state === "unregistered-directory") {
      runGitFixture(f.main, ["worktree", "remove", "--force", f.checkout]);
      await mkdir(f.checkout, { recursive: true });
    }
    await refused(f, "pr_worktree_not_found");
  });
});

test("MAIN cannot satisfy an existing PR association", async () => {
  await fixture(async (f) => {
    runGitFixture(f.main, ["worktree", "remove", "--force", f.checkout]);
    runGitFixture(f.main, ["checkout", "-q", "issue-2588"]);
    await refused(f, "pr_worktree_not_found");
  });
});

test("a missing/prunable registered root is refused", async () => {
  await fixture(async (f) => {
    await rename(f.checkout, `${f.checkout}-moved`);
    await refused(f, "pr_worktree_verification_failed");
  });
});

test("a core link escaping the registered checkout retains the isolation refusal", async () => {
  await fixture(async (f) => {
    await mkdir(path.join(f.checkout, "node_modules/@dev-loops"), { recursive: true });
    await mkdir(path.join(f.main, "packages/core"), { recursive: true });
    await mkdir(path.join(f.checkout, "packages/core"), { recursive: true });
    await symlink(path.join(f.main, "packages/core"), path.join(f.checkout, "node_modules/@dev-loops/core"));
    await refused(f, "pr_worktree_not_isolated");
  });
});

// Only malformed/ambiguous Git facts need a stub: all other association checks use real Git.
async function gitListing(f, listing, { fail = false } = {}) {
  const wrapper = path.join(f.bin, "git");
  await writeFile(wrapper, `#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.join(' ') === 'worktree list --porcelain') {
  process.stdout.write(process.env.TEST_WORKTREE_LIST);
  process.exit(process.env.TEST_WORKTREE_FAIL === '1' ? 1 : 0);
}
process.stdout.write(execFileSync(${JSON.stringify(realGit)}, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
`);
  await chmod(wrapper, 0o755);
  f.env.TEST_WORKTREE_LIST = listing;
  f.env.TEST_WORKTREE_FAIL = fail ? "1" : "0";
}

test("a linked caller binds despite an unrelated missing registration before it", async () => {
  await fixture(async (f) => {
    await gitListing(f, `worktree ${f.main}\nHEAD ${f.pr.headRefOid}\nbranch refs/heads/main\n\nworktree ${path.join(f.temp, "missing")}\nHEAD ${f.pr.headRefOid}\nbranch refs/heads/unrelated\n\nworktree ${f.checkout}\nHEAD ${f.pr.headRefOid}\nbranch refs/heads/issue-2588\n`);
    const built = await f.build({ cwd: f.checkout });
    assert.equal(built.code, 0, built.stderr);
    assert.equal(JSON.parse(built.stdout).cwd, f.checkout);
  });
});

test("duplicate PR branch registrations refuse before materialization", async () => {
  await fixture(async (f) => {
    const duplicate = path.join(f.main, "tmp/worktrees/dev-loops/duplicate");
    runGitFixture(f.main, ["worktree", "add", "-q", "--force", duplicate, "issue-2588"]);
    await refused(f, "pr_worktree_ambiguous");
  });
});

test("malformed Git registrations and a listing failure fail closed", async () => {
  await fixture(async (f) => {
    for (const [label, listing, options] of [
      ...["", "garbage\n", "worktree relative\nbranch refs/heads/issue-2588\n", "worktree /missing\n"]
        .map((listing) => [`malformed Git registration ${JSON.stringify(listing)}`, listing]),
      ["Git listing failure stays typed", "", { fail: true }],
    ]) {
      await gitListing(f, listing, options);
      await refused(f, "pr_worktree_verification_failed", label);
    }
  });
}, 30000);

test("claimed registration is checked against the candidate's actual root/branch/common directory", async () => {
  await fixture(async (f) => {
    const foreign = path.join(f.temp, "foreign");
    await mkdir(foreign);
    initGitFixture(foreign, { branch: "issue-2588", remote: "https://github.com/o/r.git" });
    await gitListing(f, `worktree ${f.main}\nHEAD ${f.pr.headRefOid}\nbranch refs/heads/main\n\nworktree ${foreign}\nHEAD ${f.pr.headRefOid}\nbranch refs/heads/issue-2588\n`);
    await refused(f, "pr_worktree_verification_failed");
  });
});

test("canonical registration paths normalize harmless dot segments and trailing slashes", async () => {
  await fixture(async (f) => {
    const listing = execFileSync(realGit, ["worktree", "list", "--porcelain"], { cwd: f.main, env: gitEnvNoDirOverrides(), encoding: "utf8" });
    await gitListing(f, listing.replace(f.checkout, `${f.checkout}/../issue-2588/`));
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    assert.equal(JSON.parse(built.stdout).cwd, f.checkout);
  });
});

test("live PR read failure refuses before materialization", async () => {
  await fixture(async (f) => {
    await writeFile(f.stub.sequencePath, JSON.stringify([{ code: 1, stderr: "unavailable" }]));
    await refused(f, "pr_worktree_verification_failed");
  });
});

for (const mutation of ["branch", "nested-root"]) test(`claimed registration cannot hide an actual ${mutation} mismatch`, async () => {
  await fixture(async (f) => {
    const listing = execFileSync(realGit, ["worktree", "list", "--porcelain"], { cwd: f.main, encoding: "utf8" });
    if (mutation === "branch") runGitFixture(f.checkout, ["checkout", "-q", "-b", "other"]);
    const nested = path.join(f.checkout, "nested");
    await mkdir(nested);
    await gitListing(f, mutation === "nested-root" ? listing.replace(f.checkout, nested) : listing);
    await refused(f, "pr_worktree_verification_failed");
  });
});

test("a PR reconciliation envelope needs no branch association or live PR read", async () => {
  await fixture(async (f) => {
    const reconcile = { ...f.resolved, bundleKind: "needs_reconcile", selectedStrategy: "none",
      bundle: { ...f.resolved.bundle, bundleKind: "needs_reconcile", routeKind: "needs_reconcile",
      selectedGate: "fail_closed_reconcile", selectedStrategy: null,
      activeArtifact: { kind: "pr", pr: 2848 }, nextAction: "Stop and reconcile missing scope." } };
    await writeFile(f.input, JSON.stringify(reconcile));
    await writeFile(f.stub.sequencePath, JSON.stringify([{ code: 1, stderr: "must not be read" }]));
    const built = await f.build();
    assert.equal(built.code, 0, built.stderr);
    const envelope = JSON.parse(built.stdout);
    assert.equal(envelope.worktreeRequired, false);
    assert.equal(envelope.nextAction, reconcile.bundle.nextAction);
  });
});
