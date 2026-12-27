// ADR 2482, slice S1 (the contract step). One shared test iterates every registered work-order role: the role emits a
// context that pins its role template, the context pull and the bound template pull run the exact lines the emitter wrote,
// and acceptance (verifyPullReceipt) needs both receipts. Rows A1 to A7, A10 and A11 and row E5 of the issue.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildFreshCoordinatorWorkOrder } from "@dev-loops/core/loop/coordinator-work-order";
import { IDENTITY_ROLES } from "@dev-loops/core/loop/work-order-digest";
import { PROHIBITED_REVIEWER_OPERATIONS, REVIEWER_UNIT_BUDGET_CAP, REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE, REVIEWER_UNIT_MAX_ANGLES } from "@dev-loops/core/loop/reviewer-unit-bound";
import {
  DELIVERY_WAIT_SECONDS, DISPATCH_HARNESSES, EMITTED_WORKER_ROLES, TEMPLATE_WORKER_RULES, executionIndexPath, verifyExecutionReceipts, writeExecutionIndex, WORK_ORDER_ROLES, assertDispatchPayload, buildDispatchPayload, buildDispatchPointer, filterTemplateSections, materializationHash, pullReceiptPath, pullWorkOrder, templateReceiptPath, verifyPullReceipt, verifyPulledResult, workOrderDigest,
} from "../../scripts/github/_work-order-protocol.mjs";
import { ROLE_STEPS, assertContextReads, assertPinnedKeys, buildSourceTemplate, pinRoleTemplate, registerRoleTemplate, roleTemplateBuilder, ruleBlock, ruleIdsIn } from "../../scripts/github/_role-template.mjs";
import { runCli as validateHandback } from "../../scripts/loop/validate-coordinator-handback.mjs";
import { main as pullMain } from "../../scripts/github/pull-work-order.mjs"; // registers the review role; its imports register the judge, fixer and coordinator roles
import { main as emitFanout } from "../../scripts/github/emit-fanout-dispatch.mjs";
import { materializeCoordinatorWorkOrder, runCli as emitCoordinator } from "../../scripts/loop/emit-coordinator-work-order.mjs";
import { runCli as emitGateCoordinator } from "../../scripts/loop/emit-gate-coordinator-work-order.mjs";
import { runCli as emitWorker } from "../../scripts/loop/emit-worker-work-order.mjs";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mjs";
import { FIXER_CONTRACTS, emitFixerWorkOrder } from "../../scripts/loop/emit-fixer-work-order.mjs";
import { gitEnvNoDirOverrides } from "../../scripts/loop/_repo-root-resolver.mjs";
import { ensureTrustConfigCheckout, initGitFixture } from "../_helpers.mjs";
import { seedJudgeSources } from "../loop/_judge-delivery-fixture.mjs";
import { resolveBunTestTimeoutMs } from "../../scripts/run-bun-test.mjs";
import { formatCliError } from "../../scripts/_core-helpers.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const PULL = path.join(REPO_ROOT, "scripts/github/pull-work-order.mjs");
const BASH_HOOK = path.join(REPO_ROOT, ".claude/hooks/pre-tool-use-bash-gate.mjs");
const spawnRun = (script, args, cwd) => {
  ensureTrustConfigCheckout(cwd, script);
  return spawnSync("node", [script, ...args], { cwd, encoding: "utf8" });
};
// The exported entry of each command. The entry block of a `main` script writes a throw and exits 2.
const exitTwoOnThrow = (main) => async (argv) => {
  try { return await main(argv); } catch (error) { process.stderr.write(`${formatCliError(error)}\n`); return 2; }
};
const ENTRIES = new Map(Object.entries({
  "github/pull-work-order": exitTwoOnThrow(pullMain),
  "github/emit-fanout-dispatch": exitTwoOnThrow(emitFanout),
  "loop/emit-coordinator-work-order": (argv) => emitCoordinator(argv),
  "loop/emit-gate-coordinator-work-order": (argv) => emitGateCoordinator(argv),
  "loop/emit-worker-work-order": (argv) => emitWorker(argv),
  "loop/validate-coordinator-handback": (argv) => validateHandback({ argv }),
}).map(([name, entry]) => [path.join(REPO_ROOT, "scripts", `${name}.mjs`), entry]));
// The spawned result shape without a child process, for a case that reads only the exit code, output and files.
const run = async (script, args, cwd) => {
  const entry = ENTRIES.get(script);
  assert.ok(entry, script); // a case that needs a process calls spawnRun itself
  ensureTrustConfigCheckout(cwd, script);
  const previousCwd = process.cwd();
  const { write: stdoutWrite } = process.stdout;
  const { write: stderrWrite } = process.stderr;
  let stdout = "", stderr = "";
  try {
    process.chdir(cwd);
    process.stdout.write = (chunk) => ((stdout += chunk), true);
    process.stderr.write = (chunk) => ((stderr += chunk), true);
    let status;
    // A `runCli` entry block has no catch, so node exits 1 on a throw.
    try { status = await entry(args); } catch (error) { stderr += `${error.stack}\n`; status = 1; }
    return { status, stdout, stderr };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    process.chdir(previousCwd);
  }
};
const withRoot = async (fn) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "dev-loops-role-template-")));
  try { return await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
};

// One emitter fixture per registered role. Each returns the emitted unit { workOrderRef, workOrderDigest, executionIdentity,
// dispatchPrompt, workOrder }; `variant` changes the target (the pull request, the head) so two executions differ.
const emitters = {
  async review(root, variant = 0, angle = "coverage") {
    const pr = 7 + variant, head = String(variant + 1).repeat(40).slice(0, 40), gate = "pre_approval_gate";
    const evidence = `## Validation results at this head\n  ${root}/tmp/validation.json\n`;
    const dir = path.join(root, "tmp", "gate-context", "o-r", `pr-${pr}`);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(root, ".devloops"), "version: 1\ngates:\n  preApproval:\n    angles:\n      - name: coverage\n        persona: review\n        prompt: Review the coverage angle.\n      - name: security\n        persona: review\n        prompt: Review the security angle.\n", "utf8");
    await writeFile(path.join(dir, `${gate}-${head}.briefing-prefix.txt`), `## Invariant prefix\nfindings: ${root}/tmp/gate-reviews\n`, "utf8");
    await writeFile(path.join(dir, `${gate}-${head}.briefing-volatile.txt`), "# volatile tail\n", "utf8");
    await writeFile(path.join(dir, `${gate}-${head}.json`), JSON.stringify({ fanout: { groups: [{ name: angle, angles: [angle] }] }, requiredReads: [
      { kind: "evidence", path: "tmp/evidence.md", sha256: materializationHash(evidence), bytes: evidence.length, required: true },
    ] }), "utf8");
    const emitted = await run(path.join(REPO_ROOT, "scripts/github/emit-fanout-dispatch.mjs"), ["--repo", "o/r", "--pr", String(pr), "--gate", gate, "--head-sha", head], root);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    return JSON.parse(emitted.stdout).units[0];
  },
  async judge(root, variant = 0) {
    return emitJudgeWorkOrder(await seedJudgeSources(root, { pr: 7 + variant, headSha: String(variant + 4).repeat(40).slice(0, 40) }));
  },
  async fixer(root, variant = 0) {
    initGitFixture(root, { branch: "issue-1" });
    const head = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
    const pr = 7 + variant;
    await mkdir(path.join(root, "tmp"), { recursive: true });
    const threadsFile = path.join(root, "tmp", "threads.json");
    await writeFile(threadsFile, JSON.stringify({ ok: true, source: { type: "github", repo: "o/r", pr }, threads: [{ threadId: "PRRT_T1", bodies: ["fix"] }] }));
    return emitFixerWorkOrder({ repo: "o/r", pr, headSha: head, phase: "full", threadsFile, cwd: root, fetchPr: async () => ({ headRefName: "issue-1", headRefOid: head }) });
  },
  async coordinator(root, variant = 0) {
    initGitFixture(root, { branch: "main" });
    const input = path.join(root, "resolver.json");
    await writeFile(input, JSON.stringify({ ok: true, bundle: {
      bundleKind: "resolved", activeArtifact: { kind: "issue", issue: 42 + variant, pr: null, branch: null, phase: null }, selectedStrategy: "issue_intake",
      executionMode: "bounded_handoff", nextAction: "Normalize the issue", requiredReads: ["skills/docs/public-dev-loop-contract.md"], routeKind: "route", selectedGate: "issue_intake",
    } }));
    const emitted = await run(path.join(REPO_ROOT, "scripts/loop/emit-coordinator-work-order.mjs"), ["--input", input, "--repo", "o/r", "--harness", "claude", "--entry", "queue", "--tmp-root", path.join(root, "tmp")], root);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const out = JSON.parse(emitted.stdout);
    return { ...out, workOrder: JSON.parse(readFileSync(out.planPath, "utf8")).workOrder };
  },
  async "gate-coordinator"(root, variant = 0) {
    initGitFixture(root, { branch: "issue-1" });
    const emitted = await run(path.join(REPO_ROOT, "scripts/loop/emit-gate-coordinator-work-order.mjs"), [
      "--repo", "o/r", "--pr", String(7 + variant), "--gate", "draft_gate", "--head-sha", String(variant + 5).repeat(40).slice(0, 40), "--harness", "claude",
    ], root);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const out = JSON.parse(emitted.stdout);
    const context = await run(PULL, [out.executionIdentity], root);
    assert.equal(context.status, 0, context.stderr || context.stdout);
    return { ...out, workOrder: JSON.parse(context.stdout.split("\n```json\n").at(-1).slice(0, -5)) };
  },
};
for (const role of EMITTED_WORKER_ROLES) {
  emitters[role] = async (root, variant = 0) => {
    initGitFixture(root, { branch: "issue-1" });
    const planFile = path.join(root, `plan-${variant}.md`);
    await writeFile(planFile, `# Plan ${variant}\n`);
    const emitted = await run(path.join(REPO_ROOT, "scripts/loop/emit-worker-work-order.mjs"), [
      "--role", role, "--repo", "o/r", "--harness", "claude", "--plan-file", planFile,
    ], root);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const out = JSON.parse(emitted.stdout);
    const context = await run(PULL, [out.executionIdentity], root);
    assert.equal(context.status, 0, context.stderr || context.stdout);
    return { ...out, workOrder: JSON.parse(context.stdout.split("\n```json\n").at(-1).slice(0, -5)) };
  };
}

// The top-level keys a role's context may hold (A4, ADR 2482 Simplest design item 4). Each key maps to a field of item 4 or to an
// item 2 run value; a procedure string that is the same for every execution of the role belongs in the role template, not here.
const COMMON_CONTEXT_KEYS = [
  "role", "operation", // identifiers: the role and its operation
  "roleTemplate", // the template reference
  "target", "headSha", // identifiers: repo, target, head SHA
  "requiredReads", "suggestedReads", // the step-specific reads
];
const CONTEXT_KEYS = {
  review: [...COMMON_CONTEXT_KEYS,
    "roundIdentity", "configSha256", // identifiers: gate, round and head; the config digest
    "assignedAngles", // the angle selection, as angle names only
    "outputRefs", "executionRules", // run values: this unit's findings paths and its computed budget
    "operatorFocus", "operatorFocusDigest"], // findings: the operator's round context
  judge: [...COMMON_CONTEXT_KEYS,
    "roundIdentity", "harness", "round", "configSha256", // identifiers
    "mediumFixWindow", "priorActItems", "closureRound", "operatorDeferred", "operatorRejected", "operatorFocus", "operatorFocusDigest", "sliceLinkage", "sliceLinkageIssues", "copilotBodyClusterId", // findings and mode of the round
    "authority", // the spec digest and the digests of the pinned sources
    "contracts", "citedRules", "outputSchemas", "outputRefs", "executionRules"], // pinned contract digests and per-round output run values
  fixer: [...COMMON_CONTEXT_KEYS,
    "phase", "source", "gate", "configSha256", // identifiers and the findings source
    "angleSelection", // the resolved gate angle names
    "operatorFocus", "operatorFocusDigest", "authority", // findings and the spec digest
    "mutationAuthority", "contracts", "outputRefs", "planPath", "executionRules", // run values: the branch and paths, the pinned contracts and the plan and output paths
    "failedChecks", "failedChecksOmitted", "prBodyFingerprints"], // findings: the failed checks and the coordinator-owned PR-body items
  coordinator: [...COMMON_CONTEXT_KEYS,
    "entry", "startup", "handoff", // the findings or mode key: the entry, its flags and the handoff envelope
    "ruleReferences"], // run values: the rule references of the entry
  "gate-coordinator": [...COMMON_CONTEXT_KEYS, "gate", "angles", "round"], // identifiers: the gate of the round; the verification angle selection, as angle names only; run values: its literal directories and agent types
};
for (const role of EMITTED_WORKER_ROLES) CONTEXT_KEYS[role] = [...COMMON_CONTEXT_KEYS, "specSource", "specRef", "specDigest", ...(role === "refiner" ? ["findings", "advisories"] : ["brief"]), "angleSelection"];

