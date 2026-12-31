import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { mock, test } from "bun:test";
import { loadDevLoopConfig } from "@dev-loops/core/config";
import { addLocalOrigin, initGitFixture, runGitFixture, runNode, withTempDir, writeGhStub } from "../_helpers.mjs";
import { materializationHash, pullReceiptPath, pullWorkOrder, templateReceiptPath, WORK_ORDER_ROLES } from "../../scripts/github/_work-order-protocol.mts";
import { captureDiffFromBase } from "../../scripts/lib/git-delta.mts";
import { readSizeOutcome, resolveHeadAngles } from "../../scripts/github/_gate-angles.mts";
import { evaluatePrSizeBudget } from "../../scripts/loop/check-size-budget.mts";
import { buildImplementationBrief } from "../../scripts/loop/implementation-brief.mts";
import { resolveImplementationAngles } from "../../scripts/loop/_self-check-items.mts";
import { lintSpec } from "../../scripts/loop/spec-lint.mts";
import "../../scripts/loop/emit-worker-work-order.mts";

const emitter = path.resolve("scripts/loop/emit-worker-work-order.mts");
const puller = path.resolve("scripts/github/pull-work-order.mts");
const verifier = path.resolve("scripts/loop/verify-worker-handback.mts");
const spec = "\n## Objective\n\nPreserve the complete scope.\n\n## In scope\n\nWorker dispatch.\n\n## Acceptance criteria\n\n- [ ] Return the scope.\n\n## Definition of done\n\n- [ ] Targeted checks pass.\n\n## Non-goals\n\n- Scope edits.\n\n";

test("refiner help excludes implementation-only --paths and the parser rejects it", async () => {
  const help = await runNode(emitter, ["--help"]);
  assert.match(help.stdout, /--paths is implementation-only/);
  const result = await runNode(emitter, ["--role", "refiner", "--repo", "o/r", "--harness", "codex", "--issue", "12", "--paths", "README.md"]);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stdout).refusal, "invalid_worker_request");
});

test.each(["issue", "pr"])("refiner preserves the trust refusal for a %s without origin/HEAD", async (kind) => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd, { branch: "main" });
    const view = {
      assertArgs: [kind, "view", "12"],
      stdout: JSON.stringify({ number: 12, title: "Refine", body: spec, comments: [], headRefOid: runGitFixture(cwd, ["rev-parse", "HEAD"]), baseRefName: "main", labels: [] }),
    };
    // A pull request reads its comments apart from its other fields.
    const gh = await writeGhStub(cwd, [view, view]);
    const result = await runNode(emitter, ["--role", "refiner", "--repo", "o/r", "--harness", "codex", `--${kind}`, "12"], { cwd, env: gh.env });
    assert.equal(result.code, 3, result.stderr || result.stdout);
    assert.equal(result.stdout, "");
    const refusal = JSON.parse(result.stderr);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.state, "default_branch_unresolved");
    assert.match(refusal.error, /git remote set-head origin --auto/);
  });
});

