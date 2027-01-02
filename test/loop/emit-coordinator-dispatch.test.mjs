import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "bun:test";
import { initGitFixture, runNode } from "../_helpers.mjs";
import { DISPATCH_POINTER_MAX_BYTES, TEMPLATE_WORKER_RULES, buildDispatchPointer, filterTemplateSections, pullReceiptPath, pullWorkOrder, renderTemplatePullRead } from "../../scripts/github/_work-order-protocol.mjs";
import { RULE_REFERENCES, buildFreshCoordinatorWorkOrder } from "../../packages/core/src/loop/coordinator-work-order.mjs";
import { buildCoordinatorDispatchPayload, renderCoordinatorWorkOrder } from "../../scripts/loop/emit-coordinator-work-order.mjs";
import { workOrderDigest } from "../../packages/core/src/loop/work-order-digest.mjs";
import { resolveAuthoritativeStartupResumeBundle } from "../../packages/core/src/loop/public-dev-loop-routing.mjs";
import { resolveWorktreePath } from "../../packages/core/src/loop/handoff-envelope.mjs";

const script = path.resolve("scripts/loop/emit-coordinator-work-order.mjs");
const resolverOutput = { ok: true, bundle: {
  bundleKind: "resolved", activeArtifact: { kind: "issue", issue: 42, pr: null, branch: null, phase: null },
  selectedStrategy: "issue_intake", executionMode: "bounded_handoff", nextAction: "Normalize the issue",
  requiredReads: ["skills/docs/public-dev-loop-contract.md"], routeKind: "route", selectedGate: "issue_intake",
} };

async function withDirs(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "coordinator-dispatch-"));
  try {
    const input = path.join(dir, "resolver.json");
    await writeFile(input, JSON.stringify(resolverOutput));
    initGitFixture(dir, { branch: "main" }); // the dir is a checkout, so its tmp/ is a listed ledger root
    return await fn({ dir, input, tmp: path.join(dir, "tmp") });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
// Each execution of a unit has its own order file: the bound template pull line names its identity (ADR 2482).
const orderFile = ({ planPath, executionIdentity }) => path.join(path.dirname(planPath), `order-${executionIdentity}.md`);
const emit = async ({ input, tmp, dir }, harness, entry, extra = []) => {
  // No Claude Code marker: an order from another runtime holds no supervision mark (ADR 4883), so a resume keeps its ref.
  const result = await runNode(script, ["--input", input, "--repo", "o/r", "--harness", harness, "--entry", entry, "--tmp-root", tmp, ...extra], { cwd: dir, env: { ...process.env, CLAUDECODE: "" } });
  return { result, out: JSON.parse(result.stdout) };
};

test("Codex coordinator overrides stay outside semantic orders and refuse invalid config before materialization", async () => {
  await withDirs(async (ctx) => {
    const inherited = (await emit(ctx, "codex", "direct")).out;
    for (const settings of [{ model: "native" }, { reasoningEffort: "medium" }, { model: null, reasoningEffort: null }]) {
      await writeFile(path.join(ctx.dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { conductor: settings } } } }));
      const { result, out } = await emit(ctx, "codex", "direct");
      assert.equal(result.code, 0, result.stderr);
      assert.equal(out.workOrderDigest, inherited.workOrderDigest);
      assert.equal(out.workOrderRef, inherited.workOrderRef);
      assert.deepEqual(out.dispatchPayload, { task_name: `coordinator_${out.executionIdentity.replaceAll("-", "_")}`, message: out.dispatchPrompt, fork_turns: "none", ...(settings.model ? { model: settings.model } : {}), ...(settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}) });
      for (const harness of ["pi", "claude"]) {
        const { out: other } = await emit(ctx, harness, "direct");
        assert.equal(other.ok, true);
        assert.equal("model" in other.dispatchPayload, false);
        assert.equal("reasoning_effort" in other.dispatchPayload, false);
      }
    }
  });
  await withDirs(async (ctx) => {
    await writeFile(path.join(ctx.dir, ".devloops"), JSON.stringify({ version: 1, models: { harnesses: { codex: { conductor: { model: " " } } } } }));
    const { result, out } = await emit(ctx, "codex", "direct");
    assert.equal(result.code, 1);
    assert.match(out.error, /codex.*conductor.*model/);
    assert.match(out.error, /empty Codex token " "/);
    assert.equal(existsSync(ctx.tmp), false);
  });
});

test("tracker-local startup survives canonical coordinator emission for every harness", async () => {
  await withDirs(async (ctx) => {
    for (const issue of [2335, 2508]) {
      const bundle = resolveAuthoritativeStartupResumeBundle({
        targetPreference: "prefer_local",
        currentState: {
          target: { kind: "issue", issue }, ownership: "copilot", nextActor: "copilot",
          status: "active", authorization: "needs_confirmation",
        },
        issueLinkageResolution: "resolved_no_open_pr", issueReadiness: "ready",
        issueAssignmentState: "assigned_to_copilot", artifactState: "not_applicable", loopState: "awaiting_triage",
      });
      assert.equal(bundle.bundleKind, "resolved");
      const startup = JSON.stringify({ ok: true, bundle });
      await writeFile(ctx.input, startup);
      for (const harness of ["pi", "claude", "codex"]) {
        const { result, out } = await emit(ctx, harness, "direct");
        assert.equal(result.code, 0, result.stderr);
        const { workOrder } = JSON.parse(await readFile(out.planPath, "utf8"));
        assert.equal(workOrder.handoff.cwd, resolveWorktreePath({ repoRoot: await realpath(ctx.dir), kind: "issue", number: issue }));
        assert.equal(workOrder.handoff.target.kind, "local_phase");
        assert.equal(workOrder.handoff.target.phase, `issue-${issue}`);
        assert.equal(workOrder.handoff.nextAction, bundle.nextAction);
        // The context pins each read (A4): kind, path, sha256 and bytes of the emitting toolchain's file.
        assert.deepEqual(workOrder.handoff.requiredReads.map((read) => read.path), bundle.requiredReads ?? []);
        for (const read of workOrder.handoff.requiredReads) {
          const bytes = await readFile(path.resolve(read.path));
          assert.deepEqual(read, { kind: "handoff-read", path: read.path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, required: true });
        }
        assert.equal(out.dispatchPrompt, buildDispatchPointer({ ...out, tmpRoot: ctx.tmp }));
        assert.equal(await readFile(ctx.input, "utf8"), startup);
      }
    }
  });
});

