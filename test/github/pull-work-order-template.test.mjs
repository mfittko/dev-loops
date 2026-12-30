// ADR 2482 (S0, rows E2 and E3): the pull serves the bound template pull and the lookup form, and acceptance
// requires a template receipt only when the context pins a template. A fixture role stands in for the emitters, which S0 does not change.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { WORK_ORDER_ROLES, WorkOrderRefusal, materializationHash, pullReceiptPath, pullWorkOrder, registerWorkOrderRole, templateReceiptPath, verifyPullReceipt, verifyPulledResult, workOrderDigest, writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mts";
import { registerRoleTemplate, roleTemplateBuilder, unregisterRoleTemplate } from "../../scripts/github/_role-template.mts";
import { runCli as pullCli } from "../../scripts/github/pull-work-order.mts";
import { TOOLCHAIN_ROOT } from "../../scripts/loop/_repo-root-resolver.mts";
import { runForCode, withTempDir } from "../_helpers.mjs";

const pullMain = (argv, io) => runForCode(pullCli, argv, io);

const IDENTITY = "q1790000000000-abcdef12";
const REF = "quality:o/r#1:fixture";
const TEMPLATE = "# Quality template\n\nGeneric text.\n";
const CONTEXT = "context of the order\n";
// The tests register fixture roles and templates in process-global registries: each test restores what it found.
async function withDir(fn) {
  const roles = ["quality", "docs"];
  const adapters = roles.map((role) => WORK_ORDER_ROLES.get(role));
  const builders = roles.map((role) => roleTemplateBuilder(role));
  try {
    return await withTempDir(async (dir) => fn(await realpath(dir)), { prefix: "dev-loops-template-pull-" });
  } finally {
    roles.forEach((role, i) => {
      if (adapters[i]) registerWorkOrderRole(role, adapters[i]); else WORK_ORDER_ROLES.delete(role);
      if (builders[i]) registerRoleTemplate(role, builders[i]); else unregisterRoleTemplate(role);
    });
  }
}

// One emitted fixture unit: the context, its index entry and (when pinned) the stored template.
async function seed(root, { pinned = true } = {}) {
  const tmp = path.join(root, "tmp");
  const templatePath = path.join(tmp, "role-templates", "quality-fixture.md");
  const digest = materializationHash(TEMPLATE);
  await mkdir(path.dirname(templatePath), { recursive: true });
  await writeFile(templatePath, TEMPLATE, "utf8");
  const contextPath = path.join(tmp, "context.md");
  await writeFile(contextPath, CONTEXT, "utf8");
  const workOrder = { role: "quality", task: "fixture", ...(pinned ? { roleTemplate: { role: "quality", path: templatePath, digest } } : {}) };
  const unit = { workOrder, workOrderDigest: workOrderDigest(workOrder), executionIdentity: IDENTITY, materializationPath: contextPath, materializationHash: materializationHash(CONTEXT), subject: { id: 1 } };
  registerWorkOrderRole("quality", { locate: async ({ ref }) => (ref === REF ? unit : null), validate: () => null });
  await writeExecutionIndex(tmp, { executionIdentity: IDENTITY, workOrderRef: REF, workOrderDigest: unit.workOrderDigest });
  const query = { receiptTmpRoot: tmp, workOrderRef: REF, workOrderDigest: unit.workOrderDigest, executionIdentity: IDENTITY, role: "quality" };
  const pull = (over = {}) => pullWorkOrder({ execution: IDENTITY, tmpRoots: [tmp], receiptTmpRoot: tmp, ...over });
  return { tmp, templatePath, digest, unit, query, pull };
}

const refusalOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (err) => (assert.ok(err instanceof WorkOrderRefusal, String(err)), err));

async function runMain(argv, options) {
  const out = [];
  const err = [];
  const write = [process.stdout.write, process.stderr.write];
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (err.push(String(chunk)), true);
  try {
    const status = await pullMain(argv, options);
    return { status, stdout: out.join(""), stderr: err.join("") };
  } finally {
    [process.stdout.write, process.stderr.write] = write;
  }
}