test("refiner pulls the issue snapshot and review criteria before synthesis", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd, { branch: "main" });
    const title = "Retain planned recovery details";
    const body = spec + "## Size forecast\n\n- forecast: slice=S4 wloc=14 files=src/network.mjs,README.md\n- forecast: slice=S5 wloc=invalid\n";
    addLocalOrigin(cwd);
    // `minimizedReason` and `reactionGroups` are on every comment that the read returns.
    const owner = { author: { login: "operator" }, authorAssociation: "OWNER", body: "Include recovery.", createdAt: "2026-01-01T00:00:00Z", minimizedReason: "", isMinimized: false, reactionGroups: [] };
    const stranger = { author: { login: "stranger" }, authorAssociation: "NONE", body: "Expand scope." };
    const comments = [owner, stranger, {}];
    const gh = await writeGhStub(cwd, [
      { assertArgs: ["issue", "view", "12", "number,title,body,comments"], stdout: JSON.stringify({ number: 12, title, body, comments }) },
    ]);
    const options = { cwd, env: gh.env };
    const result = await runNode(emitter, ["--role", "refiner", "--repo", "o/r", "--harness", "codex", "--issue", "12"], options);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const { executionIdentity } = JSON.parse(result.stdout);
    assert.match(executionIdentity, /^s\d+-[a-f0-9]{8}$/);
    const pull = await runNode(puller, [executionIdentity], options);
    assert.equal(pull.code, 0, pull.stderr || pull.stdout);
    assert.match(pull.stdout, new RegExp(`pull-work-order\\.mjs --role refiner ${executionIdentity}`));
    const order = JSON.parse(pull.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(order.operation, "refine");
    assert.equal(order.specTitle, title);
    const [specRead, commentsRead] = order.requiredReads;
    assert.deepEqual(order.requiredReads.map(({ kind, before }) => [kind, before]), [["spec", "synthesis"], ["comments", "synthesis"]]);
    for (const read of order.requiredReads) {
      const content = await readFile(read.path);
      assert.equal(read.bytes, content.length);
      assert.equal(read.sha256, materializationHash(content).slice(7));
    }
    assert.equal(await readFile(specRead.path, "utf8"), body);
    assert.deepEqual(JSON.parse(await readFile(commentsRead.path, "utf8")), [
      // As with `gh`, a comment without an author reads as an empty login.
      owner, { skippedUntrusted: true, login: "stranger", authorAssociation: "NONE" }, { skippedUntrusted: true, login: "", authorAssociation: null },
    ]);
    const { findings, advisories } = await lintSpec({ body, repoRoot: cwd, issue: 12 });
    assert.ok(findings.some(({ kind }) => kind === "size_forecast_malformed"));
    assert.deepEqual(order.findings, findings);
    assert.deepEqual(order.advisories, advisories);
    const { config } = await loadDevLoopConfig({ repoRoot: cwd });
    assert.deepEqual(order.angleSelection, await resolveImplementationAngles(config, { plannedPaths: ["src/network.mjs", "README.md"] }, cwd));
    const verify = () => runNode(verifier, ["--role", "refiner", executionIdentity], options);
    assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_missing");
    const template = await runNode(puller, ["--role", "refiner", executionIdentity], options);
    assert.equal(template.code, 0, template.stderr || template.stdout);
    assert.match(template.stdout, /Finding kinds: unknown_rule_id/);
    assert.match(template.stdout, /\| Undocumented hard-to-reverse decision \|/);
    assert.match(template.stdout, /### Angle: threat-model\b/);
    assert.doesNotMatch(template.stdout, /## Commit form/);
    assert.equal((await verify()).code, 0);
    await writeFile(commentsRead.path, "[]");
    for (const args of [[executionIdentity], ["--role", "refiner", executionIdentity]]) {
      const tampered = await runNode(puller, args, options);
      assert.equal(tampered.code, 1);
      assert.equal(JSON.parse(tampered.stdout).refusal, "local_materialization_integrity_failure");
    }
  });
});

test.each([true, false])("refiner trusts default branch reviewers on a title-only PR (empty comments: %s)", async (empty) => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd, { branch: "main" });
    const title = "Recover pending uploads after restart";
    await writeFile(path.join(cwd, ".devloops"), "version: 1\ntrust:\n  reviewers: [reviewer]\n");
    runGitFixture(cwd, ["add", ".devloops"]);
    runGitFixture(cwd, ["commit", "-m", "Trust reviewer"]);
    addLocalOrigin(cwd);
    await writeFile(path.join(cwd, ".devloops"), "version: 1\ntrust:\n  reviewers: [stranger]\n");
    const read = { isMinimized: false, minimizedReason: "", reactionGroups: [] };
    const member = { author: { login: "maintainer" }, authorAssociation: "MEMBER", body: "Keep scope.", ...read };
    const reviewer = { author: { login: "reviewer" }, authorAssociation: "NONE", body: "Confirm scope.", ...read };
    const comments = empty ? [] : [member, reviewer, { author: { login: "stranger" }, authorAssociation: "NONE", body: "Expand scope." }];
    const body = "";
    const stdout = JSON.stringify({ number: 34, title, body, comments, headRefOid: runGitFixture(cwd, ["rev-parse", "HEAD"]), closingIssuesReferences: [], baseRefName: "main", labels: [] });
    const gh = await writeGhStub(cwd, [
      { assertArgs: ["pr", "view", "34", "number,body,baseRefName,headRefOid,labels,title"], stdout },
      { assertArgs: ["pr", "view", "34", "comments"], stdout },
    ]);
    const options = { cwd, env: gh.env };
    const result = await runNode(emitter, ["--role", "refiner", "--repo", "o/r", "--harness", "pi", "--pr", "34"], options);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const { executionIdentity, dispatchPayload, dispatchPrompt } = JSON.parse(result.stdout);
    assert.deepEqual(dispatchPayload, { agent: "refiner", task: dispatchPrompt });
    const pull = await runNode(puller, [executionIdentity], options);
    assert.equal(pull.code, 0, pull.stderr || pull.stdout);
    const order = JSON.parse(pull.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(order.specSource, "pr_body");
    assert.equal(order.specTitle, title);
    const [specRead, commentsRead] = order.requiredReads;
    assert.equal(await readFile(specRead.path, "utf8"), body);
    assert.deepEqual(JSON.parse(await readFile(commentsRead.path, "utf8")), empty ? [] : [
      member, reviewer, { skippedUntrusted: true, login: "stranger", authorAssociation: "NONE" },
    ]);
  });
});