for (const harness of ["claude", "pi", "codex"]) {
  for (const entry of ["queue", "direct"]) {
    test(`C6a ${harness} ${entry} resumed dispatch carries only the pull pointer`, async () => {
      await withDirs(async (ctx) => {
        const first = (await emit(ctx, harness, entry)).out;
        const resumed = (await emit(ctx, harness, entry)).out;
        for (const out of [first, resumed]) {
          assert.equal(out.ok, true);
          assert.equal(out.dispatchPrompt, buildDispatchPointer({ ...out, tmpRoot: ctx.tmp }));
          assert.ok(out.dispatchPrompt.startsWith(`Run \`dev-loops-run --repo-root ${ctx.dir} scripts/github/pull-work-order.mjs ${out.executionIdentity}\``));
          assert.ok(Buffer.byteLength(out.dispatchPrompt) <= DISPATCH_POINTER_MAX_BYTES);
          assert.deepEqual(out.dispatchPayload, harness === "pi"
            ? { agent: "dev-loop", task: out.dispatchPrompt }
            : harness === "codex"
              ? { task_name: `coordinator_${out.executionIdentity.replaceAll("-", "_")}`, message: out.dispatchPrompt, fork_turns: "none" }
              : { subagent_type: "dev-loops:dev-loop", description: "coordinator issue 42", prompt: out.dispatchPrompt });
        }
        assert.match(first.workOrderRef, new RegExp(`^coordinator:o/r#42:${entry}:[0-9a-f]{12}$`));
        assert.match(first.executionIdentity, /^c\d+-[0-9a-f]{8}$/);
        assert.equal(resumed.workOrderRef, first.workOrderRef);
        assert.equal(resumed.workOrderDigest, first.workOrderDigest);
        assert.notEqual(resumed.executionIdentity, first.executionIdentity);
        const plan = JSON.parse(await readFile(first.planPath, "utf8"));
        assert.equal("allowedFiles" in plan.workOrder, false);
      });
    });
  }
}

test("C6a unknown and prototype harnesses refuse before input consumption and write nothing", async () => {
  await withDirs(async (ctx) => {
    for (const harness of ["bogus", "constructor", "__proto__", "toString"]) {
      const { result, out } = await emit({ ...ctx, input: path.join(ctx.dir, "missing.json") }, harness, "queue");
      assert.equal(result.code, 1);
      assert.equal(out.ok, false);
      assert.equal(out.refusal, "unsupported_adapter");
    }
    assert.equal(existsSync(ctx.tmp), false);
  });
});

test("Codex task identities validate exactly and deterministic rebuilds keep the same pointer", () => {
  const input = { harness: "codex", executionIdentity: "c123-abcdef12", dispatchPrompt: "pointer" };
  assert.deepEqual(buildCoordinatorDispatchPayload(input), { task_name: "coordinator_c123_abcdef12", message: "pointer", fork_turns: "none" });
  assert.deepEqual(buildCoordinatorDispatchPayload(input), buildCoordinatorDispatchPayload(input));
  for (const executionIdentity of [undefined, null, 123, "", "c1-ABCDEF12", "c1-abcdef12\n", " c1-abcdef12", "c1-abcdef12/extra", "c-abcdef12", "c1-abcdef1g"]) {
    assert.throws(() => buildCoordinatorDispatchPayload({ ...input, executionIdentity }), /execution identity/);
  }
});

test("Codex bootstrap pins emitting source bytes and keeps canonical authority and old renderer bytes", async () => {
  await withDirs(async (ctx) => {
    const codex = (await emit(ctx, "codex", "direct")).out;
    assert.equal(codex.ok, true);
    const plan = JSON.parse(await readFile(codex.planPath, "utf8"));
    const plain = (await emit(ctx, "pi", "direct")).out;
    const { codexBootstrap: bootstrap, ...order } = plan.workOrder;
    // The Codex context differs from the plain one by its template key only: the stored template and its digest are shared.
    const { roleTemplate: codexPin, ...codexRest } = order;
    const { roleTemplate: plainPin, ...plainRest } = JSON.parse(await readFile(plain.planPath, "utf8")).workOrder;
    assert.deepEqual(codexRest, plainRest);
    assert.deepEqual({ ...codexPin, keys: undefined }, { ...plainPin, keys: undefined });
    assert.deepEqual([codexPin.keys, plainPin.keys], [["harness:codex"], ["harness:pi"]]);
    assert.equal(workOrderDigest(plan.workOrder), codex.workOrderDigest);
    assert.equal(bootstrap.version, 1);
    assert.equal(bootstrap.toolchainRoot, path.resolve("."));
    assert.deepEqual(bootstrap.contracts.map((contract) => contract.path), ["agents/dev-loop.agent.md", "skills/docs/copilot-loop-operations.md", "skills/docs/main-agent-contract.md"]);
    for (const contract of bootstrap.contracts) {
      assert.equal(contract.absolutePath, path.join(bootstrap.toolchainRoot, contract.path));
      assert.equal(contract.required, true);
      assert.equal(contract.digest, createHash("sha256").update(await readFile(contract.absolutePath)).digest("hex"));
      assert.equal(Object.hasOwn(contract, "sha256"), false);
    }
    assert.equal(bootstrap.cwd.processCwd, await realpath(ctx.dir));
    assert.equal(bootstrap.cwd.repositoryRoot, await realpath(ctx.dir));
    assert.equal(typeof bootstrap.cwd.branch, "string");
    assert.equal(Object.hasOwn(bootstrap, "instructions"), false, "the Codex instructions moved into the template");
    const template = filterTemplateSections(await readFile(plan.workOrder.roleTemplate.path, "utf8"), plan.workOrder.roleTemplate.keys);
    assert.match(template, /shasum.*hash.*fully read.*requiredReads.*actual cwd.*stop/s);
    assert.match(template, /direct handoff for an issue with no PR.*before dispatching a developer.*loop startup --issue <target.issue> --no-reconcile.*laneCommits.*pre-PR review nextAction within the existing handoff authority/);
    assert.match(template, /a `laneCommits` warning requires reconciliation before dispatch/);
    assert.doesNotMatch(filterTemplateSections(await readFile(plan.workOrder.roleTemplate.path, "utf8"), plainPin.keys), /direct handoff for an issue with no PR/);
    // Main/base and candidate renderers must agree: native spawn inherits the parent's cwd.
    const originalRenderer = (workOrder, executionIdentity) => `# Coordinator work order (ADR 0106)\n\n${renderTemplatePullRead(workOrder.roleTemplate, executionIdentity)}\`\`\`json\n${JSON.stringify(workOrder, null, 2)}\n\`\`\`\n`;
    assert.equal(originalRenderer(plan.workOrder), renderCoordinatorWorkOrder(plan.workOrder));
    assert.equal(await readFile(orderFile(codex), "utf8"), originalRenderer(plan.workOrder, codex.executionIdentity));
    assert.ok(originalRenderer(plan.workOrder, codex.executionIdentity).includes(`scripts/github/pull-work-order.mjs --role coordinator ${codex.executionIdentity}\``), "the first required read is the bound template pull line");
  });
});