// The line `## First required read` names (ADR 2482), as an argument list for the pull script.
const firstReadLine = (context) => {
  const lines = [...context.matchAll(/## First required read\n\nBefore any other read or step, run `([^`]+)` once and follow the role template it prints together with this context\. Run it alone, with no redirect or pipe\./g)];
  assert.equal(lines.length, 1, "the context names its bound template pull line once");
  return lines[0][1];
};
const argsOf = (line) => line.split("scripts/github/pull-work-order.mjs ")[1].split(" ");
const receiptRoot = (root) => path.join(root, "tmp");
const refusalOf = (result) => (assert.equal(result.status, 1, result.stderr), JSON.parse(result.stdout));

test("the fixtures cover exactly the registered roles", () => {
  assert.deepEqual([...WORK_ORDER_ROLES.keys()].sort(), Object.keys(emitters).sort());
});

for (const role of Object.keys(emitters)) {
  test(`${role}: emits a context pinning its template; the exact context and template lines pull; acceptance needs both receipts; two executions at one revision name one template and pull byte-identical text; a stored template that changed refuses (A1, A2, A3, A5, A6, A7, A11, E5)`, async () => {
    await withRoot(async (root) => withRoot(async (rootB) => {
      const unit = await emitters[role](root);
      const pin = unit.workOrder.roleTemplate;
      assert.deepEqual({ role: pin.role, digestShape: /^sha256:[0-9a-f]{64}$/.test(pin.digest), absolute: path.isAbsolute(pin.path), toolchainRoot: path.isAbsolute(pin.toolchainRoot) }, { role, digestShape: true, absolute: true, toolchainRoot: true });
      assert.equal(unit.workOrderDigest.startsWith("sha256:"), true);
      assert.deepEqual(Object.keys(unit.workOrder).filter((key) => !CONTEXT_KEYS[role].includes(key)), [], `${role}: a context key outside the item 4 allowlist belongs in the role template or needs a mapping in CONTEXT_KEYS`);
      const query = { receiptTmpRoot: receiptRoot(root), role, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity };

      // The context pull: the exact line of the dispatch pointer. It prints no template section.
      const pointerArgs = unit.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" ");
      const context = await run(PULL, pointerArgs, root);
      assert.equal(context.status, 0, context.stdout + context.stderr);
      assert.equal(context.stdout.includes(`# ${role} role template`), false);
      assert.equal((await verifyPullReceipt(query)).reason, "template_receipt_missing", "a crash between the two pulls leaves a named outcome");
      assert.match((await verifyPullReceipt(query)).recovery, new RegExp(`pull-work-order\\.mjs --role ${role} ${unit.executionIdentity}`));

      // The context's first required read is the bound template pull line; it runs exactly as written.
      const line = firstReadLine(context.stdout);
      assert.match(line, new RegExp(`^dev-loops-run(?: --repo-root /\\S+)? scripts/github/pull-work-order\\.mjs --role ${role} ${unit.executionIdentity}$`));
      // A5: on Claude, the Bash gate hook records the pulling agent_id for this line of every registered role.
      execFileSync("git", ["init", "-q"], { cwd: root, env: gitEnvNoDirOverrides() });
      const hook = spawnSync("node", [BASH_HOOK], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: line }, cwd: root, agent_type: role === "coordinator" ? "dev-loop" : role, agent_id: `agent-${role}` }), encoding: "utf8", env: gitEnvNoDirOverrides() });
      assert.equal(hook.status, 0, hook.stderr);
      const bindingFile = path.join(root, "tmp/work-order-receipts/fixer-agents", `${createHash("sha256").update(`${unit.workOrderRef}\n${unit.workOrderDigest}\n${unit.executionIdentity}\ntemplate`).digest("hex")}.json`);
      assert.deepEqual(JSON.parse(readFileSync(bindingFile, "utf8")).agentId, `agent-${role}`, `${role}: the template pull binding names the agent`);
      const template = await run(PULL, argsOf(line), root);
      assert.equal(template.status, 0, template.stdout + template.stderr);
      assert.ok(template.stdout.startsWith(`# ${role} role template\n`));
      assert.equal(template.stdout.includes("## First required read"), false, "the template pull prints no context field");
      assert.equal(template.stdout.includes('"workOrderDigest"'), false);
      const stored = await readFile(pin.path, "utf8");
      assert.equal(materializationHash(stored), pin.digest);
      const templateReceipt = JSON.parse(await readFile(templateReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity), "utf8"));
      assert.deepEqual({ ...templateReceipt, pulledAt: undefined }, { executionIdentity: unit.executionIdentity, role, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, templateDigest: pin.digest, pulledAt: undefined });
      assert.equal((await verifyPullReceipt(query)).ok, true);

      // A template receipt of another digest is refused (A7).
      const receiptFile = templateReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity);
      await writeFile(receiptFile, JSON.stringify({ ...templateReceipt, templateDigest: `sha256:${"0".repeat(64)}` }));
      const mismatch = await verifyPullReceipt(query);
      assert.deepEqual({ reason: mismatch.reason, recovery: typeof mismatch.recovery }, { reason: "template_receipt_mismatch", recovery: "string" });
      await writeFile(receiptFile, JSON.stringify(templateReceipt));

      // E5: a context receipt that pins no template is refused at acceptance.
      const contextReceiptFile = pullReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity);
      const contextReceipt = JSON.parse(await readFile(contextReceiptFile, "utf8"));
      assert.equal(contextReceipt.templateDigest, pin.digest);
      const { templateDigest, ...unpinned } = contextReceipt;
      await writeFile(contextReceiptFile, JSON.stringify(unpinned));
      const refused = await verifyPullReceipt(query);
      assert.deepEqual({ reason: refused.reason, recovery: /re-emit the context/.test(refused.recovery) }, { reason: "template_not_pinned", recovery: true });
      await writeFile(contextReceiptFile, JSON.stringify(contextReceipt));

      // A3: the lookup form, run in the checkout the context came from, prints every section with the digest the context names and writes no receipt.
      const before = await readdir(root);
      const lookup = await run(PULL, ["--role", role], root);
      assert.equal(lookup.status, 0, lookup.stdout + lookup.stderr);
      const header = `digest: ${pin.digest}\ntoolchainRoot: ${pin.toolchainRoot}\n\n`;
      assert.ok(lookup.stdout.startsWith(`${header}# ${role} role template\n`));
      assert.deepEqual(await readdir(root), before, "the lookup writes nothing");
      assert.equal(lookup.stdout.slice(header.length), stored, "the lookup prints the stored template of every role, review included");

      // A role other than the identity's refuses.
      const other = Object.values(IDENTITY_ROLES).find((candidate) => candidate !== role);
      assert.equal(refusalOf(await run(PULL, ["--role", other, unit.executionIdentity], root)).refusal, "dispatch_identity_mismatch");

      // A second execution in its own checkout, compared with the first.
      const b = await emitters[role](rootB, 1);
      assert.notEqual(unit.workOrderRef, b.workOrderRef);
      assert.notEqual(unit.executionIdentity, b.executionIdentity);
      assert.equal(pin.digest, b.workOrder.roleTemplate.digest);
      assert.notEqual(pin.path, b.workOrder.roleTemplate.path, "each checkout stores its own copy of the same bytes");
      assert.equal(stored, await readFile(b.workOrder.roleTemplate.path, "utf8"));
      const contextB = await run(PULL, b.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" "), rootB);
      assert.equal(contextB.status, 0, contextB.stdout + contextB.stderr);
      const pulledB = await run(PULL, argsOf(firstReadLine(contextB.stdout)), rootB);
      assert.equal(pulledB.status, 0, pulledB.stdout + pulledB.stderr);
      assert.equal(template.stdout, pulledB.stdout);

      // A6: change the stored template after the first pull; the pull refuses, prints no template and keeps the earlier receipt.
      const pinB = b.workOrder.roleTemplate;
      const receiptB = await readFile(templateReceiptPath(receiptRoot(rootB), b.workOrderRef, b.executionIdentity), "utf8");
      await writeFile(pinB.path, `${await readFile(pinB.path, "utf8")}tampered\n`);
      const changed = await run(PULL, ["--role", role, b.executionIdentity], rootB);
      const body = refusalOf(changed);
      assert.deepEqual({ refusal: body.refusal, recovery: /re-emit the context/.test(body.recovery) }, { refusal: "local_materialization_integrity_failure", recovery: true });
      assert.equal(changed.stdout.includes(`# ${role} role template`), false, "the refusal prints no template bytes");
      assert.equal(await readFile(templateReceiptPath(receiptRoot(rootB), b.workOrderRef, b.executionIdentity), "utf8"), receiptB);
      await rm(pinB.path);
      assert.equal(refusalOf(await run(PULL, ["--role", role, b.executionIdentity], rootB)).refusal, "local_materialization_integrity_failure");
    }));
  }, 2 * resolveBunTestTimeoutMs());
}

test("a context without an index entry, or an index entry without a context, refuses with a named recovery (A11)", async () => {
  await withRoot(async (root) => {
    const plan = await emitters.judge(root);
    const unknown = refusalOf(spawnRun(PULL, ["j1-deadbeef"], root)); // the one spawned refusal
    assert.deepEqual({ refusal: unknown.refusal, recovery: /re-emit the context/.test(unknown.recovery) }, { refusal: "dispatch_reference_mismatch", recovery: true });
    await rm(plan.planPath);
    const noContext = refusalOf(await run(PULL, [plan.executionIdentity], root));
    assert.deepEqual({ refusal: noContext.refusal, recovery: /re-emit the context/.test(noContext.recovery) }, { refusal: "dispatch_reference_mismatch", recovery: true });
    assert.equal((await verifyPullReceipt({ receiptTmpRoot: receiptRoot(root), role: "judge", ...plan })).reason, "receipt_missing");
    assert.match((await verifyPullReceipt({ receiptTmpRoot: receiptRoot(root), role: "judge", ...plan })).recovery, /pull-work-order\.mjs j\d+-[0-9a-f]{8}/);
  });
});

test("the same inputs rebuild the same pin and the same stored file; a keyed pin names the same template bytes (A11, A5)", async () => {
  await withRoot(async (root) => {
    const first = await pinRoleTemplate({ role: "fixer", tmpRoot: path.join(root, "tmp"), keys: ["mode:gate-fix"] });
    const again = await pinRoleTemplate({ role: "fixer", tmpRoot: path.join(root, "tmp"), keys: ["mode:gate-fix"] });
    assert.deepEqual(first, again);
    assert.deepEqual(await readdir(path.join(root, "tmp", "role-templates")), [path.basename(first.path)]);
    const keyed = await pinRoleTemplate({ role: "fixer", tmpRoot: path.join(root, "tmp"), keys: ["mode:completion-only"] });
    assert.deepEqual({ path: keyed.path, digest: keyed.digest }, { path: first.path, digest: first.digest });
    await assert.rejects(pinRoleTemplate({ role: "unregistered", tmpRoot: path.join(root, "tmp") }), { refusal: "role_template_missing" });
  });
});

