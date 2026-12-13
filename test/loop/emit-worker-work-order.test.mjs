import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mock, test } from "bun:test";
import { initGitFixture, runGitFixture, runNode, withTempDir, writeGhStub } from "../_helpers.mjs";
import { pullReceiptPath, pullWorkOrder, templateReceiptPath } from "../../scripts/github/_work-order-protocol.mjs";
import { buildImplementationBrief } from "../../scripts/loop/implementation-brief.mjs";
import "../../scripts/loop/emit-worker-work-order.mjs";

const emitter = path.resolve("scripts/loop/emit-worker-work-order.mjs");
const puller = path.resolve("scripts/github/pull-work-order.mjs");
const verifier = path.resolve("scripts/loop/verify-worker-handback.mjs");
const spec = "\n## Objective\n\nPreserve the complete scope.\n\n## In scope\n\nWorker dispatch.\n\n## Acceptance criteria\n\n- [ ] Return the scope.\n\n## Definition of done\n\n- [ ] Targeted checks pass.\n\n## Non-goals\n\n- Scope edits.\n\n";

test("worker emission resolves the referenced spec and pins the same projection as the builder", async () => {
  await withTempDir(async (cwd) => {
    initGitFixture(cwd);
    await writeFile(path.join(cwd, "plan.md"), spec);
    const gh = await writeGhStub(cwd, [
      { assertArgs: ["issue", "view", "12"], stdout: JSON.stringify({ number: 12, body: spec }) },
      { assertArgs: ["pr", "view", "34"], stdout: JSON.stringify({ number: 34, body: spec, closingIssuesReferences: [] }) },
    ], { matchMode: "claims" });
    const cases = [
      ["developer", "--issue", "12", "issue"],
      ["docs", "--pr", "34", "pr_body"],
      ["quality", "--plan-file", "plan.md", "plan_file"],
    ];
    let qualityEmission;
    for (const [role, flag, value, source] of cases) {
      const options = { cwd, env: gh.env };
      const result = await runNode(emitter, ["--role", role, "--repo", "o/r", "--harness", "codex", flag, value, "--paths", "plan.md"], options);
      assert.equal(result.code, 0, result.stderr || result.stdout);
      const emitted = JSON.parse(result.stdout);
      if (role === "quality") qualityEmission = emitted;
      assert.equal(emitted.dispatchPayload.message, emitted.dispatchPrompt);
      assert.ok(!emitted.dispatchPrompt.includes("Preserve"));

      const plain = await runNode(puller, [emitted.executionIdentity], options);
      assert.equal(plain.code, 0, plain.stderr || plain.stdout);
      const order = JSON.parse(plain.stdout.split("\n```json\n").at(-1).slice(0, -5));
      assert.equal(order.specSource, source);
      assert.equal(await readFile(order.requiredReads[0].path, "utf8"), spec);
      assert.deepEqual(order.brief, await buildImplementationBrief({ body: spec, repoRoot: cwd, paths: ["plan.md"] }));
      for (const key of ["selfCheck", "workerRules", "commit", "requiredReads"]) assert.equal(Object.hasOwn(order.brief, key), false, key);

      const verify = () => runNode(verifier, ["--role", role, emitted.executionIdentity], options);
      const contextReceipt = pullReceiptPath(path.join(cwd, "tmp"), emitted.workOrderRef);
      const templateReceipt = templateReceiptPath(path.join(cwd, "tmp"), emitted.workOrderRef);
      const contextText = await readFile(contextReceipt, "utf8");
      assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_missing");
      const bound = await runNode(puller, ["--role", role, emitted.executionIdentity], options);
      assert.equal(bound.code, 0, bound.stderr || bound.stdout);
      assert.match(bound.stdout, /structural-quality\.md/);
      assert.match(bound.stdout, /changes\/README\.md/);
      assert.match(bound.stdout, /<type>\(<scope>\)/);
      assert.equal((await verify()).code, 0);
      const template = JSON.parse(await readFile(templateReceipt, "utf8"));
      await writeFile(templateReceipt, JSON.stringify({ ...template, templateDigest: "mismatch" }));
      assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_mismatch");
      await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), templateDigest: "mismatch" }));
      assert.equal(JSON.parse((await verify()).stdout).reason, "template_receipt_mismatch", "two matching receipts still need the emitted digest");
      await writeFile(templateReceipt, JSON.stringify(template));
      await writeFile(contextReceipt, JSON.stringify({ ...JSON.parse(contextText), workOrderDigest: "mismatch" }));
      assert.equal(JSON.parse((await verify()).stdout).reason, "digest_mismatch");
      await rm(contextReceipt);
      assert.equal(JSON.parse((await verify()).stdout).reason, "receipt_missing");
    }

    await writeFile(path.join(cwd, "plan.md"), spec + "\n");
    const changed = await runNode(emitter, ["--role", "quality", "--repo", "o/r", "--harness", "codex", "--plan-file", "plan.md", "--paths", "plan.md"], { cwd, env: gh.env });
    assert.equal(changed.code, 0, changed.stderr || changed.stdout);
    const { executionIdentity, workOrderDigest } = JSON.parse(changed.stdout);
    assert.notEqual(workOrderDigest, qualityEmission.workOrderDigest);
    const replaced = await runNode(puller, [qualityEmission.executionIdentity], { cwd });
    assert.equal(JSON.parse(replaced.stdout).refusal, "dispatch_reference_mismatch");
    const plain = await runNode(puller, [executionIdentity], { cwd });
    assert.equal(plain.code, 0, plain.stderr || plain.stdout);
    const order = JSON.parse(plain.stdout.split("\n```json\n").at(-1).slice(0, -5));
    assert.equal(await readFile(order.requiredReads[0].path, "utf8"), spec + "\n");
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
    mock.module("../../scripts/loop/implementation-brief.mjs", () => ({
      buildImplementationBrief() { throw new Error("the pull must never rebuild the brief"); },
    }));
    try {
      const tmp = path.join(cwd, "tmp");
      const { workOrderText } = await pullWorkOrder({ execution: executionIdentity, cwd, tmpRoots: [tmp], receiptTmpRoot: tmp });
      assert.match(workOrderText, /"brief": \{/);
    } finally {
      mock.module("../../scripts/loop/implementation-brief.mjs", () => ({ buildImplementationBrief: original }));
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
    const { dispatchPrompt, executionIdentity } = JSON.parse(emission.stdout);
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
    const replacement = await runNode(emitter, args, { cwd: checkout });
    assert.equal(replacement.code, 0, replacement.stderr || replacement.stdout);
    assert.equal(edit("agent-a"), "deny", "same-head replacement revokes earlier bindings");
  });
});

test("worker emission refuses caller-supplied brief inputs", async () => {
  for (const flag of ["--brief", "--instructions", "--overrides", "--payload", "--summary-file"]) {
    const result = await runNode(emitter, ["--role", "developer", "--issue", "12", flag, "LOCAL-TEST-FIRST-COVERAGE"]);
    assert.equal(result.code, 1, flag);
    assert.match(JSON.parse(result.stdout).error, /Unknown option/, flag);
  }
});