// One test per role: each role starts many child processes and needs its own time budget.
test.each([
  ["developer", "--issue", "12", "issue"],
  ["docs", "--pr", "34", "pr_body"],
  ["quality", "--plan-file", "plan.md", "plan_file"],
])("%s worker emission resolves the referenced spec and pins the same projection as the builder", async (role, flag, value, source) => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const gh = await writeGhStub(cwd, [
      { assertArgs: ["issue", "view", "12"], stdout: JSON.stringify({ number: 12, body: spec }) },
      { assertArgs: ["pr", "view", "34"], stdout: JSON.stringify({ number: 34, body: spec, headRefOid: runGitFixture(cwd, ["rev-parse", "HEAD"]), closingIssuesReferences: [], baseRefName: "", labels: [] }) },
    ], { matchMode: "claims" });
    const options = { cwd, env: gh.env };
    const result = await runNode(emitter, ["--role", role, "--repo", "o/r", "--harness", "codex", flag, value, "--paths", "plan.md"], options);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const emitted = JSON.parse(result.stdout);
    assert.equal(emitted.dispatchPayload.message, emitted.dispatchPrompt);
    assert.ok(!emitted.dispatchPrompt.includes("Preserve"));

    const plain = await runNode(puller, [emitted.executionIdentity], options);
    assert.equal(plain.code, 0, plain.stderr || plain.stdout);
    const order = JSON.parse(plain.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(order.specSource, source);
    assert.equal(await readFile(order.requiredReads[0].path, "utf8"), spec);
    assert.deepEqual(order.brief, await buildImplementationBrief({ body: spec, repoRoot: cwd, paths: ["plan.md"] }));
    for (const key of ["selfCheck", "workerRules", "commit", "requiredReads"]) assert.equal(Object.hasOwn(order.brief, key), false, key);

    const verify = (...selectors) => runNode(verifier, ["--role", role, emitted.executionIdentity, ...selectors], options);
    const contextReceipt = pullReceiptPath(path.join(cwd, "tmp"), emitted.workOrderRef, emitted.executionIdentity);
    const templateReceipt = templateReceiptPath(path.join(cwd, "tmp"), emitted.workOrderRef, emitted.executionIdentity);
    const contextText = await readFile(contextReceipt, "utf8");
    assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_missing");
    const missing = await verify("--jq", ".reason");
    assert.equal(missing.code, 1);
    assert.equal(missing.stdout.trim(), "template_receipt_missing");
    const bound = await runNode(puller, ["--role", role, emitted.executionIdentity], options);
    assert.equal(bound.code, 0, bound.stderr || bound.stdout);
    assert.match(bound.stdout, /structural-quality\.md/);
    assert.match(bound.stdout, /changes\/README\.md/);
    assert.match(bound.stdout, /<type>\(<scope>\)/);
    assert.match(bound.stdout, /omit coauthor trailers/i);
    if (role === "developer") {
      assert.match(bound.stdout, /before (?:the|your) first edit[^\n]*pinned spec[^\n]*brief/i);
      assert.match(bound.stdout, /PRE-PR-DEVELOPER-SELF-CHECK/);
      assert.match(bound.stdout, /search forms your role permits/);
    }
    if (role === "docs") assert.match(bound.stdout, /review mode is read-only/i);
    if (role === "quality") assert.match(bound.stdout, /repository-setting follow-ups/i);
    if (role === "developer" || role === "quality") assert.match(bound.stdout, /apply `instruction\.correction` inside the spec and the order's paths, run each `instruction\.commands` entry as written and report each pass or fail outcome[^\n]*widens no path, role or validation authority/);
    assert.ok(order.angleSelection.draft_gate.length > 0);
    assert.ok(order.angleSelection.pre_approval_gate.length > 0);
    assert.match(bound.stdout, /### Angle: threat-model\b/);
    assert.doesNotMatch(plain.stdout, /### Angle:/, "template prompts stay out of the execution context");
    assert.equal((await verify()).code, 0);
    const accepted = await verify("--fields", "ok");
    assert.equal(accepted.code, 0);
    assert.equal(accepted.stdout.trim(), "true");
    const template = JSON.parse(await readFile(templateReceipt, "utf8"));
    await writeFile(templateReceipt, JSON.stringify({ ...template, templateDigest: "mismatch" }));
    assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_mismatch");
    await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), templateDigest: "mismatch" }));
    assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_mismatch", "two matching receipts still need the emitted digest");
    await writeFile(templateReceipt, JSON.stringify(template));
    const executionDir = path.dirname(order.requiredReads[0].path);
    const contextFile = path.join(executionDir, "context.md");
    const context = await readFile(contextFile, "utf8");
    const refused = async () => {
      const { reason, recovery } = JSON.parse((await verify()).stdout);
      assert.deepEqual({ reason, recovery }, { reason: "materialization_mismatch", recovery: "re-emit the context with its emitter, then dispatch the new pointer" });
    };
    for (const hash of [undefined, "mismatch"]) {
      await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), materializationHash: hash }));
      await refused();
    }
    // A context another renderer text produced, as the pull of that time stored and receipted it.
    const older = context.replace("# Worker execution context", "# Older renderer text");
    assert.notEqual(older, context);
    await writeFile(contextFile, older);
    await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), materializationHash: materializationHash(older) }));
    assert.equal((await verify()).code, 0);
    await writeFile(contextReceipt, contextText);
    await refused(); // context.md changed after the pull
    await rm(contextFile);
    await refused();
    await writeFile(contextFile, context);
    const planFile = path.join(path.dirname(executionDir), "current.json");
    const planText = await readFile(planFile, "utf8");
    const plan = JSON.parse(planText);
    plan.workOrder.target.checkout = path.join(cwd, "elsewhere");
    await writeFile(planFile, JSON.stringify(plan));
    await refused();
    await writeFile(planFile, planText);
    await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), workOrderDigest: "mismatch" }));
    assert.equal(JSON.parse((await verify()).stdout).reason, "digest_mismatch");
    await rm(contextReceipt);
    assert.equal(JSON.parse((await verify()).stdout).reason, "receipt_missing");

    if (role !== "quality") return;
    await writeFile(path.join(cwd, "plan.md"), spec + "\n");
    const changed = await runNode(emitter, ["--role", "quality", "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md", "--paths", "plan.md"], options);
    assert.equal(changed.code, 0, changed.stderr || changed.stdout);
    const { executionIdentity, workOrderDigest } = JSON.parse(changed.stdout);
    assert.notEqual(workOrderDigest, emitted.workOrderDigest);
    const replaced = await runNode(puller, [emitted.executionIdentity], { cwd });
    assert.equal(JSON.parse(replaced.stdout).refusal, "dispatch_reference_mismatch");
    const changedPull = await runNode(puller, [executionIdentity], { cwd });
    assert.equal(changedPull.code, 0, changedPull.stderr || changedPull.stdout);
    const changedOrder = JSON.parse(changedPull.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(await readFile(changedOrder.requiredReads[0].path, "utf8"), spec + "\n");
  });
});