test("a mode key selects exactly its keyed section; a section without a key always prints (A5)", () => {
  const built = roleTemplateBuilder("fixer")();
  assert.equal(built.ok, true);
  const modes = ["gate-fix", "ci-failure", "review-body", "completion-only"];
  const titles = { "gate-fix": "## Mode: gate fix", "ci-failure": "## Mode: CI failure", "review-body": "## Mode: review body", "completion-only": "## Mode: completion only" };
  for (const mode of modes) {
    const printed = filterTemplateSections(built.text, [`mode:${mode}`]);
    assert.deepEqual(modes.filter((other) => printed.includes(titles[other])), [mode]);
    assert.ok(printed.includes("## Procedure"), "an unkeyed section always prints");
  }
  assert.deepEqual(modes.filter((mode) => filterTemplateSections(built.text, []).includes(titles[mode])), []);
  assert.deepEqual(modes.filter((mode) => built.text.includes(titles[mode])), modes, "the stored and looked-up template holds every section");
});

test("a configured angle prompt is a keyed template section: it changes the template digest and only the unit's angles print (A2, A4, A5)", async () => {
  await withRoot(async (root) => {
    const unit = await emitters.review(root);
    assert.equal("angleInstructions" in unit.workOrder, false, "the context carries angle names only");
    assert.deepEqual(unit.workOrder.assignedAngles, ["coverage"]);
    assert.ok(unit.workOrder.roleTemplate.keys.includes("angle:coverage"));
    const stored = await readFile(unit.workOrder.roleTemplate.path, "utf8");
    assert.match(filterTemplateSections(stored, unit.workOrder.roleTemplate.keys), /### Angle: coverage \(persona: review\)\nCheck whether tests cover/);
    assert.equal(filterTemplateSections(stored, ["mode:full-pr"]).includes("### Angle: coverage"), false, "an unselected angle prints no section");
    const pin = (prompt) => pinRoleTemplate({ role: "review", tmpRoot: path.join(root, "tmp-pins"), config: { gates: { preApproval: { angles: [{ name: "coverage", persona: "review", prompt }] } } } });
    assert.notEqual((await pin("the first prompt")).digest, (await pin("the second prompt")).digest, "a changed angle prompt changes the digest");
  });
});

test("two review rounds with different angle selections at one revision pin one digest that the lookup prints, and each bound pull prints only its own angle (A2, A3)", async () => {
  await withRoot(async (root) => {
    const [coverage, security] = [await emitters.review(root, 0, "coverage"), await emitters.review(root, 1, "security")];
    assert.deepEqual([coverage.workOrder.assignedAngles, security.workOrder.assignedAngles], [["coverage"], ["security"]]);
    assert.equal(coverage.workOrder.roleTemplate.digest, security.workOrder.roleTemplate.digest, "the angle selection does not change the digest");
    const lookup = await run(PULL, ["--role", "review"], root);
    assert.equal(lookup.status, 0, lookup.stdout + lookup.stderr);
    assert.ok(lookup.stdout.startsWith(`digest: ${coverage.workOrder.roleTemplate.digest}\n`), "the lookup digest equals the digest the emitted contexts name");
    for (const [unit, own, other] of [[coverage, "coverage", "security"], [security, "security", "coverage"]]) {
      assert.equal((await run(PULL, unit.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" "), root)).status, 0);
      const printed = await run(PULL, ["--role", "review", unit.executionIdentity], root);
      assert.equal(printed.status, 0, printed.stdout + printed.stderr);
      assert.ok(printed.stdout.includes(`### Angle: ${own} `) && !printed.stdout.includes(`### Angle: ${other} `), `the bound pull prints only the ${own} angle`);
    }
  });
});

test("the judge template carries a clause of GATE-EXEC-JUDGE-GROUNDED-DISCOVERY, not only its first line (A2)", () => {
  assert.ok(roleTemplateBuilder("judge")().text.includes("Name the concrete dependency or ambiguity that requires widening."));
});

test("a template holds no run value; a changed source or rule text changes its digest and a changed checkout root does not (A2)", async () => {
  for (const role of Object.keys(emitters)) {
    // The scan covers the template source and the worker rules, not the inlined text of the rules the source names.
    const text = roleTemplateBuilder(role)().text.split("\n## Rules\n")[0];
    assert.doesNotMatch(text, /(?:^|[\s`"'(])\/(?:Users|home|private|var|tmp|opt|usr|etc|mnt|Volumes)\//m, `${role}: no absolute path`);
    assert.doesNotMatch(text, /\b[0-9a-f]{40}\b|\b[0-9a-f]{64}\b/, `${role}: no SHA`);
    assert.doesNotMatch(text, /(?:#|\bpr-|\bissue-|\bPR |\bissue )\d+/i, `${role}: no PR or issue number`);
    assert.doesNotMatch(text, /refs\/heads\/[\w.-]/, `${role}: no branch name`);
  }
  const PLACEMENT_RULES = ["TEST-ROLE-RULE-INLINE", "TEST-ROLE-RULE-ROW", "TEST-ROLE-RULE-INDENT", "TEST-ROLE-RULE-HEADED"];
  const PLACEMENT_STUB = [
    "12. <!-- rule: TEST-ROLE-RULE-INLINE --> `TEST-ROLE-RULE-INLINE`: the inline list text.", "13. SIBLING-ITEM follows.", "",
    "| <!-- rule: TEST-ROLE-RULE-ROW --> `TEST-ROLE-RULE-ROW` | the row text. |", "| `SIBLING-ROW` | follows. |", "",
    "4. Outer item.", "   <!-- rule: TEST-ROLE-RULE-INDENT -->", "   `TEST-ROLE-RULE-INDENT`: the indented text.", "   More indented text.", "5. OUTER-ITEM follows.", "",
    "<!-- rule: TEST-ROLE-RULE-HEADED -->", "### The heading below the marker", "", "The headed text.", "", "## PAST-HEADING", "",
  ].join("\n");
  const build = async (root, { source = "Review the angles of the context.", rule = "the first text" } = {}) => {
    await mkdir(path.join(root, "skills/docs"), { recursive: true });
    await mkdir(path.join(root, "agents/templates"), { recursive: true });
    await writeFile(path.join(root, "skills/docs/rules.md"), [...ruleIdsIn(TEMPLATE_WORKER_RULES).map((id) => `<!-- rule: ${id} -->\n\`${id}\`: stub text.\n`), `<!-- rule: TEST-ROLE-RULE-ONE -->\n\`TEST-ROLE-RULE-ONE\`: ${rule}.\n\n1. The first clause.\n2. The last clause LAST-CLAUSE-MARK.\n\n## A heading ends the rule\n`, PLACEMENT_STUB].join("\n"));
    await writeFile(path.join(root, "agents/templates/review.md"), `## Procedure\n\n${source} Apply \`TEST-ROLE-RULE-ONE\` and ${PLACEMENT_RULES.map((id) => `\`${id}\``).join(", ")}.\n`);
    const built = buildSourceTemplate("review", { docsDir: path.join(root, "skills/docs") });
    assert.equal(built.ok, true, JSON.stringify(built));
    return materializationHash(built.text);
  };
  await withRoot(async (one) => withRoot(async (two) => withRoot(async (three) => withRoot(async (four) => {
    const base = await build(one);
    assert.equal(await build(two), base, "another checkout root, the same bytes");
    assert.notEqual(await build(three, { source: "Review the angles and the head." }), base, "a changed source");
    assert.notEqual(await build(four, { rule: "the second text" }), base, "a changed rule text");
    // The committed fixtures hold the text before the Rules heading, so an inlined rule edit changes the digest and leaves them passing.
    const head = (root) => buildSourceTemplate("review", { docsDir: path.join(root, "skills/docs") }).text.split("\n## Rules\n")[0];
    assert.equal(head(four), head(one), "an inlined rule edit leaves the text before the Rules heading unchanged");
    assert.notEqual(head(three), head(one), "a source edit still changes it");
    const built = buildSourceTemplate("review", { docsDir: path.join(one, "skills/docs") });
    assert.ok(built.text.includes("### TEST-ROLE-RULE-ONE") && built.text.includes("the first text"), "the full text of a named rule is inlined");
    assert.ok(built.text.includes("2. The last clause LAST-CLAUSE-MARK."), "the last clause of a multi-line rule is inlined");
    assert.equal(built.text.includes("A heading ends the rule"), false, "the next heading ends the rule block");
    // Each marker placement inlines its own definition and none of the item, row or paragraph that follows it.
    const body = (id) => built.text.split(`### ${id}\n\n`)[1].split("\n\n### ")[0].trim();
    assert.equal(body("TEST-ROLE-RULE-INLINE"), "`TEST-ROLE-RULE-INLINE`: the inline list text.", "an inline list-item marker owns its line");
    assert.equal(body("TEST-ROLE-RULE-ROW"), "`TEST-ROLE-RULE-ROW` | the row text. |", "a table-row marker owns its row");
    assert.equal(body("TEST-ROLE-RULE-INDENT"), "`TEST-ROLE-RULE-INDENT`: the indented text.\n   More indented text.", "an indented own-line marker stops at the outer list item");
    assert.equal(body("TEST-ROLE-RULE-HEADED"), "### The heading below the marker\n\nThe headed text.", "a heading directly below a marker is kept and the next heading ends the block");
    for (const foreign of ["SIBLING-ITEM", "SIBLING-ROW", "OUTER-ITEM", "PAST-HEADING"]) assert.equal(built.text.includes(foreign), false, `${foreign} is not inlined`);
  }))));
});

test("a rule-ref marker makes a rule ID cite-only, and a marker for an undefined rule refuses with rule_unresolved", async () => {
  const stubs = (extra) => [...ruleIdsIn(TEMPLATE_WORKER_RULES).map((id) => `<!-- rule: ${id} -->\n\`${id}\`: stub text.\n`), "<!-- rule: TEST-ROLE-RULE-ONE -->\n`TEST-ROLE-RULE-ONE`: one.\n", "<!-- rule: TEST-ROLE-RULE-CITED -->\n`TEST-ROLE-RULE-CITED`: cited.\n", ...extra].join("\n");
  const buildWith = async (root, procedure) => {
    await mkdir(path.join(root, "skills/docs"), { recursive: true });
    await mkdir(path.join(root, "agents/templates"), { recursive: true });
    await writeFile(path.join(root, "skills/docs/rules.md"), stubs([]));
    await writeFile(path.join(root, "agents/templates/review.md"), procedure);
    return buildSourceTemplate("review", { docsDir: path.join(root, "skills/docs") });
  };
  await withRoot(async (root) => {
    const cited = await buildWith(root, "Apply `TEST-ROLE-RULE-ONE` and <!-- rule-ref: TEST-ROLE-RULE-CITED --> `TEST-ROLE-RULE-CITED`.\n");
    assert.equal(cited.ok, true, JSON.stringify(cited));
    assert.ok(cited.text.includes("### TEST-ROLE-RULE-ONE"), "a plain mention inlines the rule");
    assert.ok(cited.text.includes("`TEST-ROLE-RULE-CITED`"), "the cited ID stays as provenance");
    assert.equal(cited.text.includes("### TEST-ROLE-RULE-CITED"), false, "a cited ID delivers no rule body");
    const linked = await buildWith(root, "Apply [TEST-ROLE-RULE-CITED](rules.md).\n");
    assert.ok(linked.text.includes("### TEST-ROLE-RULE-CITED"), "a link mention without the marker still inlines");
    const tight = await buildWith(root, "Apply <!--rule-ref: TEST-ROLE-RULE-CITED--> `TEST-ROLE-RULE-CITED`.\n");
    assert.equal(tight.text.includes("### TEST-ROLE-RULE-CITED"), false, "a no-space marker is cite-only like the validator accepts");
    const bare = await buildWith(root, "Apply rule-ref: TEST-ROLE-RULE-CITED.\n");
    assert.ok(bare.text.includes("### TEST-ROLE-RULE-CITED"), "bare rule-ref text without a comment still inlines");
    const missing = await buildWith(root, "Apply <!-- rule-ref: TEST-ROLE-RULE-MISSING -->.\n");
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, "rule_unresolved");
    assert.ok(missing.recovery.length > 0, "the refusal names a recovery");
  });
});