test("fresh Codex issue dispatch pins the three required bootstrap contracts", async () => {
  await withDirs(async ({ dir, tmp }) => {
    const result = await runNode(script, ["--entry", "fresh", "--harness", "codex", "--repo", "o/r", "--issue", "42", "--tmp-root", tmp], { cwd: dir });
    assert.equal(result.code, 0, result.stderr);
    const { planPath } = JSON.parse(result.stdout);
    const { workOrder } = JSON.parse(await readFile(planPath, "utf8"));
    const { contracts } = workOrder.codexBootstrap;
    assert.deepEqual(contracts.map(({ path }) => path), ["agents/dev-loop.agent.md", "skills/docs/copilot-loop-operations.md", "skills/docs/main-agent-contract.md"]);
    for (const contract of contracts) {
      assert.equal(contract.absolutePath, path.resolve(contract.path));
      assert.equal(contract.digest, createHash("sha256").update(await readFile(contract.absolutePath)).digest("hex"));
    }
  });
});

test("4225: a fresh --ux-refine emission carries startup.uxRefine on every harness", async () => {
  await withDirs(async ({ dir, tmp }) => {
    for (const harness of ["claude", "pi", "codex"]) {
      const result = await runNode(script, ["--entry", "fresh", "--harness", harness, "--repo", "o/r", "--issue", "42", "--ux-refine", "--auto", "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 0, `${harness}: ${result.stderr}`);
      const { workOrder } = JSON.parse(await readFile(JSON.parse(result.stdout).planPath, "utf8"));
      assert.deepEqual(workOrder.startup, { uxRefine: true, auto: true }, harness);
      assert.deepEqual(workOrder.target, { repo: "o/r", issue: 42 }, harness);
    }
  });
});

test("4237: a --ux-refine unit is keyed ux-<n>, leaves the issue unit current, and a second one supersedes the first", async () => {
  await withDirs(async ({ dir, tmp }) => {
    const emit = async (...extra) => {
      const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--issue", "42", ...extra, "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const pullCode = async (out) => (await runNode(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", tmp], { cwd: dir })).code;
    const impl = await emit();
    const ux1 = await emit("--ux-refine");
    assert.equal(impl.workOrderRef.includes("#42:"), true);
    assert.match(ux1.workOrderRef, /^coordinator:o\/r#ux-42:fresh:[0-9a-f]{12}$/);
    assert.equal(await pullCode(impl), 0, "the implementation unit stays current");
    assert.equal(await pullCode(ux1), 0, "the ux-<n> ref pulls");
    const ux2 = await emit("--ux-refine", "--auto");
    assert.notEqual(await pullCode(ux1), 0, "a second --ux-refine start supersedes the first");
    assert.equal(await pullCode(ux2), 0);
  });
});

test("4225: a fresh --ux-refine emission refuses without --issue and with --lightweight, each with a recovery", async () => {
  await withDirs(async ({ dir, tmp }) => {
    for (const extra of [["--pr", "7"], ["--issue", "42", "--lightweight"]]) {
      const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--ux-refine", ...extra, "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 1, JSON.stringify(extra));
      const refusal = JSON.parse(result.stdout);
      assert.equal(refusal.ok, false);
      assert.match(refusal.error, /--ux-refine takes --issue <n> and no other selector/);
      assert.match(refusal.recovery, /--issue <n> \[--lightweight \| --ux-refine\]/);
    }
  });
});

test("4225: --ux-refine applies only to --entry fresh", async () => {
  await withDirs(async (ctx) => {
    const result = await runNode(script, ["--input", ctx.input, "--repo", "o/r", "--harness", "claude", "--entry", "direct", "--ux-refine", "--tmp-root", ctx.tmp], { cwd: ctx.dir });
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stdout).error, /--ux-refine.*apply only to --entry fresh/);
  });
});

test("4871: a draft start carries the absolute draft path, keys its unit by that path and pulls", async () => {
  await withDirs(async ({ dir, tmp }) => {
    for (const harness of ["claude", "pi", "codex"]) {
      const result = await runNode(script, ["--entry", "fresh", "--harness", harness, "--repo", "o/r", "--triage-draft", "d.json", "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      const out = JSON.parse(result.stdout);
      const { workOrder } = JSON.parse(await readFile(out.planPath, "utf8"));
      const draft = path.join(await realpath(dir), "d.json");
      assert.deepEqual([workOrder.target, workOrder.startup], [{ repo: "o/r" }, { triageDraft: draft }]);
      const key = createHash("sha256").update(draft).digest("hex").slice(0, 16);
      assert.match(out.workOrderRef, new RegExp(`^coordinator:o/r#draft-${key}:fresh:[0-9a-f]{12}$`));
      const pull = await runNode(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", tmp], { cwd: dir });
      assert.equal(pull.code, 0, pull.stdout + pull.stderr);
    }
  });
});

test("4871: a draft start refuses every other start or route flag, and a resumed entry, before any write", async () => {
  await withDirs(async ({ dir, tmp, input }) => {
    const refused = async (args) => {
      const result = await runNode(script, [...args, "--repo", "o/r", "--harness", "claude", "--triage-draft", "d.json", "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 1, args.join(" "));
      return JSON.parse(result.stdout);
    };
    for (const extra of [["--issue", "7"], ["--pr", "7"], ["--spike", "a.md"], ["--plan-file", "p.md"], ["--lightweight"], ["--lightweight-text", "t"], ["--auto"], ["--review"], ["--ui-review"], ["--ux-refine"]]) {
      const refusal = await refused(["--entry", "fresh", ...extra]);
      assert.match(refusal.error, /--triage-draft takes --repo alone/);
      assert.match(refusal.recovery, /--triage-draft <path>/);
    }
    assert.match((await refused(["--input", input, "--entry", "direct"])).error, /--triage-draft apply only to --entry fresh/);
    assert.equal(existsSync(path.join(tmp, "coordinator-work-orders")), false);
  });
});

// The literals come from the code before the draft start (fc34eb5eb).
test("4871: the draft start leaves the work order, digest and unit key of every other fresh start unchanged", async () => {
  const ruleReferences = {
    operationalRules: [
      "skills/docs/worktree-guidance.md#WORKTREE-SCRIPT-LAUNCHER-CWD",
      "skills/docs/worktree-guidance.md#WORKTREE-NONINTERACTIVE-FILE-OPS",
      "skills/docs/copilot-loop-operations.md#OPS-NO-INLINE-INTERPRETER",
      "skills/docs/validation-policy.md#VALIDATE-TARGETED-FIRST",
      "skills/docs/pre-pr-review-contract.md#PRE-PR-BEFORE-FIRST-PUSH",
    ],
    stateDerivation: ["skills/docs/main-agent-contract.md#COORDINATOR-ROUND-BOUNDARY-HANDBACK"],
    guardFailure: { onFailure: "stop_and_report", rules: ["skills/docs/worktree-guidance.md#WORKTREE-COMMIT-MSG-GUARD", "skills/docs/worktree-guidance.md#WORKTREE-DEFAULT-BRANCH-GUARD", "skills/docs/worktree-guidance.md#WORKTREE-WRONG-CHECKOUT-GUARD"] },
  };
  const starts = [
    ["issue", { issue: 7 }, ["--issue", "7"]],
    ["issue lightweight", { issue: 7, startup: { lightweight: true } }, ["--issue", "7", "--lightweight"]],
    ["issue uxRefine", { issue: 7, startup: { uxRefine: true } }, ["--issue", "7", "--ux-refine"]],
    ["pr", { pr: 9 }, ["--pr", "9"]],
    ["pr review", { pr: 9, startup: { review: true } }, ["--pr", "9", "--review"]],
    ["pr uiReview", { pr: 9, startup: { uiReview: true } }, ["--pr", "9", "--ui-review"]],
    ["spike", { startup: { spike: "/fixed/spike.md" } }, ["--spike", "/fixed/spike.md"]],
    ["planFile", { startup: { planFile: "/fixed/plan.md" } }, ["--plan-file", "/fixed/plan.md"]],
    ["issue-less lightweight", { startup: { lightweight: true, lightweightText: "tidy the docs" } }, ["--lightweight", "--lightweight-text", "tidy the docs"]],
  ];
  const order = (target, startup) => ({ role: "coordinator", operation: "coordinate", entry: "fresh", target: { repo: "o/r", ...target }, ...(startup ? { startup } : {}), ruleReferences });
  const expected = {
    issue: [order({ issue: 7 }), "sha256:81cb057036ecf17683d756caf11686b28521f945d058de3e0cec1e3009f0cbe4", "7"],
    "issue lightweight": [order({ issue: 7 }, { lightweight: true }), "sha256:a0b547159a56d23691d3c370e457cc9759b697f4b0ca8f4e5834d3b94cc07043", "7"],
    "issue uxRefine": [order({ issue: 7 }, { uxRefine: true }), "sha256:0c51e3478651df84f5d113b4020eb58529ca38f6d88aa39577b8845d49bec63f", "ux-7"],
    pr: [order({ pr: 9 }), "sha256:bc6192cc2efba58826977edfc44ea38b0e09aec2ca405245e25904d210032b38", "9"],
    "pr review": [order({ pr: 9 }, { review: true }), "sha256:e161a82c89917768caf07a6424d5b3bc1678702b10f11d6e752755653486a902", "9"],
    "pr uiReview": [order({ pr: 9 }, { uiReview: true }), "sha256:3e22c0173f001c54e7e44cc4d16d3546503efcdb2ae283338a310b310b564c65", "9"],
    // The digest drops absolute paths, so these two are equal and the unit key tells them apart.
    spike: [order({}, { spike: "/fixed/spike.md" }), "sha256:56eba95e7fc24921f7da2a08b4dcc235fd22daea2da73aea77226df5f4eca561", "spike-4ec69a08681ff3ca"],
    planFile: [order({}, { planFile: "/fixed/plan.md" }), "sha256:56eba95e7fc24921f7da2a08b4dcc235fd22daea2da73aea77226df5f4eca561", "plan-0de0858057cff276"],
    "issue-less lightweight": [order({}, { lightweight: true, lightweightText: "tidy the docs", lightweightKey: "light-a9073e7daf75068b" }), "sha256:32d9484683dc784091c50caa2e53549147f5cba112046e15c6dc13e14b4b4623", "light-a9073e7daf75068b"],
  };
  await withDirs(async ({ dir, tmp }) => {
    const actual = {};
    for (const [name, input, args] of starts) {
      const built = buildFreshCoordinatorWorkOrder({ repo: "o/r", ...input });
      const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", ...args, "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 0, result.stdout + result.stderr);
      actual[name] = [built.workOrder, built.workOrderDigest, JSON.parse(result.stdout).workOrderRef.split("#")[1].split(":")[0]];
    }
    assert.deepStrictEqual(actual, expected);
  });
});

test("coordinator pulls deliver only the current entry and harness with the hand-back contract", async () => {
  const harnessHeading = { claude: "Claude CLI invocation", pi: "Pi CLI invocation", codex: "Codex bootstrap" };
  await withDirs(async (ctx) => {
    const packet = path.join(ctx.dir, "handback.json");
    await writeFile(packet, JSON.stringify({ pr: 7, head: "0".repeat(40), nextAction: "run_draft_gate", workerRunning: false, status: "gate_round_end", routineBoundaries: 3 }));
    for (const [harness, heading] of Object.entries(harnessHeading)) {
      for (const entry of ["fresh", "direct", "queue"]) {
        const args = entry === "fresh" ? ["--issue", "42"] : ["--input", ctx.input];
        const emission = await runNode(script, ["--entry", entry, "--harness", harness, "--repo", "o/r", "--tmp-root", ctx.tmp, ...args], { cwd: ctx.dir });
        assert.equal(emission.code, 0, emission.stderr);
        const out = JSON.parse(emission.stdout);
        const pull = (...role) => runNode(path.resolve("scripts/github/pull-work-order.mjs"), [...role, out.executionIdentity, "--tmp-root", ctx.tmp], { cwd: ctx.dir });
        const context = await pull();
        assert.equal(context.code, 0, context.stderr);
        assert.match(context.stdout, /--role coordinator/);
        const template = await pull("--role", "coordinator");
        assert.equal(template.code, 0, template.stderr);
        // A valid cap packet hands back with the receipts of this execution.
        const handback = await runNode(path.resolve("scripts/loop/validate-coordinator-handback.mjs"), ["--packet", packet, "--execution", out.executionIdentity], { cwd: ctx.dir });
        assert.equal(handback.code, 0, handback.stdout + handback.stderr);
        assert.deepEqual(JSON.parse(handback.stdout), { ok: true });
        assert.equal(template.stdout.includes("## Fresh entry"), entry === "fresh");
        assert.deepEqual(Object.values(harnessHeading).filter((title) => template.stdout.includes(`## ${title}`)), [heading]);
        assert.match(template.stdout, /After reading the handoff, apply these `dev-loop` skill rules before executing `nextAction`: `DEV-LOOP-PREFLIGHT-PR-GATE`/);
        assert.match(template.stdout, /Hand back only at the run-ending cases in \[Unit coordinator boundaries\]/);
        assert.match(template.stdout, /startup-output path your unit ran.*openQuestions/);
        assert.match(template.stdout, /After opening the draft, reuse the existing envelope/);
        assert.doesNotMatch(template.stdout, /A pull-dispatched coordinator builds no new envelope/);
        if (entry === "fresh") {
          assert.match(template.stdout, /loop build-envelope --input .*Validate the envelope before loading any route pack/);
        } else {
          assert.match(template.stdout, /When your execution context has a `handoff`, treat it as the complete envelope/);
          assert.doesNotMatch(template.stdout, /loop build-envelope --input/);
        }
        if (harness === "codex") {
          assert.match(template.stdout, /4\. If the order has a handoff, resolve its `requiredReads`/);
          assert.match(template.stdout, /5\. Check actual cwd and branch.*If the order has a handoff, verify the handoff cwd and branch authority.*isolated root.*stop/);
          assert.match(template.stdout, /6\. Record actual parent\/child identities and CODEX_THREAD_ID.*If the order has a handoff, preserve.*nextAction subject to the progress check/);
        }
      }
    }
  });
});

test("Codex bootstrap uses the supplied cwd despite inherited Git directory overrides", async () => {
  await withDirs(async (ctx) => withDirs(async (foreign) => {
    execFileSync("git", ["-C", ctx.dir, "symbolic-ref", "HEAD", "refs/heads/issue-2843"]);
    execFileSync("git", ["-C", foreign.dir, "symbolic-ref", "HEAD", "refs/heads/foreign-main"]);
    const result = await runNode(script, ["--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "direct", "--tmp-root", ctx.tmp], {
      cwd: ctx.dir,
      env: { ...process.env, GIT_DIR: path.join(foreign.dir, ".git"), GIT_WORK_TREE: foreign.dir },
    });
    assert.equal(result.code, 0, result.stderr);
    const { planPath } = JSON.parse(result.stdout);
    const { workOrder } = JSON.parse(await readFile(planPath, "utf8"));
    assert.deepEqual(workOrder.codexBootstrap.cwd, { processCwd: await realpath(ctx.dir), repositoryRoot: await realpath(ctx.dir), branch: "issue-2843" });
  }));
});

test("Codex bootstrap refuses missing, empty, directory and redirected emitting contracts before writing", async () => {
  await withDirs(async (ctx) => {
    const toolchain = path.join(ctx.dir, "toolchain");
    const loop = path.join(toolchain, "scripts/loop");
    await mkdir(loop, { recursive: true });
    await copyFile(script, path.join(loop, path.basename(script)));
    for (const relative of ["scripts/_core-helpers.mjs", "scripts/lib", "scripts/github", "scripts/loop/_repo-root-resolver.mjs", "scripts/loop/_operator-focus.mjs", "scripts/loop/_coordinator-handback.mjs", "scripts/loop/build-handoff-envelope.mjs", "node_modules"]) {
      await symlink(path.resolve(relative), path.join(toolchain, relative));
    }
    const args = ["--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "direct"];
    const contract = path.join(toolchain, "agents/dev-loop.agent.md");
    await mkdir(path.dirname(contract), { recursive: true });
    for (const state of ["missing", "empty", "directory", "symlink"]) {
      if (state === "empty") await writeFile(contract, "");
      if (state === "directory") await mkdir(contract);
      if (state === "symlink") await symlink(path.resolve("agents/dev-loop.agent.md"), contract);
      const result = await runNode(path.join(loop, path.basename(script)), args, { cwd: ctx.dir });
      assert.equal(result.code, 1, state);
      assert.match(JSON.parse(result.stdout).error, /ENOENT|empty|regular emitting-toolchain file/, state);
      assert.equal(existsSync(ctx.tmp), false, state);
      await rm(contract, { recursive: true, force: true });
    }
  });
});

test("Codex contract-only changes get a new reference and preserve the original materialization", async () => {
  await withDirs(async (ctx) => {
    const toolchain = path.join(ctx.dir, "toolchain");
    const loop = path.join(toolchain, "scripts/loop");
    await mkdir(loop, { recursive: true });
    const isolatedScript = path.join(loop, path.basename(script));
    await copyFile(script, isolatedScript);
    for (const relative of ["scripts/_core-helpers.mjs", "scripts/lib", "scripts/github", "scripts/loop/_repo-root-resolver.mjs", "scripts/loop/_operator-focus.mjs", "scripts/loop/_coordinator-handback.mjs", "scripts/loop/build-handoff-envelope.mjs", "node_modules"]) {
      await symlink(path.resolve(relative), path.join(toolchain, relative));
    }
    // The fourth file is the handoff read the context pins from the emitting toolchain.
    for (const relative of ["agents/dev-loop.agent.md", "skills/docs/copilot-loop-operations.md", "skills/docs/main-agent-contract.md", "skills/docs/public-dev-loop-contract.md"]) {
      await mkdir(path.dirname(path.join(toolchain, relative)), { recursive: true });
      await copyFile(path.resolve(relative), path.join(toolchain, relative));
    }
    const args = ["--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "direct", "--tmp-root", ctx.tmp];
    const firstResult = await runNode(isolatedScript, args, { cwd: ctx.dir });
    assert.equal(firstResult.code, 0, firstResult.stderr);
    const first = JSON.parse(firstResult.stdout);
    const originalPlan = await readFile(first.planPath, "utf8");
    const plan = JSON.parse(originalPlan);
    const originalOrder = await readFile(orderFile(first), "utf8");
    const contract = plan.workOrder.codexBootstrap.contracts[0];
    await writeFile(contract.absolutePath, `${await readFile(contract.absolutePath, "utf8")}\nChanged bootstrap contract.\n`);
    const changedDigest = createHash("sha256").update(await readFile(contract.absolutePath)).digest("hex");
    const secondResult = await runNode(isolatedScript, args, { cwd: ctx.dir });
    assert.equal(secondResult.code, 0, secondResult.stderr);
    const second = JSON.parse(secondResult.stdout);
    assert.notEqual(second.workOrderDigest, first.workOrderDigest);
    assert.notEqual(second.workOrderRef, first.workOrderRef);
    assert.notEqual(second.planPath, first.planPath);
    assert.equal(JSON.parse(await readFile(second.planPath, "utf8")).workOrder.codexBootstrap.contracts[0].digest, changedDigest);
    assert.equal(await readFile(first.planPath, "utf8"), originalPlan);
    assert.equal(await readFile(orderFile(first), "utf8"), originalOrder);
    // The later emission for the target supersedes the original pointer (A11): it refuses, and the original bytes stay on disk.
    await assert.rejects(pullWorkOrder({ ref: first.workOrderRef, digest: first.workOrderDigest, execution: first.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir }), { refusal: "dispatch_reference_mismatch" });
    assert.equal((await pullWorkOrder({ ref: second.workOrderRef, digest: second.workOrderDigest, execution: second.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir })).receipt.executionIdentity, second.executionIdentity);
    // Changing the materialized pin to bless different bytes cannot reuse the semantic authority of the current unit.
    const secondPlan = JSON.parse(await readFile(second.planPath, "utf8"));
    secondPlan.workOrder.codexBootstrap.contracts[0].digest = contract.digest;
    await writeFile(second.planPath, JSON.stringify(secondPlan));
    await writeFile(orderFile(second), renderCoordinatorWorkOrder(secondPlan.workOrder, second.executionIdentity));
    await assert.rejects(pullWorkOrder({ ref: second.workOrderRef, digest: second.workOrderDigest, execution: second.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir }), { refusal: "semantic_identity_mismatch" });
  });
});

test("Codex materialization authenticates bootstrap metadata and rejects wrong execution", async () => {
  await withDirs(async (ctx) => {
    const out = (await emit(ctx, "codex", "queue")).out;
    const pull = { ref: out.workOrderRef, digest: out.workOrderDigest, execution: out.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir };
    const receipt = await pullWorkOrder(pull);
    assert.equal(JSON.parse(await readFile(receipt.receiptPath, "utf8")).role, "coordinator");
    await assert.rejects(pullWorkOrder({ ...pull, execution: "c1-deadbeef" }), { refusal: "dispatch_identity_mismatch" });
    const plan = JSON.parse(await readFile(out.planPath, "utf8"));
    plan.workOrder.codexBootstrap.contracts[0].absolutePath = path.join(ctx.dir, "different-contract.md");
    assert.equal(workOrderDigest(plan.workOrder), out.workOrderDigest, "absolute path is local material");
    await writeFile(out.planPath, JSON.stringify(plan));
    await assert.rejects(pullWorkOrder(pull), { refusal: "local_materialization_integrity_failure" });
  });
});

test("source-checkout Claude payload and Pi bytes stay exact with no Codex bootstrap", async () => {
  const pointer = "unchanged pointer";
  assert.deepEqual(buildCoordinatorDispatchPayload({ harness: "claude", dispatchPrompt: pointer, cwd: path.resolve(".") }), { subagent_type: "dev-loop", description: "coordinator work order", prompt: pointer });
  assert.deepEqual(buildCoordinatorDispatchPayload({ harness: "pi", dispatchPrompt: pointer }), { agent: "dev-loop", task: pointer });
});

test("a current.json without an execution identity still lets its unit pull", async () => {
  await withDirs(async (ctx) => {
    const { out } = await emit(ctx, "claude", "direct");
    const current = path.join(path.dirname(path.dirname(out.planPath)), "current.json");
    assert.equal(JSON.parse(await readFile(current, "utf8")).executionIdentity, out.executionIdentity);
    await writeFile(current, JSON.stringify({ workOrderRef: out.workOrderRef }));
    const pulled = await runNode(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", ctx.tmp], { cwd: ctx.dir });
    assert.equal(pulled.code, 0, pulled.stdout + pulled.stderr);
  });
});

test("2890: the Claude coordinator description names the target PR, or the issue of a start without one", async () => {
  await withDirs(async ({ dir, tmp }) => {
    for (const [target, description] of [["--pr", "coordinator PR 7"], ["--issue", "coordinator issue 7"]]) {
      const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", target, "7", "--tmp-root", tmp], { cwd: dir });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).dispatchPayload.description, description, target);
    }
  });
});

test("2890: a PR leaves the Pi and Codex coordinator payloads unchanged", () => {
  const input = { dispatchPrompt: "p", executionIdentity: "c1-abcdef12" };
  for (const harness of ["pi", "codex"]) {
    assert.deepEqual(buildCoordinatorDispatchPayload({ ...input, harness, pr: 7 }), buildCoordinatorDispatchPayload({ ...input, harness }));
  }
});

test("Codex success selectors and refusal silent semantics remain canonical", async () => {
  await withDirs(async (ctx) => {
    const fields = await runNode(script, ["--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "direct", "--fields", "executionIdentity"], { cwd: ctx.dir });
    assert.equal(fields.code, 0, fields.stderr);
    assert.match(fields.stdout.trim(), /^c\d+-[0-9a-f]{8}$/);
    const bad = await runNode(script, ["--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "direct", "--fields", "dispatchPayload"], { cwd: ctx.dir });
    assert.equal(bad.code, 2);
    const refused = await runNode(script, ["--input", "missing", "--harness", "constructor", "--entry", "direct", "--silent"], { cwd: ctx.dir });
    assert.equal(refused.code, 1);
    assert.equal(refused.stdout, "");
  });
});

test("C6a a coordinator pull prints the exact materialized order, writes a receipt and refuses a wrong digest", async () => {
  await withDirs(async (ctx) => {
    const out = (await emit(ctx, "claude", "queue")).out;
    const pull = { ref: out.workOrderRef, digest: out.workOrderDigest, execution: out.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir };
    const { workOrderText, receiptPath } = await pullWorkOrder(pull);
    assert.equal(workOrderText, await readFile(orderFile(out), "utf8"));
    assert.match(workOrderText, /"nextAction": "Normalize the issue"/);
    assert.equal(receiptPath, pullReceiptPath(ctx.dir, out.workOrderRef, out.executionIdentity));
    assert.equal(JSON.parse(readFileSync(receiptPath, "utf8")).role, "coordinator");
    // The short pull resolves the same unit through the execution index.
    assert.equal((await pullWorkOrder({ execution: out.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir })).workOrderText, workOrderText);
    await assert.rejects(pullWorkOrder({ ...pull, digest: `sha256:${"0".repeat(64)}` }), { refusal: "dispatch_reference_mismatch" });
  });
});

test("C6a the pull-work-order CLI registers the coordinator role and prints the materialized order", async () => {
  await withDirs(async (ctx) => {
    const out = (await emit(ctx, "claude", "queue")).out;
    const pull = await runNode(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", ctx.tmp], { cwd: ctx.dir });
    assert.equal(pull.code, 0, pull.stderr);
    assert.equal(pull.stdout, await readFile(orderFile(out), "utf8"));
  });
});

test("C9 every cited rule owner exists as a rule marker in its document", () => {
  const cited = [...RULE_REFERENCES.operationalRules, ...RULE_REFERENCES.stateDerivation, ...RULE_REFERENCES.guardFailure.rules];
  for (const ref of cited) {
    const [doc, rule] = ref.split("#");
    assert.ok(readFileSync(doc, "utf8").includes(`<!-- rule: ${rule} -->`), ref);
  }
  assert.equal(RULE_REFERENCES.guardFailure.onFailure, "stop_and_report");
});

test("3098: the coordinator context cites PRE-PR-BEFORE-FIRST-PUSH; its template renders the worker rule block and the bare agent type sentence", () => {
  assert.ok(RULE_REFERENCES.operationalRules.includes("skills/docs/pre-pr-review-contract.md#PRE-PR-BEFORE-FIRST-PUSH"));
  assert.equal(renderCoordinatorWorkOrder({ target: { repo: "o/r" } }).includes("## Worker rules"), false, "the context holds no worker rules heading");
  const template = readFileSync("agents/templates/coordinator.md", "utf8");
  assert.ok(template.includes("Dispatch a dev-loops child by its bare agent type (`developer`, `fixer`, `review`, `judge`) when `loop claude-launch` rendered an override for that role."));
  assert.ok(TEMPLATE_WORKER_RULES.includes("OPS-NO-INLINE-INTERPRETER"));
});

test("C6a a --tmp-root outside the listed checkouts refuses, since the pointer cannot reach it", async () => {
  await withDirs(async (ctx) => {
    const other = await mkdtemp(path.join(os.tmpdir(), "coordinator-elsewhere-"));
    try {
      const { result, out } = await emit({ ...ctx, tmp: other }, "claude", "queue");
      assert.equal(result.code, 1);
      assert.match(out.error, /not a checkout's tmp root/);
      assert.equal(existsSync(path.join(other, "coordinator-work-orders")), false);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

test("C6a a plan that lost its workOrder refuses with the integrity refusal, not a TypeError", async () => {
  await withDirs(async (ctx) => {
    const out = (await emit(ctx, "claude", "queue")).out;
    const plan = JSON.parse(readFileSync(out.planPath, "utf8"));
    delete plan.workOrder;
    await writeFile(out.planPath, JSON.stringify(plan));
    await assert.rejects(pullWorkOrder({ ref: out.workOrderRef, digest: out.workOrderDigest, execution: out.executionIdentity, tmpRoots: [ctx.tmp], receiptTmpRoot: ctx.dir }), { refusal: "local_materialization_integrity_failure" });
  });
});

test("C6a the exact Codex alias pointer pulls its order with no --tmp-root added", async () => {
  await withDirs(async (ctx) => {
    const result = await runNode(path.resolve("cli/index.mjs"), ["loop", "coordinator-work-order", "--input", ctx.input, "--repo", "o/r", "--harness", "codex", "--entry", "queue"], { cwd: ctx.dir });
    assert.equal(result.code, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    const command = /`dev-loops-run --repo-root \S+ (scripts\/github\/pull-work-order\.mjs [^`]+)`/.exec(out.dispatchPrompt)[1].split(" ");
    assert.equal(command.includes("--tmp-root"), false);
    const pull = await runNode(path.resolve(command[0]), command.slice(1), { cwd: ctx.dir });
    assert.equal(pull.code, 0, pull.stderr);
    assert.equal(pull.stdout, await readFile(orderFile(out), "utf8"));
  });
});

test("C6a the subagent dev-loop contract row pins fresh and resumed entries, the startup-output path and no loop startup", () => {
  const row = readFileSync(path.resolve("skills/docs/main-agent-contract.md"), "utf8").split("\n").find((l) => l.startsWith("| `subagent dev-loop`"));
  assert.ok(row, "row present");
  assert.match(row, /resumed queue and direct entries/);
  assert.match(row, /startup-output path/);
  assert.match(row, /never runs `loop startup`/);
  assert.match(row, /A fresh entry \(an issue or PR target with no startup output yet\) emits the coordinator work order with `scripts\/loop\/emit-coordinator-work-order\.mjs --entry fresh --harness <claude or pi or codex> --repo <owner\/name> \(--issue <n> or --pr <n> or --spike <path> or --plan-file <path> or --lightweight --lightweight-text <text>\)`/);
  assert.match(row, /dispatch whose prompt is not the pointer is denied with the emitter command to run/);
});

test("C6b the coordinator template reports the startup-output path in its hand-back", () => {
  const agent = readFileSync(path.resolve("agents/templates/coordinator.md"), "utf8");
  assert.match(agent, /report that startup-output path in your hand-back/);
});

test("Claude coordinator dispatch carries the dev-loop model resolved from the consumer .devloops; zero config adds none", async () => {
  await withDirs(async (ctx) => {
    const zero = (await emit(ctx, "claude", "direct")).out;
    assert.equal("model" in zero.dispatchPayload, false);
    await writeFile(path.join(ctx.dir, ".devloops"), JSON.stringify({ version: 1, models: { tiers: { low: { claude: "sonnet" } }, roleTiers: { "dev-loop": "low" } } }));
    const { result, out } = await emit(ctx, "claude", "direct");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(out.dispatchPayload.model, "sonnet");
    assert.equal(out.workOrderDigest, zero.workOrderDigest);
    for (const harness of ["pi", "codex"]) assert.equal("model" in (await emit(ctx, harness, "direct")).out.dispatchPayload, false, harness);
  });
});

test("Pi coordinator dispatch carries the dev-loop Pi model from the consumer .devloops; zero config adds none (#4169)", async () => {
  await withDirs(async (ctx) => {
    assert.equal("model" in (await emit(ctx, "pi", "direct")).out.dispatchPayload, false);
    await writeFile(path.join(ctx.dir, ".devloops"), JSON.stringify({ version: 1, models: { tiers: { low: { pi: "pi-low" } }, roleTiers: { "dev-loop": "low" } } }));
    const { result, out } = await emit(ctx, "pi", "direct");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(out.dispatchPayload.model, "pi-low");
  });
});

test("an invalid .devloops refuses a fresh Pi emission, and the next emission with a valid file succeeds (#4169)", async () => {
  await withDirs(async ({ dir, tmp }) => {
    const args = ["--entry", "fresh", "--harness", "pi", "--repo", "o/r", "--issue", "42", "--tmp-root", tmp];
    await writeFile(path.join(dir, ".devloops"), "{ not json");
    const refused = await runNode(script, args, { cwd: dir });
    assert.equal(refused.code, 1);
    assert.equal(JSON.parse(refused.stdout).ok, false);
    assert.match(JSON.parse(refused.stdout).error, /config_load_failed/);
    assert.equal(existsSync(tmp), false);
    await writeFile(path.join(dir, ".devloops"), JSON.stringify({ version: 1, models: { roles: { "dev-loop": "pi-dev-loop" } } }));
    const emitted = await runNode(script, args, { cwd: dir });
    assert.equal(emitted.code, 0, emitted.stderr);
    assert.equal(JSON.parse(emitted.stdout).dispatchPayload.model, "pi-dev-loop");
  });
});

test("--operator-focus-file stores a normalized copy and operatorFocus on the fresh, queue and direct entries", async () => {
  await withDirs(async (ctx) => {
    const focusFile = path.join(ctx.dir, "focus.json");
    await writeFile(focusFile, JSON.stringify({ round: "Ship  the <fix>", items: [{ fingerprint: "fp1", decision: "defer" }] }));
    const entries = [["fresh", ["--issue", "42"]], ["queue", ["--input", ctx.input]], ["direct", ["--input", ctx.input]]];
    for (const [entry, args] of entries) {
      const base = ["--entry", entry, "--harness", "claude", "--repo", "o/r", "--tmp-root", ctx.tmp, ...args];
      const plain = JSON.parse((await runNode(script, base, { cwd: ctx.dir })).stdout);
      assert.equal(Object.hasOwn(JSON.parse(await readFile(plain.planPath, "utf8")).workOrder, "operatorFocus"), false);
      const emitted = await runNode(script, [...base, "--operator-focus-file", focusFile], { cwd: ctx.dir });
      assert.equal(emitted.code, 0, emitted.stderr);
      const out = JSON.parse(emitted.stdout);
      const { operatorFocus } = JSON.parse(await readFile(out.planPath, "utf8")).workOrder;
      assert.deepEqual({ round: operatorFocus.round, items: operatorFocus.items }, { round: "Ship the fix", items: [{ fingerprint: "fp1", decision: "defer" }] });
      assert.deepEqual(JSON.parse(await readFile(operatorFocus.path, "utf8")), { round: "Ship the fix", items: operatorFocus.items });
      assert.notEqual(out.workOrderDigest, plain.workOrderDigest, entry);
      // The same focus bytes give the same digest and unit.
      const again = JSON.parse((await runNode(script, [...base, "--operator-focus-file", focusFile], { cwd: ctx.dir })).stdout);
      assert.equal(again.workOrderDigest, out.workOrderDigest);
      assert.equal(again.workOrderRef, out.workOrderRef);
      // Changed focus bytes are another unit that supersedes the earlier one.
      await writeFile(focusFile, JSON.stringify({ round: "Another decision" }));
      const changed = JSON.parse((await runNode(script, [...base, "--operator-focus-file", focusFile], { cwd: ctx.dir })).stdout);
      assert.notEqual(changed.workOrderDigest, out.workOrderDigest);
      assert.notEqual(changed.workOrderRef, out.workOrderRef);
      const pull = await runNode(path.resolve("scripts/github/pull-work-order.mjs"), [out.executionIdentity, "--tmp-root", ctx.tmp], { cwd: ctx.dir });
      assert.equal(JSON.parse(pull.stdout).refusal, "dispatch_reference_mismatch", entry);
      await writeFile(focusFile, JSON.stringify({ round: "Ship  the <fix>", items: [{ fingerprint: "fp1", decision: "defer" }] }));
    }
  });
});

test("--operator-focus-file refuses an empty value with a recovery", async () => {
  await withDirs(async (ctx) => {
    const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--issue", "42", "--tmp-root", ctx.tmp, "--operator-focus-file", ""], { cwd: ctx.dir });
    assert.equal(result.code, 1);
    const refusal = JSON.parse(result.stdout);
    assert.match(refusal.error, /must not be an empty value/);
    assert.match(refusal.recovery, /omit the flag/);
    assert.equal(existsSync(path.join(ctx.tmp, "coordinator-work-orders")), false);
  });
});

test("--operator-focus-file refuses a malformed file before materialization, and refuses without --harness", async () => {
  await withDirs(async (ctx) => {
    const focusFile = path.join(ctx.dir, "focus.json");
    for (const body of ["{nope", JSON.stringify({ round: "x", extra: 1 })]) {
      await writeFile(focusFile, body);
      const result = await runNode(script, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--issue", "42", "--tmp-root", ctx.tmp, "--operator-focus-file", focusFile], { cwd: ctx.dir });
      assert.equal(result.code, 1);
      const refusal = JSON.parse(result.stdout);
      assert.equal(refusal.refusal, "invalid_operator_focus");
      assert.match(refusal.error, /GATE-EXEC-OPERATOR-FOCUS/);
      assert.match(refusal.recovery, /gate check-operator-focus --operator-focus-file .*fix the file, then emit again/);
      assert.equal(existsSync(path.join(ctx.tmp, "coordinator-work-orders")), false);
    }
    const bare = await runNode(script, ["--input", ctx.input, "--repo", "o/r", "--operator-focus-file", focusFile], { cwd: ctx.dir });
    assert.equal(bare.code, 1);
    assert.match(JSON.parse(bare.stdout).error, /needs --harness and --entry/);
  });
});