test("PR worker uses the committed diff, base and gate:full label from the PR", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd, { branch: "integration" });
    runGitFixture(cwd, ["checkout", "-qb", "implementation"]);
    await writeFile(path.join(cwd, "network.mjs"), "export const response = await fetch(url);\n");
    runGitFixture(cwd, ["add", "network.mjs"]);
    runGitFixture(cwd, ["commit", "-qm", "add network code"]);
    const checkoutHead = runGitFixture(cwd, ["rev-parse", "HEAD"]);
    const pr = { number: 34, body: spec, baseRefName: "integration", labels: [{ name: "gate:full" }] };
    const gh = await writeGhStub(cwd, [runGitFixture(cwd, ["rev-parse", "integration"]), "", checkoutHead].map((headRefOid) => ({
      assertArgs: ["pr", "view", "34", "number,body,baseRefName,headRefOid,labels"],
      stdout: JSON.stringify({ ...pr, headRefOid }),
    })));
    const options = { cwd, env: gh.env };
    const args = ["--role", "developer", "--repo", "o/r", "--harness", "codex", "--pr", "34", "--paths", "ignored.md"];
    for (const reason of [/current PR head/u, /no headRefOid/u]) {
      const refused = await runNode(emitter, args, options);
      assert.equal(refused.code, 1, refused.stderr);
      const refusal = JSON.parse(refused.stdout);
      assert.equal(refusal.refusal, "invalid_worker_checkout");
      assert.match(refusal.error, reason);
      assert.match(refusal.recovery, /PR head/u);
      await assert.rejects(readFile(path.join(cwd, "tmp", "work-order-executions")), { code: "ENOENT" });
    }
    const emitted = await runNode(emitter, args, options);
    assert.equal(emitted.code, 0, emitted.stderr);
    const { executionIdentity } = JSON.parse(emitted.stdout);
    const plain = await runNode(puller, [executionIdentity], options);
    assert.equal(plain.code, 0, plain.stderr);
    const order = JSON.parse(plain.stdout.split("\n```json\n").at(-1).slice(0, -5));
    const { config } = await loadDevLoopConfig({ repoRoot: cwd });
    const diff = captureDiffFromBase("integration", { repoRoot: cwd });
    const sizeOutcome = await readSizeOutcome({ base: "integration", repoRoot: cwd }, { evaluateSize: evaluatePrSizeBudget });
    for (const gate of ["draft_gate", "pre_approval_gate"]) {
      const { recommendedAngles } = await resolveHeadAngles(config, gate, { diff, fullLabel: true, sizeOutcome, checkFloors: true, seamInput: { gate } }, cwd);
      assert.deepEqual(order.angleSelection[gate], recommendedAngles);
    }
    assert.equal(Object.hasOwn(order.angleSelection, "conditional"), false);
    assert.ok(order.angleSelection.draft_gate.includes("threat-model"));
  });
});