test("every role template cites DESIGN-SIMPLEST-FIRST, OPS-POLICY-HOOK-DENIAL-RECOVERABLE and WORKTREE-SCRIPT-LAUNCHER-CWD without their bodies", () => {
  const CITED = ["DESIGN-SIMPLEST-FIRST", "OPS-POLICY-HOOK-DENIAL-RECOVERABLE", "WORKTREE-SCRIPT-LAUNCHER-CWD"];
  const clause = "a failed correction stops the actor, which hands back the original denial and the correction result verbatim";
  for (const role of ["coordinator", "fixer", "review", "judge", "developer", "docs", "quality", "refiner"]) {
    const source = readFileSync(path.join(REPO_ROOT, `agents/templates/${role}.md`), "utf8");
    const { text } = roleTemplateBuilder(role)();
    for (const id of CITED) {
      assert.equal(text.includes(`### ${id}`), false, `${role}: ${id} body is not inlined`);
      if (source.includes(id)) assert.ok(text.includes(id), `${role}: ${id} stays named`);
    }
    assert.equal(text.includes("### PURPOSE-GUIDANCE-FIRST"), false, `${role}: PURPOSE-GUIDANCE-FIRST body is not inlined`);
    if (["review", "coordinator", "judge"].includes(role)) assert.ok(text.includes(clause), `${role}: failed-correction clause`);
    if (["review", "judge", "fixer"].includes(role)) assert.ok(text.includes("answer the three questions of"), `${role}: PURPOSE-GUIDANCE-FIRST sentence`);
    if (["developer", "docs", "quality"].includes(role)) {
      assert.ok(text.includes("<toolchainRoot>/skills/docs/structural-quality.md"), `${role}: structural-quality read`);
      assert.ok(text.includes("When the target repository holds `changes/README.md`, read it before writing a fragment."), `${role}: conditional changes/README.md read`);
      assert.equal(text.includes("<toolchainRoot>/changes/README.md"), false, `${role}: no unconditional changes/README.md read`);
    }
  }
});

// A2: the bytes a bound template pull prints for a mode selection are committed per role, up to the Rules heading. The inlined
// rule bodies are not committed: the rule-ID checks below read them from the built text, so an edit of a rule in skills/docs/
// leaves the fixtures untouched. A missing fixture fails the test; the file read below throws.
const KEYED_SELECTIONS = { review: ["mode:full-pr"], judge: ["harness:codex"], fixer: ["mode:gate-fix"], coordinator: ["entry:fresh", "harness:pi"], "gate-coordinator": ["gate:draft_gate"] };
const beforeRules = (text) => text.split("\n## Rules\n")[0];
test("the keyed-section selection of each role template prints bytes identical to its committed fixture (A2)", () => {
  // The gate-coordinator template inlines no rule, so its fixture holds the whole print; the other gates' renderings have their own test below (R25).
  assert.deepEqual(Object.keys(KEYED_SELECTIONS).sort(), Object.keys(emitters).filter((role) => !EMITTED_WORKER_ROLES.includes(role)).sort());
  const dir = path.join(REPO_ROOT, "test/fixtures/role-templates");
  for (const [role, keys] of Object.entries(KEYED_SELECTIONS)) {
    const built = roleTemplateBuilder(role)().text;
    const printed = filterTemplateSections(built, keys);
    assert.equal(filterTemplateSections(roleTemplateBuilder(role)().text, keys), printed, `${role}: the build is deterministic`);
    const fixture = path.join(dir, `${role}.${keys.join("+").replace(/:/g, "-")}.txt`);
    assert.equal(beforeRules(printed), readFileSync(fixture, "utf8"), `${role}: ${keys.join(", ")}`);
  }
  // The rule bodies are checked by rule ID against the built text: the snapshot above would pass wrong bodies.
  const ruleBody = (role, id) => filterTemplateSections(roleTemplateBuilder(role)().text, KEYED_SELECTIONS[role]).split(`### ${id}\n\n`)[1]?.split("\n\n### ")[0] ?? "";
  assert.match(ruleBody("review", "COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING"), /^`COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING`: Each reviewer MUST/, "the reviewer briefing rule body is present");
  assert.doesNotMatch(ruleBody("review", "COPILOT-FOLLOWUP-ADVERSARIAL-BRIEFING"), /consolidate-fanin/, "the reviewer briefing rule holds no coordinator step");
  assert.match(ruleBody("coordinator", "END-TURN-AND-AWAIT-WAKE"), /^`END-TURN-AND-AWAIT-WAKE` — \*\*Ending a turn/, "the turn-end rule starts with its own sentence");
  assert.match(ruleBody("coordinator", "RECOVERY-COMMAND-REQUIRED"), /^`RECOVERY-COMMAND-REQUIRED` \| Parent/, "the recovery rule is its own table row");
  const coordinatorText = roleTemplateBuilder("coordinator")().text;
  assert.ok(coordinatorText.includes("`REVIEW-GATE-JUDGE-PHASE`; procedure in `skills/review/SKILL.md`"), "the coordinator names the review-route judge rule");
  assert.equal(coordinatorText.includes("### REVIEW-GATE-JUDGE-PHASE"), false, "the review-route judge rule is cite-only for the coordinator");
  assert.doesNotMatch(ruleBody("coordinator", "GATE-EXEC-GATE-COORDINATOR"), /step 0|gate prior-heads|result at once|`wait-pr-checks\.mjs --timeout 0`|emit-worker-work-order|materializes and binds/, "the coordinator's gate-coordinator rule holds no in-round step");
  assert.doesNotMatch(ruleBody("coordinator", "GATE-EXEC-HARNESS-JOIN"), /Blocked unit|dead unit|three consecutive `timeout` outcomes/, "the coordinator's join rule holds no wave-join step");
  assert.equal(coordinatorText.includes("### GATE-EXEC-GATE-COORDINATOR-ROUND") || coordinatorText.includes("### GATE-EXEC-WAVE-JOIN"), false, "the coordinator inlines no gate-coordinator rule");
  assert.match(roleTemplateBuilder("coordinator")().text, /when a posted-verdict retirement refusal names `operator`[^\n]*`unticked_checkboxes`, `ci` or both/, "the coordinator runs the same-head retirement for an unticked_checkboxes or ci blocker");
  assert.match(ruleBody("judge", "REFINE-STATE-RECOVERY-ROWS"), /^`REFINE-STATE-RECOVERY-ROWS`: a spec/, "the refiner rule is its own bullet");
});

test("the coordinator template inlines the coordinator-scoped dev-loop skill rules and none of the main-session text (D1)", () => {
  const text = roleTemplateBuilder("coordinator")().text;
  const kept = {
    "DEV-LOOP-STARTUP-CLAIM": "Queue pickup, `info`, review routes",
    "DEV-LOOP-PREFLIGHT-PR-GATE": "Run `node <dev-loops-package-root>/cli/index.mjs loop gate-coordination",
    "DEV-LOOP-WORKTREE-CWD": "Always run `git fetch origin` before creating or reusing any worktree.",
    "DEV-LOOP-RESUME-CHECKPOINT": "5. The outer-loop checkpoint",
    "DEV-LOOP-FALLBACK-GATE-POSTER": "6. When `@dev-loops/core` is available again",
    "DEV-LOOP-WRAPPER-READS": "5. **NEVER `| python3`",
    "DEV-LOOP-FIXER-JOIN": "The next gate round judges the fix at the pushed head, except on the low-only draft exit of `GATE-EXEC-NO-DEAD-END`.",
    "DEV-LOOP-BOUNDED-WATCH": "the PreToolUse Bash-gate denies it.",
    "DEV-LOOP-PROBE-TIMEOUT-CEILING": "Run `reissue` unchanged in the foreground until the wait settles.",
    "DEV-LOOP-FOREGROUND-PROBE": "Run the probe in the foreground.",
    "DEV-LOOP-BOUNDED-EXHAUSTIVE": "An unbounded blocking watch is never sanctioned.",
    "DEV-LOOP-RUNNER-STOP-CONDITIONS": "quotes the denial text verbatim in its report and stops.",
    "DEV-LOOP-NO-GATE-EXEMPTIONS": "All PRs must pass the full gate pipeline before merge.",
    "DEV-LOOP-AUTHORITY-BOUNDARY": "Stop and ask rather than guessing when facts don't agree.",
  };
  for (const [id, tail] of Object.entries(kept)) {
    const body = text.split(`### ${id}\n\n`)[1]?.split("\n\n### ")[0] ?? "";
    assert.ok(body.includes(tail), `${id} is inlined in full, through "${tail}"`);
  }
  for (const gone of ["Handoff envelope precedence", "Pending retrospective:", "Agent-level stall", "Stale-installed-CLI", "Headless auto-refine", "Shorthand issue-based auto trigger", "Judge between fan-in and the fixer", "Spec authority is engaged by default"]) {
    assert.equal(text.includes(gone), false, `the coordinator template holds no "${gone}" text`);
  }
});

test("the same-head retirement exception has one owner rule, cited by the coordinator template and stated once in the gate-coordinator template (R31)", () => {
  const ID = "GATE-EXEC-RETIREMENT-RECOVERY-EXCEPTION";
  const sentence = "when a posted-verdict retirement refusal names `operator`";
  const coordinatorSource = readFileSync(path.join(REPO_ROOT, "agents/templates/coordinator.md"), "utf8");
  assert.ok(coordinatorSource.includes(ID), "the coordinator template cites the rule ID");
  assert.equal(coordinatorSource.includes(sentence), false, "the coordinator source holds no copy of the exception");
  const gate = readFileSync(path.join(REPO_ROOT, "agents/templates/gate-coordinator.md"), "utf8");
  assert.equal(gate.split(sentence).length - 1, 1, "the gate-coordinator template states the exception once");
  assert.ok(gate.includes(`(\`${ID}\`)`), "the gate-coordinator stop rule cites the rule ID");
  const owner = readFileSync(path.join(REPO_ROOT, "skills/docs/gate-review-sub-loop-contract.md"), "utf8");
  assert.ok(owner.includes(`<!-- rule: ${ID} -->`) && owner.includes(sentence), "the rule block lives in the sub-loop contract");
  const ownerBody = owner.split(`\`${ID}\` (parent: \`RECOVERY-COMMAND-REQUIRED\`): `)[1]?.split("\n")[0] ?? "";
  assert.ok(ownerBody.startsWith(sentence), "the owner rule body is found");
  assert.ok(gate.includes(ownerBody), "the gate-coordinator copy equals the owner rule body, so the two cannot drift");
});

test("the inline-mode verifiedItems clause names the exact PR-body checklist label, refuses ids and cites ACCEPT-CRITERIA-VERIFY-AND-REFLECT", () => {
  const gate = readFileSync(path.join(REPO_ROOT, "agents/templates/gate-coordinator.md"), "utf8");
  assert.ok(gate.includes("each entry is the exact trimmed PR-body Acceptance criteria or Definition of done checklist label, copied character for character"), "the clause names the matchable form");
  assert.ok(gate.includes("never an `ac:<n>`/`dod:<n>` id and never a bare `AC9` or `DoD4`, per `ACCEPT-CRITERIA-VERIFY-AND-REFLECT`"), "the clause refuses ids and cites the rule");
});

test("the review rendering of the gate-coordinator template skips the thread capture and --known-findings on a verify-pre-approval round (ADR 2149)", () => {
  const printed = filterTemplateSections(roleTemplateBuilder("gate-coordinator")().text, ["gate:review"]);
  assert.ok(printed.includes("2c. Earlier items (ADR 2149). Skip when the JSON of your context holds `angles`."), "step 2c is skipped on an angles round");
  assert.ok(printed.includes("skip step 2c and add no `--known-findings`"), "the review paragraph drops the flag on an angles round");
  assert.ok(printed.includes("also add `--verify-pre-approval --angles"), "the verify-pre-approval step 3 form stays");
});