test("the bound template pull prints the stored bytes and writes a template receipt bound to the identity and the digest", async () => {
  await withDir(async (root) => {
    const { tmp, digest, unit, query, pull } = await seed(root);
    const pulled = await pull({ templateRole: "quality" });
    assert.equal(pulled.workOrderText, TEMPLATE);
    const receipt = JSON.parse(await readFile(templateReceiptPath(tmp, REF, IDENTITY), "utf8"));
    assert.deepEqual({ ...receipt, pulledAt: undefined }, { executionIdentity: IDENTITY, role: "quality", workOrderRef: REF, workOrderDigest: unit.workOrderDigest, templateDigest: digest, pulledAt: undefined });
    // A re-pull keeps the first template receipt.
    assert.equal((await pull({ templateRole: "quality" })).receipt.pulledAt, receipt.pulledAt);
    assert.equal(existsSync(pullReceiptPath(tmp, REF, IDENTITY)), false, "the template pull writes no context receipt");
    assert.equal((await pull()).workOrderText, CONTEXT);
    assert.equal((await verifyPullReceipt(query)).ok, true);
  });
});

test("an order that pins a template passes acceptance only with a matching template receipt (row E3)", async () => {
  await withDir(async (root) => {
    const { tmp, digest, query, pull } = await seed(root);
    const first = (await pull()).receipt;
    assert.equal(first.templateDigest, digest, "the context receipt records the pinned digest");
    // A context re-pull before the template pull keeps the first receipt, so its pull time stays the first pull.
    assert.equal((await pull()).receipt.pulledAt, first.pulledAt);
    assert.equal((await verifyPullReceipt(query)).reason, "template_receipt_missing");
    const result = path.join(root, "result.json");
    assert.equal((await verifyPulledResult({ ...query, resultPath: result })).reason, "template_receipt_missing");
    await pull({ templateRole: "quality" });
    await writeFile(result, "{}", "utf8"); // the result postdates both pulls
    assert.equal((await verifyPullReceipt(query)).ok, true);
    assert.equal((await verifyPulledResult({ ...query, resultPath: result })).ok, true);
    const stored = JSON.parse(await readFile(templateReceiptPath(tmp, REF, IDENTITY), "utf8"));
    for (const over of [{ templateDigest: `sha256:${"0".repeat(64)}` }, { executionIdentity: "q1-deadbeef" }, { role: "review" }, { workOrderDigest: "sha256:0" }, { workOrderRef: "quality:other" }]) {
      await writeFile(templateReceiptPath(tmp, REF, IDENTITY), JSON.stringify({ ...stored, ...over }), "utf8");
      assert.equal((await verifyPullReceipt(query)).reason, "template_receipt_mismatch", JSON.stringify(over));
    }
    await writeFile(templateReceiptPath(tmp, REF, IDENTITY), "{ truncated", "utf8");
    assert.equal((await verifyPullReceipt(query)).reason, "template_receipt_missing");
  });
});

test("a kept context receipt without templateDigest is rewritten for a pinned order, so the template receipt stays required", async () => {
  await withDir(async (root) => {
    const { tmp, digest, query, pull } = await seed(root);
    const { templateDigest, ...stale } = (await pull()).receipt;
    assert.equal(templateDigest, digest);
    await writeFile(pullReceiptPath(tmp, REF, IDENTITY), JSON.stringify(stale), "utf8");
    assert.equal((await verifyPullReceipt(query)).reason, "template_not_pinned", "the stale receipt names no pinned template, so acceptance refuses it");
    assert.equal((await pull()).receipt.templateDigest, digest);
    assert.equal(JSON.parse(await readFile(pullReceiptPath(tmp, REF, IDENTITY), "utf8")).templateDigest, digest);
    assert.equal((await verifyPullReceipt(query)).reason, "template_receipt_missing");
  });
});

test("an order that pins no template is refused at acceptance with template_not_pinned (row E5), and refuses the template pull with role_template_not_pinned (row E2)", async () => {
  await withDir(async (root) => {
    const { tmp, query, pull } = await seed(root, { pinned: false });
    assert.equal((await pull()).receipt.templateDigest, undefined);
    const accepted = await verifyPullReceipt(query);
    assert.equal(accepted.reason, "template_not_pinned");
    assert.match(accepted.recovery, /re-emit the context/);
    const refused = await refusalOf(pull({ templateRole: "quality" }));
    assert.equal(refused.refusal, "role_template_not_pinned");
    assert.match(refused.recovery, /no template pull is needed/);
    assert.equal(existsSync(templateReceiptPath(tmp, REF, IDENTITY)), false);
  });
});