test("first issue-less worker pins the draft body from its pulled coordinator context", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    const body = spec.trim();
    const start = await runNode(path.resolve("scripts/loop/emit-coordinator-work-order.mts"),
      ["--entry", "fresh", "--repo", "o/r", "--harness", "codex", "--lightweight", "--lightweight-text", body], { cwd });
    assert.equal(start.code, 0, start.stderr);
    const { executionIdentity } = JSON.parse(start.stdout);
    const emit = (repo, ref) => runNode(emitter, ["--role", "developer", "--repo", repo, "--harness", "codex", "--lightweight-context", ref], { cwd });
    assert.equal((await emit("o/r", executionIdentity)).code, 1);
    for (const args of [[executionIdentity], ["--role", "coordinator", executionIdentity]]) {
      const pull = await runNode(puller, args, { cwd });
      assert.equal(pull.code, 0, pull.stderr);
    }
    assert.equal((await emit("o/other", executionIdentity)).code, 1);
    assert.equal((await emit("o/r", body)).code, 1);
    const worker = await emit("o/r", executionIdentity);
    assert.equal(worker.code, 0, worker.stderr);
    const pull = await runNode(puller, [JSON.parse(worker.stdout).executionIdentity], { cwd });
    assert.equal(pull.code, 0, pull.stderr);
    const order = JSON.parse(pull.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(order.specSource, "pr_body");
    assert.equal(order.specRef, executionIdentity);
    assert.equal(await readFile(order.requiredReads[0].path, "utf8"), body);
  });
});

test("worker plans must resolve to regular files inside the checkout", async () => {
  await withTempDir(async (dir) => {
    const cwd = path.join(dir, "repo");
    await mkdir(cwd);
    initGitFixture(cwd);
    await writeFile(path.join(dir, "outside.md"), spec);
    await symlink("../outside.md", path.join(cwd, "escape-link.md"));
    await mkdir(path.join(cwd, "plan-directory"));
    for (const plan of ["../outside.md", "escape-link.md", "plan-directory"]) {
      const result = await runNode(emitter, ["--role", "developer", "--repo", "o/r", "--harness", "codex", "--plan-file", plan], { cwd });
      assert.equal(result.code, 1, plan);
      assert.equal(JSON.parse(result.stdout).refusal, "invalid_spec", plan);
    }
  });
});

test("late context and template pulls cannot replace the next execution's receipts", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const role = "developer";
    const emit = async () => {
      const result = await runNode(emitter, ["--role", role, "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md"], { cwd });
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout).executionIdentity;
    };
    const tmp = path.join(cwd, "tmp");
    const pull = (execution, templateRole) => pullWorkOrder({ execution, templateRole, cwd, tmpRoots: [tmp], receiptTmpRoot: tmp });
    const adapter = WORK_ORDER_ROLES.get(role);
    const { locate } = adapter;
    for (const templateRole of [undefined, role]) {
      const old = await emit();
      let next;
      adapter.locate = async (query) => {
        const unit = await locate(query);
        adapter.locate = locate;
        next = await emit();
        await pull(next);
        await pull(next, role);
        return unit;
      };
      try {
        await pull(old, templateRole);
      } finally {
        adapter.locate = locate;
      }
      const result = await runNode(verifier, ["--role", role, next], { cwd });
      assert.equal(result.code, 0, result.stdout);
    }
  });
});

test.each([["codex", true], ["claude", false]])("a %s developer emission pins the harness key and Codex setup only for Codex", async (harness, isCodex) => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const emitted = await runNode(emitter, ["--role", "developer", "--repo", "o/r", "--harness", harness, "--plan-file", "plan.md"], { cwd });
    assert.equal(emitted.code, 0, emitted.stderr || emitted.stdout);
    const { executionIdentity } = JSON.parse(emitted.stdout);
    const context = await runNode(puller, [executionIdentity], { cwd });
    assert.equal(context.code, 0, context.stderr || context.stdout);
    assert.equal(context.stdout.includes('"harness:codex"'), isCodex, "the template keys carry harness:codex only for Codex");
    const template = await runNode(puller, ["--role", "developer", executionIdentity], { cwd });
    assert.equal(template.code, 0, template.stderr || template.stdout);
    assert.equal(template.stdout.includes("### OPS-CODEX-RUNTIME-SETUP"), isCodex, "the bound template holds the Codex setup rule only for Codex");
  });
});