test("each gate's pinned rendering of the gate-coordinator template keeps step 0, the head check and the steps its gate runs (R25)", () => {
  const built = roleTemplateBuilder("gate-coordinator")().text;
  const step = (n) => `\n${n}. `;
  const common = ["0", "1", "2", "3", "7", "8", "9", "10", "14"];
  const judged = ["2b", "4", "5", "11", "12", "13"];
  for (const gate of ["draft_gate", "pre_approval_gate", "review"]) {
    const printed = `\n${filterTemplateSections(built, [`gate:${gate}`])}`;
    for (const n of common) assert.ok(printed.includes(step(n)), `${gate}: step ${n}`);
    assert.ok(printed.includes("Recheck tools after preflight: `Agent` (Claude), `subagent` (Pi), `collaboration.spawn_agent` (Codex)"), `${gate}: step 0 harness lines`);
    assert.ok(printed.includes("`git -C \"$W\" rev-parse HEAD` must equal $H"), `${gate}: head check`);
    for (const n of judged) assert.equal(printed.includes(step(n)), gate !== "review", `${gate}: step ${n}`);
    assert.equal(printed.includes("On the `review` gate run no judge"), gate === "review", `${gate}: review-only paragraph`);
    // The draft_gate emitter reads CI itself; only pre_approval_gate keeps the coordinator's CI read and the --ci-file argument.
    const ciRead = "scripts/github/wait-pr-checks.mjs --repo";
    assert.equal(printed.includes(step("6")), gate === "pre_approval_gate", `${gate}: step 6`);
    assert.equal(printed.includes(ciRead), gate === "pre_approval_gate", `${gate}: wait-pr-checks read`);
    assert.equal(printed.includes('--ci-file "<F>/ci.json"'), gate === "pre_approval_gate", `${gate}: --ci-file argument`);
  }
  assert.throws(() => assertPinnedKeys({ role: "gate-coordinator", path: path.join(REPO_ROOT, "agents/templates/gate-coordinator.md"), keys: ["gate:bogus"] }), { refusal: "role_template_key_unknown" });
});

test("the configured-angle pass lines of the review template print only in mode:full-pr (R23)", () => {
  const built = roleTemplateBuilder("review")().text;
  const marker = "Default pre-approval gate contract:";
  assert.ok(filterTemplateSections(built, ["mode:full-pr"]).includes(marker), "the full-PR template keeps the lines");
  assert.equal(filterTemplateSections(built, ["angle:dry"]).includes(marker), false, "an angle-unit template omits them");
});

test("one adapter table serves claude, pi and codex for every role with an agent definition; any other pair refuses with unsupported_adapter (A10)", () => {
  const pointer = "pointer";
  for (const [prefix, role] of Object.entries(IDENTITY_ROLES)) {
    for (const harness of DISPATCH_HARNESSES) {
      const executionIdentity = `${prefix}123-abcdef12`;
      if (!Object.hasOwn(emitters, role)) {
        assert.throws(() => buildDispatchPayload({ role, harness, prompt: pointer, executionIdentity }), { refusal: "unsupported_adapter" }, `${role} ${harness}`);
        continue;
      }
      const payload = buildDispatchPayload({ role, harness, prompt: pointer, cwd: REPO_ROOT, executionIdentity });
      const agent = role === "coordinator" ? "dev-loop" : role;
      assert.deepEqual(payload, harness === "claude" ? { subagent_type: agent, description: `${role} work order`, prompt: pointer }
        : harness === "pi" ? { agent, task: pointer } : { task_name: `${role}_${prefix}123_abcdef12`, message: pointer, fork_turns: "none" });
      // The asserted payload carries the real pointer of the identity, and any other payload refuses.
      const identity = { workOrderRef: `${role}:x`, executionIdentity };
      const exact = buildDispatchPayload({ role, harness, prompt: buildDispatchPointer(identity), cwd: REPO_ROOT, executionIdentity });
      assertDispatchPayload({ role, harness, payload: exact, identity, cwd: REPO_ROOT });
      assert.throws(() => assertDispatchPayload({ role, harness, payload, identity, cwd: REPO_ROOT }),{ refusal: "dispatch_payload_mismatch" });
      if (harness === "codex") {
        // The Codex identity pattern derives from the role's prefix: another role's prefix, spaces and a trailing newline refuse.
        for (const bad of [`${prefix === "f" ? "c" : "f"}123-abcdef12`, `${executionIdentity}\n`, ` ${executionIdentity}`, `${prefix}123-ABCDEF12`]) {
          assert.throws(() => buildDispatchPayload({ role, harness, prompt: pointer, executionIdentity: bad }), { refusal: "invalid_execution_identity" }, bad);
        }
      }
    }
    assert.throws(() => buildDispatchPayload({ role, harness: "bogus", prompt: pointer, executionIdentity: `${prefix}123-abcdef12` }), { refusal: "unsupported_adapter" });
  }
});

test("the installed package ships the role template sources, and no emitter outside the shared protocol owns an adapter table, a pointer or a receipt (A1, A10)", () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.ok(manifest.files.includes("agents/"));
  for (const role of Object.keys(emitters)) assert.ok(existsSync(path.join(REPO_ROOT, "agents/templates", `${role}.md`)), role);
  for (const file of ["scripts/github/emit-fanout-dispatch.mjs", "scripts/loop/emit-judge-work-order.mjs", "scripts/loop/emit-fixer-work-order.mjs", "scripts/loop/emit-coordinator-work-order.mjs", "scripts/loop/emit-gate-coordinator-work-order.mjs"]) {
    const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
    assert.doesNotMatch(source, /DISPATCH_ADAPTERS|buildDispatchPointer\(|\bpullReceiptPath\b|\btemplateReceiptPath\b|subagent_type:|AgentType\(/, file);
    // No procedure string: the worker rule block and each moved procedure sentence render once, in the template (A1).
    assert.doesNotMatch(source, /WORKER_RULE_BLOCK|Do these steps in this order|Bounded reviewer contract|Codex after-pull setup\n|After a successful pull, before reading|Treat the handoff|default context, not a ceiling|Dispose each cluster once|Review each angle|ONLY the angle/, file);
  }
});

test("a consumer repo that is not the dev-loops source pulls the template built from the installed toolchain, and the pinned digest matches (A10)", async () => {
  await withRoot(async (consumer) => {
    initGitFixture(consumer, { branch: "main" });
    await writeFile(path.join(consumer, ".devloops"), "version: 1\n", "utf8");
    // The consumer carries no template source and no contract docs: the toolchain at REPO_ROOT owns both.
    assert.equal(existsSync(path.join(consumer, "agents")) || existsSync(path.join(consumer, "skills")), false);
    const emitted = await run(path.join(REPO_ROOT, "scripts/loop/emit-coordinator-work-order.mjs"), ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--issue", "42", "--tmp-root", path.join(consumer, "tmp")], consumer);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const unit = JSON.parse(emitted.stdout);
    const { workOrder } = JSON.parse(readFileSync(unit.planPath, "utf8"));
    const context = spawnRun(PULL, unit.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" "), consumer); // the one spawned success
    assert.equal(context.status, 0, context.stdout + context.stderr);
    const template = await run(PULL, argsOf(firstReadLine(context.stdout)), consumer);
    assert.equal(template.status, 0, template.stdout + template.stderr);
    const pin = workOrder.roleTemplate;
    assert.equal(materializationHash(readFileSync(pin.path, "utf8")), pin.digest, "the stored bytes are the pinned template");
    assert.equal(template.stdout, filterTemplateSections(readFileSync(pin.path, "utf8"), pin.keys), "the pull prints the pinned template, keyed sections selected");
    assert.equal(workOrder.roleTemplate.digest, materializationHash(roleTemplateBuilder("coordinator")().text), "the pin equals the template the installed toolchain builds");
    // The consumer holds no contract docs, so the worker rules resolve them against the absolute toolchain root of the context.
    assert.equal(await realpath(workOrder.roleTemplate.toolchainRoot), await realpath(REPO_ROOT));
    assert.ok(existsSync(path.join(workOrder.roleTemplate.toolchainRoot, "skills/docs/github-prose.md")));
    assert.ok(template.stdout.includes("`<toolchainRoot>/skills/docs/github-prose.md`") && template.stdout.includes("`roleTemplate.toolchainRoot`"));
    assert.ok(context.stdout.includes('"toolchainRoot"'), "the context pull prints the field the rules name");
    const query = { receiptTmpRoot: receiptRoot(consumer), role: "coordinator", workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity };
    assert.equal((await verifyPullReceipt(query)).ok, true);
  });
});

test("the review template names the budget constants and prohibited operations the code defines, and the fixer template names the delivery wait (A1)", () => {
  const review = readFileSync(path.join(REPO_ROOT, "agents/templates/review.md"), "utf8");
  const fixer = readFileSync(path.join(REPO_ROOT, "agents/templates/fixer.md"), "utf8");
  assert.ok(review.includes(`plus ${REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE.maxModelTurns} model turns and ${REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE.maxToolCalls} tool calls for each angle above ${REVIEWER_UNIT_MAX_ANGLES}, clamped at ${REVIEWER_UNIT_BUDGET_CAP.maxModelTurns} and ${REVIEWER_UNIT_BUDGET_CAP.maxToolCalls}`));
  const phrases = { poll_pr_state: "do not poll PR state", poll_ci_state: "do not poll CI state", poll_copilot_state: "do not poll Copilot state", network_status_probe: "do not invoke network status probes", rerun_validation: "do not rerun validation", inspect_orchestration_runtime: "do not inspect orchestration runtime internals", review_unassigned_angle: "do not review unassigned angles" };
  assert.deepEqual(Object.keys(phrases), [...PROHIBITED_REVIEWER_OPERATIONS]);
  for (const phrase of Object.values(phrases)) assert.ok(review.includes(phrase), phrase);
  assert.ok(fixer.includes(`--timeout ${DELIVERY_WAIT_SECONDS}`));
  assert.ok(fixer.includes("scripts/run-bun-test.mjs <file>"), "the fixer names the targeted test form");
});

test("the emitter refuses a required read without a before step, a path in both lists and a suggested path that does not resolve (A4)", () => {
  const read = (extra = {}) => ({ kind: "evidence", path: "package.json", sha256: "a".repeat(64), bytes: 1, required: true, before: "judgment", ...extra });
  assert.deepEqual(Object.keys(ROLE_STEPS).sort(), Object.keys(emitters).sort());
  assert.doesNotThrow(() => assertContextReads("judge", { requiredReads: [read()], suggestedReads: [{ path: "README.md" }] }, REPO_ROOT));
  for (const [before, matcher] of [[undefined, /needs a `before` step of judgment/], ["edit", /needs a `before` step of judgment/]]) {
    assert.throws(() => assertContextReads("judge", { requiredReads: [read({ before })] }, REPO_ROOT), { refusal: "invalid_context_reads", message: matcher });
  }
  assert.throws(() => assertContextReads("judge", { requiredReads: [read()], suggestedReads: [{ path: "package.json" }] }, REPO_ROOT), { refusal: "invalid_context_reads", message: /in both the required and the suggested reads/ });
  assert.throws(() => assertContextReads("judge", { requiredReads: [read()], suggestedReads: [{ path: "no/such/file.md" }] }, REPO_ROOT), { refusal: "invalid_context_reads", message: /does not resolve/ });
  assert.throws(() => assertContextReads("fixer", { requiredReads: [read({ before: "review" })] }, REPO_ROOT), { refusal: "invalid_context_reads" }, "a step of another role is not a step of this role");
  for (const role of Object.keys(emitters)) assert.ok(ROLE_STEPS[role].length > 0, role);
});

const EMIT_COORDINATOR = path.join(REPO_ROOT, "scripts/loop/emit-coordinator-work-order.mjs");
const emitFresh = async (root, { issue = 42, harness = "claude" } = {}) => {
  const emitted = await run(EMIT_COORDINATOR, ["--entry", "fresh", "--harness", harness, "--repo", "o/r", "--issue", String(issue), "--tmp-root", path.join(root, "tmp")], root);
  assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
  return JSON.parse(emitted.stdout);
};
const freshQuery = (root, unit) => ({ receiptTmpRoot: receiptRoot(root), role: "coordinator", workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity });
const contextPull = (root, unit) => run(PULL, unit.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" "), root);

test("a fresh coordinator that crashes between its pulls, or before the first, is refused at acceptance with the missing pull as its recovery (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const unit = await emitFresh(root);
    // Crash before any pull: no context receipt.
    const none = await verifyPullReceipt(freshQuery(root, unit));
    assert.deepEqual({ reason: none.reason, recovery: none.recovery.includes(`pull-work-order.mjs ${unit.executionIdentity}`) }, { reason: "receipt_missing", recovery: true });
    // Crash after the context pull and before the template pull: the context receipt exists, the template receipt does not.
    assert.equal((await contextPull(root, unit)).status, 0);
    const half = await verifyPullReceipt(freshQuery(root, unit));
    assert.equal(half.reason, "template_receipt_missing");
    assert.match(half.recovery, new RegExp(`pull-work-order\\.mjs --role coordinator ${unit.executionIdentity}`));
    // The named recovery, run as written, completes the pair.
    assert.equal((await run(PULL, ["--role", "coordinator", unit.executionIdentity], root)).status, 0);
    assert.equal((await verifyPullReceipt(freshQuery(root, unit))).ok, true);
  });
});