test("a role other than the identity's role refuses with dispatch_identity_mismatch and names the line to run", async () => {
  await withDir(async (root) => {
    const { tmp, pull } = await seed(root);
    for (const execution of [IDENTITY, "x1-deadbeef"]) {
      const refused = await refusalOf(pull({ execution, templateRole: "review" }));
      assert.equal(refused.refusal, "dispatch_identity_mismatch");
      assert.ok(execution !== IDENTITY || refused.recovery === `dev-loops-run scripts/github/pull-work-order.mjs --role quality ${IDENTITY}`, refused.recovery);
    }
    assert.equal(existsSync(templateReceiptPath(tmp, REF, IDENTITY)), false);
  });
});

test("a role mismatch with a malformed identity returns the fallback recovery, never a command built from the identity", async () => {
  await withDir(async (root) => {
    const { pull } = await seed(root);
    for (const execution of ["q1 x; id", "q1 x", "q1;rm x"]) {
      const refused = await refusalOf(pull({ execution, templateRole: "review" }));
      assert.equal(refused.refusal, "dispatch_identity_mismatch");
      assert.equal(refused.recovery, "pull with the exact line of the dispatch pointer", execution);
    }
  });
});

test("a stored template that changed or vanished refuses with local_materialization_integrity_failure and writes no receipt", async () => {
  await withDir(async (root) => {
    const { tmp, templatePath, pull } = await seed(root);
    await writeFile(templatePath, `${TEMPLATE}tampered\n`, "utf8");
    const changed = await refusalOf(pull({ templateRole: "quality" }));
    assert.equal(changed.refusal, "local_materialization_integrity_failure");
    assert.match(changed.recovery, /re-emit the context/);
    await rm(templatePath);
    assert.equal((await refusalOf(pull({ templateRole: "quality" }))).refusal, "local_materialization_integrity_failure");
    assert.equal(existsSync(templateReceiptPath(tmp, REF, IDENTITY)), false);
    // A pin without a string path or digest refuses the same way.
    const malformed = { role: "quality", task: "fixture", roleTemplate: { role: "quality" } };
    registerWorkOrderRole("quality", { locate: async () => ({ workOrder: malformed, workOrderDigest: workOrderDigest(malformed), executionIdentity: IDENTITY, materializationPath: path.join(tmp, "context.md"), materializationHash: materializationHash(CONTEXT), subject: {} }), validate: () => null });
    const bad = await refusalOf(pullWorkOrder({ ref: REF, digest: workOrderDigest(malformed), execution: IDENTITY, tmpRoots: [tmp], receiptTmpRoot: tmp, templateRole: "quality" }));
    assert.equal(bad.refusal, "local_materialization_integrity_failure");
  });
});

test("a pin with a relative path, or with the role of another work order, refuses with local_materialization_integrity_failure and reads nothing", async () => {
  await withDir(async (root) => {
    const { tmp, templatePath, digest } = await seed(root);
    const refuseWith = async (pin) => {
      const order = { role: "quality", task: "fixture", roleTemplate: pin };
      registerWorkOrderRole("quality", { locate: async () => ({ workOrder: order, workOrderDigest: workOrderDigest(order), executionIdentity: IDENTITY, materializationPath: path.join(tmp, "context.md"), materializationHash: materializationHash(CONTEXT), subject: {} }), validate: () => null });
      return refusalOf(pullWorkOrder({ ref: REF, digest: workOrderDigest(order), execution: IDENTITY, tmpRoots: [tmp], receiptTmpRoot: tmp, templateRole: "quality" }));
    };
    assert.equal((await refuseWith({ role: "quality", path: path.relative(process.cwd(), templatePath), digest })).refusal, "local_materialization_integrity_failure");
    assert.equal((await refuseWith({ role: "review", path: templatePath, digest })).refusal, "local_materialization_integrity_failure");
    assert.equal(existsSync(templateReceiptPath(tmp, REF, IDENTITY)), false);
  });
});