test("the context pull uses the stored projection even if the brief builder throws", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const emitted = await runNode(emitter, ["--role", "developer", "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md"], { cwd });
    assert.equal(emitted.code, 0, emitted.stderr || emitted.stdout);
    const { executionIdentity } = JSON.parse(emitted.stdout);
    const original = buildImplementationBrief;
    mock.module("../../scripts/loop/implementation-brief.mts", () => ({
      buildImplementationBrief() { throw new Error("the pull must never rebuild the brief"); },
    }));
    try {
      const tmp = path.join(cwd, "tmp");
      const { workOrderText } = await pullWorkOrder({ execution: executionIdentity, cwd, tmpRoots: [tmp], receiptTmpRoot: tmp });
      assert.match(workOrderText, /"brief": \{/);
    } finally {
      mock.module("../../scripts/loop/implementation-brief.mts", () => ({ buildImplementationBrief: original }));
    }
  });
});

function claudeHook(kind, cwd, tool_input, agent_id, agent_type = "developer") {
  const tool_name = kind === "bash" ? "Bash" : "Edit";
  const hook = path.resolve(kind === "bash" ? ".claude/hooks/pre-tool-use-bash-gate.mjs" : ".claude/hooks/pre-tool-use-write-guard.mjs");
  const result = spawnSync(process.execPath, [hook], {
    cwd, input: JSON.stringify({ tool_name, tool_input, cwd, agent_type, agent_id }),
    encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision ?? "allow" : "allow";
}

test("Claude Edit refuses a prose-only developer, another agent's pull and another branch", async () => {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    initGitFixture(root, { branch: "main" });
    const checkout = path.join(root, "implementation");
    runGitFixture(root, ["worktree", "add", "-qb", "implementation", checkout]);
    await writeFile(path.join(checkout, "plan.md"), spec);
    const args = ["--role", "developer", "--repo", "o/r", "--harness", "claude", "--plan-file", "plan.md"];
    const edit = (agent, target = checkout) => claudeHook("write", checkout, { file_path: path.join(target, "product.mjs") }, agent);
    assert.equal(edit("ac418b97"), "deny", "a prose-only start grants no edit");

    const emission = await runNode(emitter, args, { cwd: checkout });
    assert.equal(emission.code, 0, emission.stderr || emission.stdout);
    const { dispatchPrompt, executionIdentity, workOrderRef } = JSON.parse(emission.stdout);
    const contextLine = dispatchPrompt.match(/`([^`]+)`/)[1];
    assert.ok(contextLine.startsWith(`dev-loops-run --repo-root ${checkout} `), "the pointer selects the worktree's puller");
    assert.equal(claudeHook("bash", checkout, { command: `${contextLine}; :` }, "agent-a"), "deny");
    const context = await runNode(puller, [executionIdentity], { cwd: checkout });
    assert.equal(context.code, 0, context.stderr || context.stdout);
    const templateLine = context.stdout.match(/`([^`]+)`/)[1];
    assert.equal(claudeHook("bash", checkout, { command: templateLine }, "agent-a"), "allow");
    assert.equal((await runNode(puller, ["--role", "developer", executionIdentity], { cwd: checkout })).code, 0);
    assert.equal(edit("agent-a"), "deny", "a modified context command records no binding");
    assert.equal(claudeHook("bash", checkout, { command: contextLine }, "agent-a"), "allow");
    assert.equal((await runNode(puller, [executionIdentity], { cwd: checkout })).code, 0);
    assert.equal(edit("agent-a"), "allow");
    assert.equal(claudeHook("bash", checkout, { command: templateLine }, "foreign", "otherplugin:developer"), "allow");
    assert.equal(edit("agent-a"), "allow", "a third-party role cannot replace the bound agent's marker");
    assert.equal(edit("agent-b"), "deny");
    assert.equal(edit("agent-a", root), "deny");
    const unitPath = path.join("tmp", "worker-work-orders", workOrderRef.replace(":", "-"));
    const retained = JSON.parse(await readFile(path.join(root, unitPath, "current.json"), "utf8"));
    const linked = path.join(checkout, unitPath, executionIdentity);
    await mkdir(linked, { recursive: true });
    const originalSpec = retained.workOrder.requiredReads[0].path;
    const linkedSpec = path.join(linked, "spec.md");
    retained.workOrder.requiredReads[0].path = linkedSpec;
    await writeFile(path.join(linked, "context.md"), context.stdout.replace(originalSpec, linkedSpec));
    await writeFile(linkedSpec, await readFile(originalSpec));
    await writeFile(path.join(checkout, unitPath, "current.json"), JSON.stringify(retained));

    const replacement = await runNode(emitter, args, { cwd: checkout });
    assert.equal(replacement.code, 0, replacement.stderr || replacement.stdout);
    assert.equal(edit("agent-a"), "deny", "same-head replacement revokes earlier bindings");
    const stalePull = await runNode(puller, [executionIdentity], { cwd: checkout });
    assert.equal(JSON.parse(stalePull.stdout).refusal, "dispatch_reference_mismatch");
    const staleHandback = await runNode(verifier, ["--role", "developer", executionIdentity], { cwd: checkout });
    assert.equal(JSON.parse(staleHandback.stdout).reason, "dispatch_reference_mismatch");
  });
});