test("a fresh coordinator context without an index entry, or an index entry without a context, refuses with a re-emit recovery (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const expectRefusal = async (unit) => {
      const body = refusalOf(await run(PULL, [unit.executionIdentity], root));
      assert.deepEqual({ refusal: body.refusal, recovery: /re-emit the context/.test(body.recovery) }, { refusal: "dispatch_reference_mismatch", recovery: true });
    };
    const noIndex = await emitFresh(root, { issue: 42 });
    await rm(executionIndexPath(receiptRoot(root), noIndex.executionIdentity));
    await expectRefusal(noIndex);
    const noContext = await emitFresh(root, { issue: 43 });
    await rm(noContext.planPath);
    await expectRefusal(noContext);
    assert.equal((await verifyPullReceipt(freshQuery(root, noContext))).reason, "receipt_missing");
  });
});

test("a fresh coordinator re-emission of identical inputs rebuilds the same ref, digest and plan; different content cannot take an indexed identity (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const first = await emitFresh(root);
    const plan = await readFile(first.planPath, "utf8");
    const again = await emitFresh(root);
    assert.deepEqual({ ref: again.workOrderRef, digest: again.workOrderDigest, planPath: again.planPath }, { ref: first.workOrderRef, digest: first.workOrderDigest, planPath: first.planPath });
    assert.notEqual(again.executionIdentity, first.executionIdentity, "a re-emission is a new execution of the same unit");
    assert.equal(await readFile(again.planPath, "utf8"), plan, "the plan holds no execution identity");
    for (const unit of [first, again]) assert.equal((await contextPull(root, unit)).status, 0);
    const entry = { executionIdentity: first.executionIdentity, workOrderRef: first.workOrderRef, workOrderDigest: first.workOrderDigest };
    await writeExecutionIndex(receiptRoot(root), entry);
    await assert.rejects(writeExecutionIndex(receiptRoot(root), { ...entry, workOrderDigest: `sha256:${"0".repeat(64)}` }), { refusal: "execution_index_collision" });
  });
});

test("a fresh coordinator context re-emitted for changed authority gets a new ref, and the superseded pointer refuses with dispatch_reference_mismatch (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const old = await emitFresh(root, { harness: "claude" });
    assert.equal((await contextPull(root, old)).status, 0, "the unit pulls while it is the current emission of its target");
    const other = await emitFresh(root, { issue: 43 });
    const next = await emitFresh(root, { harness: "codex" });
    assert.notEqual(next.workOrderDigest, old.workOrderDigest);
    assert.notEqual(next.workOrderRef, old.workOrderRef, "changed content is a new reference, never an overwrite");
    // The later emission for the same target supersedes the older execution; another target and the new unit stay valid.
    const body = refusalOf(await run(PULL, [old.executionIdentity], root));
    assert.deepEqual({ refusal: body.refusal, recovery: /re-emit the context/.test(body.recovery) }, { refusal: "dispatch_reference_mismatch", recovery: true });
    assert.equal(refusalOf(await run(PULL, ["--role", "coordinator", old.executionIdentity], root)).refusal, "dispatch_reference_mismatch");
    assert.equal((await contextPull(root, next)).status, 0);
    assert.equal((await contextPull(root, other)).status, 0);
    // A Codex emission prints its own harness section and none of the Claude one (A8).
    const codexTemplate = await run(PULL, ["--role", "coordinator", next.executionIdentity], root);
    assert.equal(codexTemplate.status, 0, codexTemplate.stderr || codexTemplate.stdout);
    assert.deepEqual({ claude: codexTemplate.stdout.includes("## Claude CLI invocation"), codex: codexTemplate.stdout.includes("## Codex bootstrap") }, { claude: false, codex: true });
  });
});

test("a fresh coordinator context carries the route flags as a typed startup field and the template passes them to loop startup (A8)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const emit = (...args) => run(EMIT_COORDINATOR, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", ...args, "--tmp-root", path.join(root, "tmp")], root);
    const plain = JSON.parse((await emit("--pr", "7")).stdout);
    const flagged = await emit("--pr", "7", "--review", "--auto");
    assert.equal(flagged.status, 0, flagged.stderr || flagged.stdout);
    const unit = JSON.parse(flagged.stdout);
    assert.deepEqual(JSON.parse(readFileSync(unit.planPath, "utf8")).workOrder.startup, { review: true, auto: true });
    assert.notEqual(unit.workOrderDigest, plain.workOrderDigest, "the route flags are part of the digest");
    const context = await contextPull(root, unit);
    assert.equal(context.status, 0, context.stdout + context.stderr);
    assert.match(context.stdout, /"startup": \{\s+"review": true,\s+"auto": true\s+\}/);
    const template = await run(PULL, ["--role", "coordinator", unit.executionIdentity], root);
    assert.match(template.stdout, /--review` for `review`, `--ui-review` for `uiReview`, `--ux-refine` for `uxRefine` and `--lightweight` for `lightweight`/);
    assert.match(template.stdout, /## Claude CLI invocation/);
    // The flags `loop startup` rejects refuse before any write.
    for (const args of [["--issue", "7", "--review"], ["--pr", "7", "--review", "--ui-review"], ["--pr", "7", "--lightweight"]]) {
      assert.equal(refusalOf(await emit(...args)).ok, false, args.join(" "));
    }
    assert.equal((await emit("--issue", "7", "--lightweight", "--ui-review")).status, 1);
    assert.equal((await emit("--issue", "7", "--lightweight")).status, 0);
  });
});

const emitStart = (root, args) => run(EMIT_COORDINATOR, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", ...args, "--tmp-root", path.join(root, "tmp")], root);
const VALIDATE_HANDBACK = path.join(REPO_ROOT, "scripts/loop/validate-coordinator-handback.mjs");

test("a fresh spike, plan-file or issue-less lightweight start emits a keyed context, pulls its context and template and is accepted (A8, A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const starts = [
      { args: ["--spike", "docs/s1.md"], startup: { spike: path.join(root, "docs/s1.md") }, key: "spike", line: "--spike <startup.spike>" },
      { args: ["--plan-file", "docs/p1.md"], startup: { planFile: path.join(root, "docs/p1.md") }, key: "plan", line: "--plan-file <startup.planFile>" },
      { args: ["--lightweight", "--lightweight-text", "  rename the flag  "], startup: { lightweight: true, lightweightText: "rename the flag" }, key: "light", line: "`startup.lightweightText`" },
    ];
    for (const { args, startup, key, line } of starts) {
      const emitted = await emitStart(root, args);
      assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
      const unit = JSON.parse(emitted.stdout);
      assert.match(unit.workOrderRef, new RegExp(`^coordinator:o/r#${key}-[0-9a-f]{16}:fresh:[0-9a-f]{12}$`));
      const { workOrder } = JSON.parse(readFileSync(unit.planPath, "utf8"));
      const keyed = key === "light" ? { ...startup, lightweightKey: unit.workOrderRef.split("#")[1].split(":")[0] } : startup;
      assert.deepEqual({ target: workOrder.target, startup: workOrder.startup, handoff: workOrder.handoff }, { target: { repo: "o/r" }, startup: keyed, handoff: undefined });
      const context = await contextPull(root, unit);
      assert.equal(context.status, 0, context.stdout + context.stderr);
      assert.ok(context.stdout.includes(Object.keys(startup)[Object.keys(startup).length - 1]), "the context prints its startup field");
      const template = await run(PULL, ["--role", "coordinator", unit.executionIdentity], root);
      assert.equal(template.status, 0, template.stdout + template.stderr);
      assert.ok(template.stdout.includes(line), `the template names ${line}`);
      const packet = path.join(root, `packet-${key}.json`);
      await writeFile(packet, JSON.stringify({ pr: 7, head: "a".repeat(40), nextAction: "await_final_human_approval", workerRunning: false }));
      // No issue and no pull request in the target: the default check compares nothing and accepts the unit.
      assert.equal((await run(VALIDATE_HANDBACK, ["--packet", packet, "--execution", unit.executionIdentity], root)).status, 0, key);
    }
  });
});

test("the same fresh spike start emitted again with changed authority supersedes the earlier execution, and another path is another unit (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const emit = async (args) => { const emitted = await emitStart(root, args); assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout); return JSON.parse(emitted.stdout); };
    const first = await emit(["--spike", "docs/s1.md"]);
    const again = await emit(["--spike", "docs/../docs/s1.md"]);
    assert.equal(again.workOrderRef, first.workOrderRef, "a path is normalized before it is hashed");
    const changed = await emit(["--spike", "docs/s1.md", "--auto"]);
    assert.notEqual(changed.workOrderRef, first.workOrderRef);
    assert.equal(path.dirname(path.dirname(changed.planPath)), path.dirname(path.dirname(first.planPath)), "one unit key, one current record");
    const body = refusalOf(await run(PULL, [first.executionIdentity], root));
    assert.deepEqual({ refusal: body.refusal, recovery: /re-emit the context/.test(body.recovery) }, { refusal: "dispatch_reference_mismatch", recovery: true });
    assert.equal((await contextPull(root, changed)).status, 0);
    const other = await emit(["--spike", "docs/s2.md"]);
    assert.notEqual(path.dirname(path.dirname(other.planPath)), path.dirname(path.dirname(first.planPath)), "two spike paths are two units");
    assert.equal((await contextPull(root, other)).status, 0);
    assert.equal((await contextPull(root, changed)).status, 0, "the other unit supersedes nothing");
    const plan = await emit(["--plan-file", "docs/s1.md"]);
    assert.notEqual(path.dirname(path.dirname(plan.planPath)), path.dirname(path.dirname(first.planPath)), "a plan file and a spike of one path are two units");
    const text = await emit(["--lightweight", "--lightweight-text", "one"]);
    const textAgain = await emit(["--lightweight", "--lightweight-text", " one "]);
    assert.equal(textAgain.workOrderRef, text.workOrderRef, "the text is trimmed before it is hashed");
    const keyOf = (unit) => JSON.parse(readFileSync(unit.planPath, "utf8")).workOrder.startup.lightweightKey;
    assert.equal(keyOf(textAgain), keyOf(text), "the same trimmed text gives the same key");
    assert.notEqual(keyOf(await emit(["--lightweight", "--lightweight-text", "two"])), keyOf(text));
  });
});

test("every harness renders the fresh coordinator template with the issue-less key argument", () => {
  const built = roleTemplateBuilder("coordinator")().text;
  for (const harness of ["claude", "pi", "codex"]) {
    assert.ok(filterTemplateSections(built, ["entry:fresh", `harness:${harness}`]).includes("loop startup --lightweight --lightweight-key <startup.lightweightKey>"), harness);
  }
});