test("the CLI serves the bound form and prints the refusal JSON with its recovery", async () => {
  await withDir(async (root) => {
    const { tmp } = await seed(root);
    const options = { cwd: root, receiptTmpRoot: tmp };
    const bound = await runMain(["--role", "quality", IDENTITY, "--tmp-root", tmp], options);
    assert.deepEqual({ status: bound.status, stdout: bound.stdout }, { status: 0, stdout: TEMPLATE });
    const mismatch = await runMain(["--role", "judge", IDENTITY, "--tmp-root", tmp], options);
    assert.equal(mismatch.status, 1);
    assert.deepEqual({ refusal: JSON.parse(mismatch.stdout).refusal, hasRecovery: typeof JSON.parse(mismatch.stdout).recovery }, { refusal: "dispatch_identity_mismatch", hasRecovery: "string" });
    const plain = await runMain([IDENTITY, "--tmp-root", tmp], options);
    assert.deepEqual({ status: plain.status, stdout: plain.stdout }, { status: 0, stdout: CONTEXT });
  });
});

test("the lookup form builds the registered template with its digest and writes no receipt; a role without a source refuses with role_template_missing", async () => {
  await withDir(async (root) => {
    const built = "# Built from this checkout\n";
    registerRoleTemplate("quality", () => ({ ok: true, text: built }));
    const lookup = await runMain(["--role", "quality"], { cwd: root, receiptTmpRoot: path.join(root, "tmp") });
    assert.deepEqual({ status: lookup.status, stdout: lookup.stdout }, { status: 0, stdout: `digest: ${materializationHash(built)}\ntoolchainRoot: ${TOOLCHAIN_ROOT}\n\n${built}` });
    assert.ok(path.isAbsolute(TOOLCHAIN_ROOT), "the lookup names the absolute root its contract paths resolve against");
    assert.equal(existsSync(path.join(root, "tmp")), false, "the lookup writes nothing");
    unregisterRoleTemplate("docs"); // every role has a template source now, so the fixture drops one
    const missing = await runMain(["--role", "docs"], { cwd: root });
    assert.equal(missing.status, 1);
    const body = JSON.parse(missing.stdout);
    assert.equal(body.refusal, "role_template_missing");
    assert.match(body.recovery, /pull-work-order\.mjs <executionIdentity>/);
    registerRoleTemplate("docs", () => ({ ok: false, reason: "contract_drift", error: "drift", recovery: "operator: reinstall" }));
    const drift = JSON.parse((await runMain(["--role", "docs"], { cwd: root })).stdout);
    assert.deepEqual({ refusal: drift.refusal, error: drift.error, recovery: drift.recovery }, { refusal: "contract_drift", error: "drift", recovery: "operator: reinstall" });
  });
});

test("the lookup form fails closed on a malformed .devloops instead of printing a template without the repo layer", async () => {
  await withDir(async (root) => {
    registerRoleTemplate("quality", () => ({ ok: true, text: "# Built\n" }));
    await writeFile(path.join(root, ".devloops"), "version: 1\nstrategy: [unterminated\n", "utf8");
    const failed = await runMain(["--role", "quality"], { cwd: root });
    assert.deepEqual({ status: failed.status, stdout: failed.stdout }, { status: 2, stdout: "" });
    assert.match(failed.stderr, /config_load_failed: invalid dev-loops config: \.devloops: Invalid config file/);
  });
});

test("an unknown role exits 1 with a usage error that lists the registered roles (A3)", async () => {
  for (const argv of [["--role", "nobody"], ["--role", "nobody", IDENTITY]]) {
    const result = await runMain(argv, { cwd: process.cwd() });
    assert.equal(result.status, 1, argv.join(" "));
    assert.match(result.stderr, /unknown --role "nobody"; the registered roles are coordinator, developer, docs, fixer, gate-coordinator, judge, quality, refiner, review\n/);
    assert.match(result.stderr, /Usage: pull-work-order\.mjs/);
  }
});

test("every other argument shape exits 2 with the usage text", async () => {
  for (const argv of [[], [IDENTITY, IDENTITY], ["--role", "quality", IDENTITY, "extra"], ["--role", "quality", "--ref", "x"], ["--role"], ["--role", "quality", "--tmp-root", "tmp"]]) {
    const result = await runMain(argv, { cwd: process.cwd() }).catch((err) => ({ status: 2, stderr: String(err) }));
    assert.equal(result.status, 2, argv.join(" "));
    assert.match(result.stderr, /Usage: pull-work-order\.mjs|argument/i);
  }
});