test("Claude Edit grants a developer of a second repository whose pulls name --repo-root", async () => {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    const repoA = path.join(root, "a");
    const repoB = path.join(root, "b");
    await mkdir(repoA);
    await mkdir(repoB);
    initGitFixture(repoA, { branch: "main" });
    initGitFixture(repoB, { branch: "main" });
    const checkout = path.join(repoB, "implementation");
    runGitFixture(repoB, ["worktree", "add", "-qb", "implementation", checkout]);
    await writeFile(path.join(checkout, "plan.md"), spec);
    const emission = await runNode(emitter, ["--role", "developer", "--repo", "o/r", "--harness", "claude", "--plan-file", "plan.md"], { cwd: checkout });
    assert.equal(emission.code, 0, emission.stderr || emission.stdout);
    const { dispatchPrompt, executionIdentity } = JSON.parse(emission.stdout);
    const contextLine = dispatchPrompt.match(/`([^`]+)`/)[1];
    const templateLine = `dev-loops-run --repo-root ${checkout} scripts/github/pull-work-order.mjs --role developer ${executionIdentity}`;
    const edit = (agent) => claudeHook("write", repoA, { file_path: path.join(checkout, "product.mjs") }, agent);
    assert.equal(edit("agent-a"), "deny", "a developer that did not pull has no grant");
    assert.equal(claudeHook("bash", repoA, { command: contextLine }, "agent-a"), "allow");
    assert.equal((await runNode(puller, [executionIdentity], { cwd: checkout })).code, 0);
    assert.equal(claudeHook("bash", repoA, { command: templateLine }, "agent-a"), "allow");
    assert.equal((await runNode(puller, ["--role", "developer", executionIdentity], { cwd: checkout })).code, 0);
    assert.equal(edit("agent-a"), "allow");
    assert.equal(edit("agent-b"), "deny");
    const markers = (repo) => readdir(path.join(repo, "tmp", "work-order-receipts", "fixer-agents")).catch(() => []);
    assert.equal((await markers(repoB)).length, 2, "both markers land under the loop repository");
    assert.equal((await markers(repoA)).length, 0, "no marker lands under the session repository");
  });
});

test("nonzero output results cannot supersede a published worker context", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const args = ["--role", "developer", "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md"];
    const first = await runNode(emitter, args, { cwd });
    assert.equal(first.code, 0, first.stderr || first.stdout);
    const { executionIdentity } = JSON.parse(first.stdout);
    for (const [selectors, code] of [
      [["--fields", "ok", "--silent"], 2],
      [["--fields", "unknown"], 2],
      [["--jq", "["], 2],
      [["--silent", "--jq", ".ok == false"], 1],
      [["--silent", "--jq", "select(.ok == false)"], 1],
    ]) {
      const failed = await runNode(emitter, [...args, ...selectors], { cwd });
      assert.equal(failed.code, code, failed.stderr);
      if (code === 2) assert.match(failed.stderr, /BASE-JQ-OUTPUT-GUARANTEE/);
      else assert.equal(failed.stdout + failed.stderr, "");
      const existing = await runNode(puller, [executionIdentity], { cwd });
      assert.equal(existing.code, 0, existing.stderr || existing.stdout);
    }
    const printed = await runNode(emitter, [...args, "--jq", ".ok == false"], { cwd });
    assert.equal(printed.code, 0, printed.stderr);
    assert.equal(printed.stdout.trim(), "false");
    const superseded = await runNode(puller, [executionIdentity], { cwd });
    assert.equal(JSON.parse(superseded.stdout).refusal, "dispatch_reference_mismatch");
  });
});

test("worker emission refuses caller-supplied brief inputs", async () => {
  for (const flag of ["--brief", "--instructions", "--overrides", "--payload", "--summary-file"]) {
    const result = await runNode(emitter, ["--role", "developer", "--issue", "12", flag, "LOCAL-TEST-FIRST-COVERAGE"]);
    assert.equal(result.code, 1, flag);
    assert.match(JSON.parse(result.stdout).error, /Unknown option/, flag);
  }
});

const devloops = JSON.stringify({ version: 1, validation: { mode: "ci-only", paths: [
  { match: "docs/**", surface: "docs", commands: ["bun run test:docs", "bun scripts/run-bun-test.mjs {path}"] },
  { match: "scripts/**", surface: "scripts", commands: ["bun run test:scripts"] },
  { match: "**", surface: "all", commands: ["bun run test"] },
  { match: "**", surface: "components", commands: ["bun run test:core", "bun run test:assets", "bun run test:extension", "bun run test:dev-loop", "bun run test:pack", "bun run test:workflows"] },
] } });

async function withInstructionCheckout(fn) {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    await writeFile(path.join(cwd, ".devloops"), devloops);
    // `instruction` undefined emits without the flag; a string is written verbatim, anything else as JSON.
    const emit = async (instruction, { role = "developer", file = "instruction.json" } = {}) => {
      if (instruction !== undefined) await writeFile(path.join(cwd, "instruction.json"), typeof instruction === "string" ? instruction : JSON.stringify(instruction));
      const args = ["--role", role, "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md", ...(instruction === undefined && file === "instruction.json" ? [] : ["--instruction-file", file])];
      const result = await runNode(emitter, args, { cwd });
      return { result, out: JSON.parse(result.stdout) };
    };
    const orderOf = async ({ executionIdentity }) => {
      const pull = await runNode(puller, [executionIdentity], { cwd });
      return JSON.parse(pull.stdout.split("\n```json\n").at(-1).slice(0, -5));
    };
    await fn({ cwd, emit, orderOf });
  });
}