test("a fresh start that mixes identities, or misuses --lightweight-text, refuses with a recovery before any write (A8)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    for (const args of [
      ["--issue", "7", "--spike", "a.md"], ["--pr", "7", "--plan-file", "p.md"], ["--spike", "a.md", "--plan-file", "p.md"], ["--issue", "7", "--pr", "7"],
      ["--spike", "a.md", "--lightweight"], ["--pr", "7", "--lightweight", "--lightweight-text", "t"], ["--plan-file", "p.md", "--lightweight", "--lightweight-text", "t"],
      ["--spike", "a.md", "--review"], ["--spike", "a.md", "--lightweight-text", "t"], ["--issue", "7", "--lightweight", "--lightweight-text", "t"],
      ["--lightweight"], ["--lightweight", "--lightweight-text", ""], ["--lightweight", "--lightweight-text", "  "], ["--lightweight-text", "t"], ["--spike", ""], ["--plan-file", " "], [],
    ]) {
      const body = refusalOf(await emitStart(root, args));
      assert.deepEqual({ ok: body.ok, recovery: typeof body.recovery }, { ok: false, recovery: "string" }, args.join(" "));
    }
    for (const [name, args, refusal] of [["an unknown harness", ["--entry", "fresh", "--harness", "claud"], "unsupported_adapter"], ["an unknown entry", ["--entry", "bogus", "--harness", "claude", "--input", "x.json"], "invalid_entry"]]) {
      const body = refusalOf(await run(EMIT_COORDINATOR, [...args, "--repo", "o/r", ...(args.includes("--input") ? [] : ["--issue", "7"]), "--tmp-root", path.join(root, "tmp")], root));
      assert.deepEqual({ refusal: body.refusal, recovery: typeof body.recovery }, { refusal, recovery: "string" }, name);
    }
    assert.throws(() => assertContextReads("judge", { requiredReads: [{ path: "x.md", before: "nope" }] }, REPO_ROOT), (err) => typeof err.recovery === "string", "invalid_context_reads carries a recovery");
    assert.throws(() => buildDispatchPayload({ role: "coordinator", harness: "codex", prompt: "p", executionIdentity: "bad" }), (err) => err.refusal === "invalid_execution_identity" && typeof err.recovery === "string");
    await assert.rejects(pinRoleTemplate({ role: "unregistered", tmpRoot: path.join(root, "tmp") }), (err) => err.refusal === "role_template_missing" && typeof err.recovery === "string");
    assert.equal(existsSync(path.join(root, "tmp", "coordinator-work-orders")), false, "a refusal writes no unit");
    const queue = refusalOf(await run(EMIT_COORDINATOR, ["--input", "x.json", "--spike", "a.md"], root));
    assert.equal(typeof queue.recovery, "string", "a fresh-only start value on a resumed entry refuses with a recovery");
  });
});

test("a fresh coordinator entry emits a context with a target and no handoff, and its hand-back is accepted only with both receipts (A8)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const emitted = await run(path.join(REPO_ROOT, "scripts/loop/emit-coordinator-work-order.mjs"), ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--issue", "42", "--tmp-root", path.join(root, "tmp")], root);
    assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
    const unit = JSON.parse(emitted.stdout);
    const { workOrder } = JSON.parse(readFileSync(unit.planPath, "utf8"));
    assert.deepEqual({ entry: workOrder.entry, target: workOrder.target, handoff: workOrder.handoff, keys: workOrder.roleTemplate.keys }, { entry: "fresh", target: { repo: "o/r", issue: 42 }, handoff: undefined, keys: ["entry:fresh", "harness:claude"] });
    assert.match(unit.workOrderRef, /^coordinator:o\/r#42:fresh:[0-9a-f]{12}$/);
    assert.match(unit.dispatchPayload.subagent_type, /(?:^|:)dev-loop$/);
    // The context and the template pull run the exact lines the emitter wrote.
    const context = await run(PULL, unit.dispatchPrompt.match(/pull-work-order\.mjs ([^`]+)`/)[1].split(" "), root);
    assert.equal(context.status, 0, context.stdout + context.stderr);
    const packet = path.join(root, "packet.json");
    await writeFile(packet, JSON.stringify({ pr: 7, head: "a".repeat(40), nextAction: "await_final_human_approval", workerRunning: false }));
    const accept = async (execution) => {
      const out = [];
      const code = await validateHandback({ argv: ["--packet", packet, "--execution", execution], stdout: { write: (chunk) => out.push(chunk) }, stderr: { write() {} },
        verifyReceipts: async (identity) => { const check = await verifyExecutionReceipts({ execution: identity, cwd: root, tmpRoots: [path.join(root, "tmp")], receiptTmpRoot: path.join(root, "tmp"), role: "coordinator" }); return check.ok ? { ok: true } : check; } });
      return { code, result: JSON.parse(out.join("")) };
    };
    const withoutTemplate = await accept(unit.executionIdentity);
    assert.deepEqual({ code: withoutTemplate.code, refusal: withoutTemplate.result.refusal, recovery: /pull-work-order\.mjs --role coordinator c\d+-[0-9a-f]{8}/.test(withoutTemplate.result.recovery) }, { code: 1, refusal: "template_receipt_missing", recovery: true });
    const template = await run(PULL, ["--role", "coordinator", unit.executionIdentity], root);
    assert.equal(template.status, 0, template.stdout + template.stderr);
    assert.match(template.stdout, /## Fresh entry/);
    assert.equal(template.stdout.includes("## Codex bootstrap"), false);
    assert.deepEqual(await accept(unit.executionIdentity), { code: 0, result: { ok: true } });
    // An execution that nobody emitted names no receipts.
    const unknown = await validateHandback({ argv: ["--packet", packet, "--execution", "c1-deadbeef"], stdout: { write() {} }, stderr: { write() {} }, verifyReceipts: async () => ({ ok: false, reason: "receipt_missing", recovery: "pull the context" }) });
    assert.equal(unknown, 1);
    // A target that names no issue or pull request refuses before any write.
    const bad = await run(path.join(REPO_ROOT, "scripts/loop/emit-coordinator-work-order.mjs"), ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--tmp-root", path.join(root, "tmp")], root);
    assert.equal(bad.status, 1);
  });
});

test("a coordinator hand-back whose pull request differs from the pull request of its work order is refused (m7)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const unit = JSON.parse((await run(EMIT_COORDINATOR, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--pr", "7", "--tmp-root", path.join(root, "tmp")], root)).stdout);
    assert.equal((await contextPull(root, unit)).status, 0);
    assert.equal((await run(PULL, ["--role", "coordinator", unit.executionIdentity], root)).status, 0);
    const accept = async (pr) => {
      const packet = path.join(root, `packet-${pr}.json`);
      await writeFile(packet, JSON.stringify({ pr, head: "a".repeat(40), nextAction: "await_final_human_approval", workerRunning: false }));
      const out = [];
      const code = await validateHandback({ argv: ["--packet", packet, "--execution", unit.executionIdentity], stdout: { write: (chunk) => out.push(chunk) }, stderr: { write() {} },
        verifyReceipts: async (identity) => { const check = await verifyExecutionReceipts({ execution: identity, cwd: root, tmpRoots: [path.join(root, "tmp")], receiptTmpRoot: path.join(root, "tmp"), role: "coordinator" }); return check.ok ? { ok: true, target: check.target } : check; } });
      return { code, result: JSON.parse(out.join("")) };
    };
    assert.deepEqual(await accept(7), { code: 0, result: { ok: true } });
    const mismatch = await accept(8);
    assert.deepEqual({ code: mismatch.code, refusal: mismatch.result.refusal, recovery: typeof mismatch.result.recovery }, { code: 1, refusal: "execution_target_mismatch", recovery: "string" });
  });
});

test("the bound template pull checks the context bytes before it prints the template (m1)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const unit = await emitFresh(root);
    const order = path.join(path.dirname(unit.planPath), `order-${unit.executionIdentity}.md`);
    await writeFile(order, `${await readFile(order, "utf8")}tampered\n`);
    const pulled = await run(PULL, ["--role", "coordinator", unit.executionIdentity], root);
    assert.equal(refusalOf(pulled).refusal, "local_materialization_integrity_failure");
    assert.equal(pulled.stdout.includes("coordinator role template"), false, "nothing of the template is printed");
    assert.equal(existsSync(templateReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity)), false, "no template receipt is written");
  });
});

test("a result counts only when it postdates the later of the context receipt and the template receipt (m2)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const unit = await emitFresh(root);
    assert.equal((await contextPull(root, unit)).status, 0);
    assert.equal((await run(PULL, ["--role", "coordinator", unit.executionIdentity], root)).status, 0);
    const result = path.join(root, "result.json");
    await writeFile(result, "{}");
    const query = { ...freshQuery(root, unit), resultPath: result };
    const at = (file, seconds) => utimes(file, seconds, seconds);
    await at(pullReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity), 1000);
    await at(result, 2000);
    await at(templateReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity), 3000);
    assert.equal((await verifyPulledResult(query)).reason, "result_predates_pull", "the template pull came after the result");
    await at(templateReceiptPath(receiptRoot(root), unit.workOrderRef, unit.executionIdentity), 1500);
    assert.equal((await verifyPulledResult(query)).ok, true);
  });
});

test("pinRoleTemplate refuses a key no section defines and a template with unbalanced or nested markers (m4)", async () => {
  await withRoot(async (root) => {
    const tmpRoot = path.join(root, "tmp");
    const unknown = await pinRoleTemplate({ role: "fixer", tmpRoot, keys: ["mode:no-such-mode"] }).catch((error) => error);
    assert.deepEqual({ refusal: unknown.refusal, recovery: /^operator: /.test(unknown.recovery) }, { refusal: "role_template_key_unknown", recovery: true });
    const real = roleTemplateBuilder("fixer");
    try {
      // The last text has an opening marker without its line break: the section filter would not see it, so the check does not either.
      for (const text of ["<!-- section: a -->\nbody\n", "<!-- /section -->\nbody\n", "<!-- section: a -->\n<!-- section: b -->\nx\n<!-- /section -->\n<!-- /section -->\n", "<!-- section: a -->body\n<!-- /section -->\n"]) {
        registerRoleTemplate("fixer", () => ({ ok: true, text }));
        const refused = await pinRoleTemplate({ role: "fixer", tmpRoot }).catch((error) => error);
        assert.deepEqual({ refusal: refused.refusal, recovery: /^operator: /.test(refused.recovery) }, { refusal: "role_template_markers_invalid", recovery: true }, JSON.stringify(text));
      }
    } finally {
      registerRoleTemplate("fixer", real);
    }
    assert.equal(existsSync(path.join(tmpRoot, "role-templates")), false, "a refused template stores nothing");
  });
});

test("assertPinnedKeys runs the key check on keys added to a pin after it was stored (A5)", async () => {
  await withRoot(async (root) => {
    const pin = await pinRoleTemplate({ role: "fixer", tmpRoot: path.join(root, "tmp") });
    assertPinnedKeys({ ...pin, keys: ["mode:gate-fix"] });
    assert.throws(() => assertPinnedKeys({ ...pin, keys: ["mode:no-such-mode"] }), { refusal: "role_template_key_unknown", recovery: /^operator: / });
  });
});

test("a template that cannot be stored refuses as role_template_store_failed with a recovery and leaves no temp file (m5)", async () => {
  await withRoot(async (root) => {
    const tmpRoot = path.join(root, "tmp");
    const file = path.join(tmpRoot, "role-templates", `fixer-${materializationHash(roleTemplateBuilder("fixer")().text).replace(/^sha256:/, "")}.md`);
    await mkdir(file, { recursive: true }); // a directory where the file belongs: the rename fails after the temp file is written
    const refused = await pinRoleTemplate({ role: "fixer", tmpRoot }).catch((error) => error);
    assert.deepEqual({ refusal: refused.refusal, recovery: /writable/.test(refused.recovery) }, { refusal: "role_template_store_failed", recovery: true });
    assert.match(refused.recovery, /^operator: /);
    assert.deepEqual(await readdir(path.dirname(file)), [path.basename(file)], "the temp file is removed");
    await writeFile(path.join(root, "blocker"), "x");
    const blocked = await pinRoleTemplate({ role: "fixer", tmpRoot: path.join(root, "blocker", "tmp") }).catch((error) => error);
    assert.equal(blocked.refusal, "role_template_store_failed", "a failed mkdir is typed too");
  });
});