test("a worker instruction is stored in the order and enters the digest; an absent or empty one keeps the bytes", async () => {
  await withInstructionCheckout(async ({ emit, orderOf }) => {
    const plain = (await emit()).out;
    assert.equal(Object.hasOwn(await orderOf(plain), "instruction"), false);
    for (const empty of [{}, { correction: " <`> " }, { commands: [] }]) {
      const { out } = await emit(empty);
      assert.equal(out.workOrderDigest, plain.workOrderDigest, JSON.stringify(empty));
      assert.equal(Object.hasOwn(await orderOf(out), "instruction"), false);
    }
    const { result, out } = await emit({ correction: "Reword  the <comment>", commands: ["bun run test:docs", "bun run test:docs"] });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.notEqual(out.workOrderDigest, plain.workOrderDigest);
    assert.deepEqual((await orderOf(out)).instruction, { correction: "Reword the comment", commands: ["bun run test:docs"] });
    const quality = await emit({ correction: "Tighten" }, { role: "quality" });
    assert.equal(quality.result.code, 0, quality.result.stderr);
    assert.deepEqual((await orderOf(quality.out)).instruction, { correction: "Tighten" });
  });
});

test("two corrections that start with a slash give different digests (the canonicalizer drops absolute-path strings)", async () => {
  await withInstructionCheckout(async ({ emit, orderOf }) => {
    const a = (await emit({ correction: "/a: fix it" })).out;
    assert.match((await orderOf(a)).instructionDigest, /^[0-9a-f]{64}$/);
    const b = (await emit({ correction: "/b: fix it" })).out;
    assert.notEqual(a.workOrderDigest, b.workOrderDigest);
  });
});

test.each([
  ["an unreadable file", undefined, { file: "missing.json" }, /missing or unreadable/],
  ["non-JSON", "{nope", {}, /not JSON/],
  ["an unknown field", { note: "x" }, {}, /unknown field\(s\) note/],
  ["a string over 2000 characters", { correction: "x".repeat(2001) }, {}, /over 2000 characters/],
  ["a non-string command", { commands: [1] }, {}, /commands\[0\] must be a string/],
  ["a command outside validation.paths", { commands: ["bun run assets:check"] }, {}, /not a non-templated command of validation\.paths/],
  ["a templated command", { commands: ["bun scripts/run-bun-test.mjs {path}"] }, {}, /not a non-templated command/],
  ["a full-repository command", { commands: ["bun run test"] }, {}, /full-repository/],
  ["commands that together run full-repository validation", { commands: ["bun run test:docs", "bun run test:scripts", "bun run test:core", "bun run test:assets", "bun run test:extension", "bun run test:dev-loop", "bun run test:pack", "bun run test:workflows"] }, {}, /together run full-repository validation/],
  ["a role other than developer and quality", { correction: "x" }, { role: "docs" }, /only to the developer and quality roles/, /omit --instruction-file, or emit a developer or quality order/],
])("the worker emitter refuses %s, keeps the current order and names a recovery", async (_name, instruction, options, pattern, recovery = /emit again with --instruction-file/) => {
  await withInstructionCheckout(async ({ cwd, emit }) => {
    const first = (await emit()).out;
    const before = await readFile(path.join(cwd, "tmp", "worker-work-orders", first.workOrderRef.replace(":", "-"), "current.json"), "utf8");
    const { result, out } = await emit(instruction, options);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(out.refusal, "invalid_worker_instruction");
    assert.match(out.error, pattern);
    assert.match(out.recovery, recovery);
    const after = await readFile(path.join(cwd, "tmp", "worker-work-orders", first.workOrderRef.replace(":", "-"), "current.json"), "utf8");
    assert.equal(after, before);
  });
});