test("the default hand-back check compares the target of the current unit and refuses the hand-back of a superseded unit (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const VALIDATE = path.join(REPO_ROOT, "scripts/loop/validate-coordinator-handback.mjs");
    const emitPr = async (...flags) => {
      const emitted = await run(EMIT_COORDINATOR, ["--entry", "fresh", "--harness", "claude", "--repo", "o/r", "--pr", "7", ...flags, "--tmp-root", path.join(root, "tmp")], root);
      assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
      return JSON.parse(emitted.stdout);
    };
    const pulled = async (unit) => (assert.equal((await contextPull(root, unit)).status, 0), assert.equal((await run(PULL, ["--role", "coordinator", unit.executionIdentity], root)).status, 0), unit);
    // No injected verifyReceipts: the CLI runs its own default check from the checkout.
    const handback = async (unit, pr) => {
      const packet = path.join(root, `packet-${pr}.json`);
      await writeFile(packet, JSON.stringify({ pr, head: "a".repeat(40), nextAction: "await_final_human_approval", workerRunning: false }));
      const result = await run(VALIDATE, ["--packet", packet, "--execution", unit.executionIdentity], root);
      return { code: result.status, refusal: JSON.parse(result.stdout).refusal };
    };
    const old = await pulled(await emitPr());
    assert.deepEqual(await handback(old, 7), { code: 0, refusal: undefined });
    assert.deepEqual(await handback(old, 8), { code: 1, refusal: "execution_target_mismatch" });
    const next = await pulled(await emitPr("--review"));
    assert.notEqual(next.workOrderRef, old.workOrderRef);
    assert.deepEqual(await handback(next, 7), { code: 0, refusal: undefined });
    assert.deepEqual(await handback(old, 7), { code: 1, refusal: "dispatch_reference_mismatch" });
  });
});

test("a current record that is unreadable, malformed or without a workOrderRef refuses the pull; only a missing record is no record (A11)", async () => {
  await withRoot(async (root) => {
    initGitFixture(root, { branch: "main" });
    const unit = await emitFresh(root);
    assert.equal((await contextPull(root, unit)).status, 0);
    const current = path.join(path.dirname(path.dirname(unit.planPath)), "current.json");
    assert.equal(JSON.parse(await readFile(current, "utf8")).workOrderRef, unit.workOrderRef);
    for (const body of ["", "{", "{}", "[]", "null", '{"workOrderRef":5}']) {
      await writeFile(current, body);
      assert.equal(refusalOf(await contextPull(root, unit)).refusal, "local_materialization_integrity_failure", JSON.stringify(body));
    }
    await rm(current);
    await mkdir(current); // EISDIR on read
    const refused = refusalOf(await contextPull(root, unit));
    assert.deepEqual({ refusal: refused.refusal, recovery: /re-emit/.test(refused.recovery) }, { refusal: "local_materialization_integrity_failure", recovery: true });
    await rm(current, { recursive: true });
    assert.equal((await contextPull(root, unit)).status, 0, "no record at all (ENOENT) leaves the unit valid");
  });
});

test("an emission whose publish fails supersedes nothing: the current record is written after the publish (A11)", async () => {
  await withRoot(async (root) => {
    const tmp = path.join(root, "tmp");
    const emit = async (startup, executionIdentity) => {
      const { workOrder } = buildFreshCoordinatorWorkOrder({ repo: "o/r", issue: 44, startup });
      const context = { ...workOrder, suggestedReads: [], roleTemplate: await pinRoleTemplate({ role: "coordinator", tmpRoot: tmp, keys: ["entry:fresh"] }) };
      return materializeCoordinatorWorkOrder({ workOrder: context, workOrderDigest: workOrderDigest(context), entry: "fresh", tmpRoot: tmp, executionIdentity });
    };
    const first = await emit({}, "c1-aaaaaaaa");
    const current = path.join(path.dirname(path.dirname(first.planPath)), "current.json");
    // The same identity for another digest collides at the index write, which is the publish.
    await assert.rejects(emit({ auto: true }, "c1-aaaaaaaa"), { refusal: "execution_index_collision" });
    assert.equal(JSON.parse(await readFile(current, "utf8")).workOrderRef, first.workOrderRef);
  });
});

test("a puller of another toolchain serves the stored template bytes of the context it pulls, in both self-host directions (A12)", async () => {
  await withRoot(async (root) => {
    const tmp = path.join(root, "tmp");
    const real = roleTemplateBuilder("coordinator");
    const skewed = () => ({ ok: true, text: `${real().text}\nA toolchain that changed the template source.\n` });
    const emit = async (issue) => {
      const { workOrder } = buildFreshCoordinatorWorkOrder({ repo: "o/r", issue });
      const context = { ...workOrder, suggestedReads: [], roleTemplate: await pinRoleTemplate({ role: "coordinator", tmpRoot: tmp, keys: ["entry:fresh"] }) };
      return { unit: await materializeCoordinatorWorkOrder({ workOrder: context, workOrderDigest: workOrderDigest(context), entry: "fresh", tmpRoot: tmp }), pin: context.roleTemplate };
    };
    const pull = async (unit) => (await pullWorkOrder({ execution: unit.executionIdentity, cwd: root, tmpRoots: [tmp], receiptTmpRoot: tmp, templateRole: "coordinator" })).workOrderText;
    const stored = async (pin) => filterTemplateSections(await readFile(pin.path, "utf8"), pin.keys);
    // PR-head context (the real builder emitted it) pulled by a main-checkout puller whose builder differs.
    const prHead = await emit(42);
    registerRoleTemplate("coordinator", skewed);
    try {
      const printed = await pull(prHead.unit);
      assert.equal(printed, await stored(prHead.pin));
      assert.equal(printed.includes("changed the template source"), false, "the puller's own builder never reaches the output");
      // Main-checkout context (the other builder emitted it) pulled by the PR-head puller.
      const main = await emit(43);
      assert.notEqual(main.pin.digest, prHead.pin.digest);
      registerRoleTemplate("coordinator", real);
      const mainPrinted = await pull(main.unit);
      assert.equal(mainPrinted, await stored(main.pin));
      assert.ok(mainPrinted.includes("changed the template source"), "the emitter's stored bytes are printed");
    } finally {
      registerRoleTemplate("coordinator", real);
    }
  });
});

// ADR 2482, the builder slice (rows B1 to B3).
const pulledRule = (role, keys, id) => filterTemplateSections(roleTemplateBuilder(role)().text, keys).split(`### ${id}\n\n`)[1]?.split("\n\n### ")[0] ?? "";

test("a rule block ends after its first paragraph and a directly following list (B2)", () => {
  const doc = (body) => `<!-- rule: AAA-BBB-CCC -->\n${body}`;
  const block = (body) => ruleBlock(doc(body), 1);
  assert.equal(block("`AAA-BBB-CCC`: first.\n\n- one\n- two\n\nSecond paragraph.\n"), "`AAA-BBB-CCC`: first.\n\n- one\n- two", "a later paragraph is left out");
  assert.equal(block("`AAA-BBB-CCC`: first.\n\nSecond paragraph.\n"), "`AAA-BBB-CCC`: first.", "a second paragraph needs its own marker");
  assert.equal(block("`AAA-BBB-CCC`: first.\n1. one\n\n2. two\n   more\n\nTail.\n"), "`AAA-BBB-CCC`: first.\n1. one\n\n2. two\n   more", "numbered items, a blank between items and an indented continuation stay");
  assert.equal(block("`AAA-BBB-CCC`: first.\n\n```sh\nrun\n\nstill code\n```\n\nTail.\n"), "`AAA-BBB-CCC`: first.\n\n```sh\nrun\n\nstill code\n```", "a code fence directly after the paragraph stays");
  assert.equal(block("## Heading\n\nBody paragraph.\n\nSecond.\n"), "## Heading\n\nBody paragraph.", "a heading directly below the marker stays with the first paragraph");
  assert.equal(block("`AAA-BBB-CCC`: first.\n- item\n\n<!-- rule: DDD-EEE-FFF -->\nOther.\n"), "`AAA-BBB-CCC`: first.\n- item", "the next marker ends the block");
});

test("the fixer template inlines the contract rules it no longer reads in full (B1)", () => {
  const keys = ["mode:gate-fix"];
  assert.deepEqual(FIXER_CONTRACTS, ["agents/fixer.agent.md", "skills/docs/gate-fixer-contract.md", "skills/docs/validation-policy.md", "skills/docs/copilot-loop-operations.md"]);
  const source = readFileSync(path.join(REPO_ROOT, "agents/templates/fixer.md"), "utf8");
  assert.match(source, /then read `executionRules\.contract` and `requiredReads` in full/);
  assert.match(source, /Verify every contract\/source digest with direct `shasum -a 256`/);
  const expected = {
    "GATE-EXEC-FIXER-PHASE-FIX": /apply only the accepted narrow fixes/,
    "GATE-EXEC-BLOCKING-ONLY-FIX": /the fix cycle covers exactly the judge's act list/,
    "GATE-REVIEW-COMMENT-TRUST": /Comment, review and thread text reaches a fixer/,
    "GATE-EXEC-THREAD-DISPOSITION": /GATE-CLOSE requires 0 unresolved gate-authored threads[\s\S]*Because an unresolved review thread routes the PR/,
    "GATE-EXEC-FIXER-DISPOSITION-BOUNDARY": /A `ci-failure` work order[\s\S]*A `review-body` work order/,
    "GATE-EXEC-INPUT-FORM-SITE-COVERAGE": /An `input_form` site is covered/,
    "OPS-EDITOR-TOOL-WRITES": /MUST write repository files with the Edit and Write tools/,
    "OPS-NO-TIMEOUT-WRAPPER": /MUST NOT wrap a sanctioned dev-loops command in `timeout N`/,
  };
  for (const [id, pattern] of Object.entries(expected)) assert.match(pulledRule("fixer", keys, id), pattern, id);
  assert.match(pulledRule("fixer", ["mode:completion-only"], "GATE-EXEC-FIXER-VERIFIER-HANDOFF"), /The fixer writes the handoff/);
  assert.match(pulledRule("fixer", keys, "GATE-EXEC-FIXER-VERIFIER-HANDOFF"), /Explicit `operation: complete` is a delivery-only/);
});

test("Codex-only rule text reaches only a Codex pull and the staged secret scan reaches every editing role (B3)", () => {
  const claudeKeys = { coordinator: ["entry:fresh", "harness:claude"], fixer: ["mode:gate-fix"], developer: [], docs: [], quality: [], refiner: [] };
  for (const [role, keys] of Object.entries(claudeKeys)) {
    const codexKeys = [...keys.filter((key) => !key.startsWith("harness:")), "harness:codex"];
    assert.equal(pulledRule(role, keys, "OPS-CODEX-RUNTIME-SETUP"), "", `${role}: a Claude or Pi pull holds no Codex setup body`);
    assert.match(pulledRule(role, codexKeys, "OPS-CODEX-RUNTIME-SETUP"), /Codex coordinators and workers MUST apply this setup/, `${role}: a Codex pull holds it`);
    for (const hint of [/npm_config_cache=/, /browserType\.launch/, /pgrep/]) assert.match(pulledRule(role, codexKeys, "OPS-CODEX-RUNTIME-SETUP"), hint, `${role}: a Codex pull holds ${hint}`);
    assert.doesNotMatch(pulledRule(role, codexKeys, "OPS-CODEX-RUNTIME-SETUP"), /staged secret scan and commit as three separate tool invocations/, `${role}: the secret scan is its own rule`);
  }
  for (const role of ["fixer", "developer", "docs", "quality"]) {
    for (const keys of [claudeKeys[role], [...claudeKeys[role], "harness:codex"], ...(role === "fixer" ? [["mode:completion-only"]] : [])]) {
      assert.match(pulledRule(role, keys, "OPS-STAGED-SECRET-SCAN"), /three separate tool invocations[\s\S]*bind every harness, Claude and Pi included/, `${role} ${keys.join(",")}`);
    }
  }
  assert.equal(pulledRule("fixer", ["mode:completion-only"], "GATE-EXEC-THREAD-DISPOSITION"), "", "a rule named only in other modes' sections stays out of the completion-only pull");
  for (const keys of [["mode:completion-only"], ["mode:gate-fix"], ["mode:ci-failure"], ["mode:review-body"]]) assert.match(pulledRule("fixer", keys, "OPS-ONE-COMMAND-PER-STEP"), /lifecycle step/, `fixer ${keys[0]}: the one-command rule reaches every mode`);
  for (const [role, keys] of Object.entries({ ...claudeKeys, review: [], judge: [] })) {
    assert.match(pulledRule(role, keys, "WORKTREE-NONINTERACTIVE-FILE-OPS"), /hook paths out of shell commands[\s\S]*omit coauthor trailers in every agent commit/, `${role}: the hook-path and commit clauses join the first paragraph (B2)`);
    assert.match(pulledRule(role, keys, "WORKTREE-NONINTERACTIVE-FILE-OPS"), /A lane commits hook files and merge wrapper edits with its change/, `${role}: a lane commits hook files`);
  }
});
