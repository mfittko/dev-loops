// Work-order pull transport (#2416): compact reference -> sanctioned pull ->
// verified work order + pull receipt under the MAIN checkout's tmp root.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "bun:test";
import { DISPATCH_POINTER_MAX_BYTES, WORK_ORDER_ROLES, WorkOrderRefusal, buildDispatchPointer, codeTreeSkewNote, executionIndexPath, materializationHash, pullReceiptPath, pullWorkOrder, registerWorkOrderRole, templateReceiptPath, verifyPullReceipt, verifyPulledResult, workOrderDigest, writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mts";
import { emitJudgeWorkOrder } from "../../scripts/loop/emit-judge-work-order.mts";
import { seedJudgeSources } from "../loop/_judge-delivery-fixture.mjs";
import { ensureOriginHead, ensureTrustConfigCheckout, runForCode, withTempDir, writeGhStub } from "../_helpers.mjs";
import { findRetirementAfter } from "../../packages/core/src/loop/gate-round-retirement.mjs";
import { runCli as pullCli, pullDelegationTarget, shouldRetryFixerPullLocally } from "../../scripts/github/pull-work-order.mts";
import { shellQuote } from "../../scripts/lib/checkout-delegation-refusal.mts";
import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { buildGateEmitPlanPath } from "../../scripts/github/_gate-artifact-paths.mts";
const pullMain = (argv, io) => runForCode(pullCli, argv, io);
import { decideFixerWriteGuard } from "../../packages/core/src/claude/hook-decisions.mjs";
import { TOOLCHAIN_ROOT, resolveGateArtifactTmpRoot, resolveMainWorktreeRoot } from "../../scripts/loop/_repo-root-resolver.mts";

const SCRIPTS = path.resolve("scripts/github");
const HEAD = "c".repeat(40);
const GATE = "pre_approval_gate";

const run = (script, args, cwd) => {
  const file = resolveScriptPath(path.join(SCRIPTS, script));
  ensureTrustConfigCheckout(cwd, file);
  return spawnSync("node", [file, ...args], { cwd, encoding: "utf8" });
};
// The pull (ADR 0115): the execution identity alone, resolved through the execution index.
const pullShort = (execution, cwd) => run("pull-work-order.mjs", [execution], cwd);
const pull = (unit, cwd, over = {}) => pullShort(over.execution ?? unit.executionIdentity, cwd);
// The bound template pull (ADR 2482): acceptance needs its receipt next to the context receipt.
const pullTemplate = (unit, cwd) => run("pull-work-order.mjs", ["--role", unit.workOrderRef.split(":")[0], unit.executionIdentity], cwd);
const indexPath = (root, unit) => executionIndexPath(path.join(root, "tmp"), unit.executionIdentity);
const refusal = (result) => (assert.equal(result.status, 1, result.stderr), JSON.parse(result.stdout));
const withDir = (fn) => withTempDir(async (dir) => fn(await realpath(dir)), { prefix: "dev-loops-pull-" });

// Seed one gate-context bundle and emit its round. The briefing prefix and the
// hashed required reads embed the checkout's absolute path, as the real prefix,
// evidence validation pointer and validation.json do.
async function emitRound(root, { prompt = "Review the coverage angle." } = {}) {
  const evidence = `## Validation results at this head\n  ${root}/tmp/validation.json\n`;
  const dir = path.join(root, "tmp", "gate-context", "o-r", "pr-7");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(root, ".devloops"), `version: 1\ngates:\n  preApproval:\n    angles:\n      - name: coverage\n        persona: review\n        prompt: ${prompt}\n`, "utf8");
  await writeFile(path.join(dir, `${GATE}-${HEAD}.briefing-prefix.txt`), `## Invariant prefix\nfindings: ${root}/tmp/gate-reviews\n`, "utf8");
  await writeFile(path.join(dir, `${GATE}-${HEAD}.briefing-volatile.txt`), "# volatile tail\n", "utf8");
  await writeFile(path.join(dir, `${GATE}-${HEAD}.json`), JSON.stringify({ fanout: { groups: [{ name: "coverage", angles: ["coverage"] }] }, requiredReads: [
    { kind: "evidence", path: "tmp/evidence.md", sha256: materializationHash(evidence), bytes: evidence.length, required: true },
    { kind: "validation", path: "tmp/validation.json", sha256: materializationHash(root), bytes: root.length, required: false },
  ] }), "utf8");
  const emitted = run("emit-fanout-dispatch.mjs", ["--repo", "o/r", "--pr", "7", "--gate", GATE, "--head-sha", HEAD], root);
  assert.equal(emitted.status, 0, emitted.stderr || emitted.stdout);
  return JSON.parse(emitted.stdout).units[0];
}

test("pull returns exactly the emitted work order, carrying the widening rule, and writes the receipt", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const result = pull(unit, root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout, await readFile(unit.promptPath, "utf8"));
    assert.equal(result.stdout.includes("Widening:"), false, "the context prints no procedure");
    assert.match(await readFile(unit.workOrder.roleTemplate.path, "utf8"), /Widening: required reads are the default context, not a ceiling\. You MAY read further code, spec, contracts or prior findings.*`contextWidened`/);
    assert.equal(unit.workOrder.executionRules.widening, undefined);
    const receipt = JSON.parse(await readFile(pullReceiptPath(path.join(root, "tmp"), unit.workOrderRef, unit.executionIdentity), "utf8"));
    assert.deepEqual(
      { ...receipt, pulledAt: undefined },
      { executionIdentity: unit.executionIdentity, role: "review", workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest,
        materializationHash: unit.materializationHash, subject: { repo: "o/r", pr: 7, gate: GATE, headSha: HEAD, roundId: unit.executionIdentity.replace(/-u\d+$/, ""), scope: unit.scope }, templateDigest: unit.workOrder.roleTemplate.digest, pulledAt: undefined },
    );
  });
});

test("a re-pull keeps the first receipt, so a result written after the first pull still counts and one written before it still fails (#3511)", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const query = { receiptTmpRoot: path.join(root, "tmp"), workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity, role: "review" };
    const receiptPath = pullReceiptPath(query.receiptTmpRoot, unit.workOrderRef, unit.executionIdentity);
    const early = path.join(root, "early-result.json");
    const late = path.join(root, "late-result.json");
    const secondsAgo = (s) => new Date(Date.now() - s * 1000);
    await writeFile(early, "{}", "utf8");
    await utimes(early, secondsAgo(20), secondsAgo(20));
    assert.equal(pull(unit, root).status, 0);
    assert.equal(pullTemplate(unit, root).status, 0);
    await utimes(receiptPath, secondsAgo(10), secondsAgo(10));
    await utimes(templateReceiptPath(query.receiptTmpRoot, unit.workOrderRef, unit.executionIdentity), secondsAgo(10), secondsAgo(10)); // the result must postdate the later of the two receipts
    await writeFile(late, "{}", "utf8");
    await utimes(late, secondsAgo(5), secondsAgo(5));
    const before = { bytes: await readFile(receiptPath, "utf8"), mtimeMs: (await stat(receiptPath)).mtimeMs };
    const firstPulledAt = JSON.parse(before.bytes).pulledAt;
    const again = await pullWorkOrder({ ref: unit.workOrderRef, digest: unit.workOrderDigest, execution: unit.executionIdentity, tmpRoots: [path.join(root, "tmp")], receiptTmpRoot: path.join(root, "tmp") });
    assert.equal(again.receipt.pulledAt, firstPulledAt);
    assert.deepEqual({ bytes: await readFile(receiptPath, "utf8"), mtimeMs: (await stat(receiptPath)).mtimeMs }, before);
    assert.equal((await verifyPulledResult({ ...query, resultPath: late })).ok, true);
    assert.equal((await verifyPulledResult({ ...query, resultPath: early })).reason, "result_predates_pull");
  });
});

for (const [field, stale] of [["materializationHash", "0".repeat(64)], ["subject", { repo: "o/r", pr: 7, planPath: "obsolete" }]]) {
  test(`a re-pull replaces a receipt with a different ${field}, so a result written before the replacement fails (#3511)`, async () => {
    await withDir(async (root) => {
      const unit = await emitRound(root);
      const query = { receiptTmpRoot: path.join(root, "tmp"), workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity, role: "review" };
      const receiptPath = pullReceiptPath(query.receiptTmpRoot, unit.workOrderRef, unit.executionIdentity);
      assert.equal(pull(unit, root).status, 0);
      assert.equal(pullTemplate(unit, root).status, 0);
      const first = JSON.parse(await readFile(receiptPath, "utf8"));
      const oldPulledAt = new Date(Date.now() - 20_000).toISOString();
      await writeFile(receiptPath, JSON.stringify({ ...first, [field]: stale, pulledAt: oldPulledAt }), "utf8");
      const result = path.join(root, "result.json");
      await writeFile(result, "{}", "utf8");
      assert.equal((await verifyPulledResult({ ...query, resultPath: result })).ok, true, "the result postdates the stale receipt");
      assert.equal(pull(unit, root).status, 0);
      const replaced = JSON.parse(await readFile(receiptPath, "utf8"));
      assert.deepEqual(replaced[field], first[field]);
      assert.notEqual(replaced.pulledAt, oldPulledAt);
      await utimes(result, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
      assert.equal((await verifyPulledResult({ ...query, resultPath: result })).reason, "result_predates_pull");
    });
  });
}

test("the dispatchPrompt carries a shell-runnable pull command; shell metacharacters refuse", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const args = unit.dispatchPrompt.match(/`dev-loops-run --repo-root \S+ scripts\/github\/pull-work-order\.mjs ([^`]+)`/)[1];
    const puller = resolveScriptPath(path.join(SCRIPTS, "pull-work-order.mjs"));
    ensureTrustConfigCheckout(root, puller);
    const result = spawnSync("sh", ["-c", `node ${puller} ${args}`], { cwd: root, encoding: "utf8" });
    assert.equal(result.stdout, await readFile(unit.promptPath, "utf8"), result.stderr);
    assert.equal(unit.dispatchPrompt, `Run \`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${unit.executionIdentity}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`);
    for (const bad of [`${unit.executionIdentity};id`, "$(id)", "#x", "a b"]) assert.throws(() => buildDispatchPointer({ ...unit, executionIdentity: bad }), /EXECUTION_IDENTITY_RE/);
    assert.throws(() => buildDispatchPointer({ ...unit, executionIdentity: `r${"1".repeat(500)}-abcdef12` }), /over DISPATCH_POINTER_MAX_BYTES/);
  });
});

test("the dispatch envelope fits the cap for a worst-case sanctioned identity", () => {
  const worst = { workOrderRef: `review:${"o".repeat(39)}/${"r".repeat(40)}#99999:pre_approval_gate:${"f".repeat(64)}:pre-approval-gate-${"g".repeat(30)}`, workOrderDigest: "f".repeat(64), executionIdentity: "r1790000000000-abcdef12-u99" };
  assert.ok(Buffer.byteLength(buildDispatchPointer(worst)) <= DISPATCH_POINTER_MAX_BYTES);
});

test("workOrderDigest is equal across two checkout roots whose required reads hash differently; a semantic input change changes it", async () => {
  await withDir(async (a) => withDir(async (b) => withDir(async (c) => {
    const [ua, ub] = [await emitRound(a), await emitRound(b)];
    assert.notEqual(ua.workOrder.requiredReads[0].sha256, ub.workOrder.requiredReads[0].sha256);
    assert.equal(ua.workOrderDigest, ub.workOrderDigest);
    assert.notEqual(ua.materializationHash, ub.materializationHash);
    const uc = await emitRound(c, { prompt: "Review the coverage angle, including error paths." });
    assert.notEqual(uc.workOrderDigest, ua.workOrderDigest);
  })));
});

test("an unknown execution identity is a retryable dispatch_reference_mismatch; the same unit then pulls without re-emit or retirement", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const planPath = buildGateEmitPlanPath({ repo: "o/r", pr: "7", gate: GATE, headSha: HEAD, tmpRoot: path.join(root, "tmp") });
    const planBefore = await readFile(planPath, "utf8");
    const unknown = refusal(pull(unit, root, { execution: "r1790000000001-abcdef12-u9" }));
    assert.equal(unknown.refusal, "dispatch_reference_mismatch");
    assert.equal(unknown.retryable, true);
    assert.equal(existsSync(pullReceiptPath(path.join(root, "tmp"), unit.workOrderRef, unit.executionIdentity)), false);
    assert.equal(pull(unit, root).status, 0);
    assert.equal(await readFile(planPath, "utf8"), planBefore);
    assert.equal(existsSync(path.join(root, "tmp", "retired-gate-rounds")), false);
  });
});

test("semantic mutation refuses as semantic_identity_mismatch; a materialization-only change as local_materialization_integrity_failure", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const planPath = buildGateEmitPlanPath({ repo: "o/r", pr: "7", gate: GATE, headSha: HEAD, tmpRoot: path.join(root, "tmp") });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    const mutated = structuredClone(plan);
    mutated.units[0].workOrder.assignedAngles = ["something-else"];
    await writeFile(planPath, JSON.stringify(mutated), "utf8");
    assert.equal(refusal(pull(unit, root)).refusal, "semantic_identity_mismatch");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "semantic_identity_mismatch");

    await writeFile(planPath, JSON.stringify(plan), "utf8");
    await writeFile(unit.promptPath, `${await readFile(unit.promptPath, "utf8")} `, "utf8");
    assert.equal(refusal(pull(unit, root)).refusal, "local_materialization_integrity_failure");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "local_materialization_integrity_failure");
    await rm(unit.promptPath);
    assert.equal(refusal(pull(unit, root)).refusal, "local_materialization_integrity_failure");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "local_materialization_integrity_failure");
    // A self-consistent work order without assigned angles fails the review adapter.
    const [invalid] = plan.units;
    invalid.workOrder.assignedAngles = [];
    invalid.workOrderDigest = workOrderDigest(invalid.workOrder);
    await writeFile(planPath, JSON.stringify(plan), "utf8");
    const entry = JSON.parse(await readFile(indexPath(root, unit), "utf8"));
    await writeFile(indexPath(root, unit), JSON.stringify({ ...entry, workOrderDigest: invalid.workOrderDigest }), "utf8");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "invalid_work_order");
  });
});

test("retirement lookup ignores absence and stray non-directory entries, and propagates unreadable or malformed authority", async () => {
  await withDir(async (root) => {
    const lookup = () => findRetirementAfter(root, GATE, HEAD, 0);
    const retired = path.join(root, "retired-gate-rounds", HEAD);
    assert.equal(lookup(), null);
    await mkdir(path.dirname(retired), { recursive: true });
    await writeFile(retired, "not a directory");
    assert.throws(lookup, { code: "ENOTDIR" });
    await rm(retired);
    const record = path.join(retired, "round-1", "retirement.json");
    await mkdir(path.dirname(record), { recursive: true });
    assert.equal(lookup(), null, "a round without a retirement record is absent");
    await writeFile(record, "{");
    assert.throws(lookup, SyntaxError);
    await writeFile(record, JSON.stringify({ gate: GATE, retiredAt: new Date(1).toISOString() }));
    assert.equal(lookup(), "round-1");
    await writeFile(path.join(retired, "a-stray-file.json"), "{}");
    assert.equal(lookup(), "round-1", "a stray file beside the rounds is debris");
    await rm(path.join(retired, "round-1"), { recursive: true });
    assert.equal(lookup(), null, "only the stray file remains");
  });
});

test("a ref bound to a retired same-head round refuses as stale even when a newer round emits the same unit", async () => {
  await withDir(async (root) => {
    const retiredUnit = await emitRound(root);
    // A live round has reviewer sentinels; retirement moves them and records the round.
    await writeFile(path.join(root, "tmp", `checkpoint-context-sentinel-pre-approval-gate-coverage-${HEAD}.json`), "{}", "utf8");
    const retired = run("retire-gate-round.mjs", ["--gate", GATE, "--head-sha", HEAD, "--reason", "test", "--no-findings-artifacts"], root);
    assert.equal(retired.status, 0, retired.stderr || retired.stdout);
    const current = await emitRound(root);
    assert.equal(current.workOrderRef, retiredUnit.workOrderRef);
    const body = refusal(pull(retiredUnit, root));
    assert.equal(body.refusal, "stale_dispatch");
    assert.match(body.error, /never retarget/);
    assert.equal(pull(current, root).status, 0);
    assert.equal(refusal(pullShort(retiredUnit.executionIdentity, root)).refusal, "stale_dispatch");
    assert.equal(pullShort(current.executionIdentity, root).status, 0);
  });
});

test("a scoped body-only retirement retires only the named unit: a kept unit still pulls", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const record = path.join(root, "tmp", "retired-gate-rounds", HEAD, "round-1", "retirement.json");
    await mkdir(path.dirname(record), { recursive: true });
    const retiredAt = new Date(Date.now() + 60_000).toISOString();
    // A whole-round query and a unit outside the record's scopes ignore the scoped record.
    await writeFile(record, JSON.stringify({ gate: GATE, retiredAt, scopes: ["some-other-unit"] }));
    assert.equal(findRetirementAfter(path.join(root, "tmp"), GATE, HEAD, 0), null);
    assert.equal(findRetirementAfter(path.join(root, "tmp"), GATE, HEAD, 0, unit.scope), null);
    assert.equal(pull(unit, root).status, 0);
    assert.equal(pullShort(unit.executionIdentity, root).status, 0);
    // The named unit refuses as retired.
    await writeFile(record, JSON.stringify({ gate: GATE, retiredAt, scopes: [unit.scope] }));
    assert.equal(findRetirementAfter(path.join(root, "tmp"), GATE, HEAD, 0), null);
    assert.equal(findRetirementAfter(path.join(root, "tmp"), GATE, HEAD, 0, unit.scope), "round-1");
    assert.equal(refusal(pull(unit, root)).refusal, "stale_dispatch");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "stale_dispatch");
  });
});

test("a ref from a superseded same-head round refuses as stale_dispatch, never as a retryable typo", async () => {
  await withDir(async (root) => {
    const old = await emitRound(root);
    const current = await emitRound(root, { prompt: "Review the coverage angle, including error paths." });
    assert.notEqual(current.workOrderDigest, old.workOrderDigest);
    const body = refusal(pull(old, root));
    assert.equal(body.refusal, "stale_dispatch");
    assert.equal(body.retryable, false);
    assert.match(body.error, /superseded/);
    assert.equal(pull(current, root).status, 0);
  });
});

test("the plan search prefers the checkout holding the execution's own round, then the supplied digest", async () => {
  await withDir(async (a) => withDir(async (b) => withDir(async (c) => {
    await emitRound(a, { prompt: "Other prompt." });
    await emitRound(c); // an older same-ref plan with an EQUAL digest, searched first
    const unit = await emitRound(b);
    const pulled = await pullWorkOrder({ ref: unit.workOrderRef, digest: unit.workOrderDigest, execution: unit.executionIdentity, tmpRoots: [c, a, b].map((root) => path.join(root, "tmp")), receiptTmpRoot: b });
    assert.equal(pulled.receipt.materializationHash, unit.materializationHash);
  })));
});

test("a pull from a linked-worktree cwd writes the receipt under the main checkout, where fan-in resolves it", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const linked = path.join(base, "linked");
    await mkdir(main);
    const git = (args, cwd = main) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    git(["init", "-q"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
    git(["worktree", "add", "-q", linked]);
    const unit = await emitRound(linked);
    assert.equal(pull(unit, linked).status, 0);
    assert.equal(pullTemplate(unit, linked).status, 0);
    assert.equal(existsSync(pullReceiptPath(path.join(main, "tmp"), unit.workOrderRef, unit.executionIdentity)), true);
    assert.equal(existsSync(pullReceiptPath(path.join(linked, "tmp"), unit.workOrderRef, unit.executionIdentity)), false);
    // consolidate-fanin.mjs resolves the receipt root from the round's tmp root this way.
    const receiptTmpRoot = resolveGateArtifactTmpRoot(linked);
    assert.equal(receiptTmpRoot, resolveGateArtifactTmpRoot(main));
    assert.equal((await verifyPullReceipt({ receiptTmpRoot, role: "review", ...unit })).ok, true);
    assert.equal((await verifyPullReceipt({ receiptTmpRoot, role: "review", ...unit, executionIdentity: "r1-ab-u9" })).reason, "receipt_missing", "an execution with no receipt of its own never reads another one");
  });
});

// Both pulls of one execution, through the real pull with an explicit receipt root.
const pullBoth = async (unit, receiptTmpRoot, tmpRoots) => {
  const args = { execution: unit.executionIdentity, tmpRoots, receiptTmpRoot };
  await pullWorkOrder(args);
  await pullWorkOrder({ ...args, templateRole: "review" });
};
const queryFor = (unit, receiptTmpRoot) => ({ receiptTmpRoot, role: "review", workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, executionIdentity: unit.executionIdentity });

test("two rounds at the same head and gate keep separate receipts, and neither pull touches the other", async () => {
  await withDir(async (a) => withDir(async (b) => withDir(async (shared) => {
    const [first, second] = [await emitRound(a), await emitRound(b)];
    assert.equal(first.workOrderRef, second.workOrderRef);
    const tmpRoots = [a, b].map((root) => path.join(root, "tmp"));
    await pullBoth(first, shared, tmpRoots);
    const firstPath = pullReceiptPath(shared, first.workOrderRef, first.executionIdentity);
    const firstBytes = await readFile(firstPath, "utf8");
    await pullBoth(second, shared, tmpRoots);
    assert.equal((await readdir(path.join(shared, "work-order-receipts"))).filter((file) => file.endsWith(".json")).length, 2);
    assert.equal(await readFile(firstPath, "utf8"), firstBytes);
    assert.equal((await verifyPullReceipt(queryFor(first, shared))).ok, true);
    assert.equal((await verifyPullReceipt(queryFor(second, shared))).ok, true);
    const never = "r1-abcdef12-u9";
    const missing = await verifyPullReceipt({ ...queryFor(first, shared), executionIdentity: never });
    assert.equal(missing.reason, "receipt_missing");
    assert.match(missing.recovery, new RegExp(`pull-work-order\\.mjs ${never}$`));
    // A receipt whose content names another execution still refuses.
    await writeFile(firstPath, JSON.stringify({ ...JSON.parse(firstBytes), executionIdentity: second.executionIdentity }), "utf8");
    assert.equal((await verifyPullReceipt(queryFor(first, shared))).reason, "execution_mismatch");
    assert.throws(() => pullReceiptPath(shared, first.workOrderRef), /execution identity/);
    assert.throws(() => templateReceiptPath(shared, first.workOrderRef), /execution identity/);
  })));
});

test("a receipt under the former ref-only name reads as receipt_missing, and the re-pull writes the execution's own receipt", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const receiptTmpRoot = path.join(root, "tmp");
    const query = queryFor(unit, receiptTmpRoot);
    const former = path.join(receiptTmpRoot, "work-order-receipts", `${materializationHash(unit.workOrderRef)}.json`);
    await mkdir(path.dirname(former), { recursive: true });
    await writeFile(former, JSON.stringify({ ...query, templateDigest: unit.workOrder.roleTemplate.digest }), "utf8");
    const missing = await verifyPullReceipt(query);
    assert.equal(missing.reason, "receipt_missing");
    assert.match(missing.recovery, new RegExp(`pull-work-order\\.mjs ${unit.executionIdentity}$`));
    await pullBoth(unit, receiptTmpRoot, [receiptTmpRoot]);
    assert.equal(existsSync(pullReceiptPath(receiptTmpRoot, unit.workOrderRef, unit.executionIdentity)), true);
    assert.equal((await verifyPullReceipt(query)).ok, true);
    const mismatch = await verifyPullReceipt({ ...query, workOrderDigest: "other" });
    assert.equal(mismatch.reason, "digest_mismatch");
    assert.match(mismatch.recovery, new RegExp(`pull-work-order\\.mjs ${unit.executionIdentity}$`));
  });
});

test("a same-head re-emit leaves the earlier execution's receipts byte-identical and the new execution writes its own", async () => {
  await withDir(async (root) => {
    const receiptTmpRoot = path.join(root, "tmp");
    const earlier = await emitRound(root);
    await pullBoth(earlier, receiptTmpRoot, [receiptTmpRoot]);
    const files = [pullReceiptPath, templateReceiptPath].map((of) => of(receiptTmpRoot, earlier.workOrderRef, earlier.executionIdentity));
    const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
    const rebuilt = await emitRound(root);
    assert.notEqual(rebuilt.executionIdentity, earlier.executionIdentity);
    await pullBoth(rebuilt, receiptTmpRoot, [receiptTmpRoot]);
    assert.deepEqual(await Promise.all(files.map((file) => readFile(file, "utf8"))), before);
    assert.equal((await verifyPullReceipt(queryFor(rebuilt, receiptTmpRoot))).ok, true);
  });
});

test("the pull is role-keyed: a stub second role pulls through its adapter, an unknown role refuses", async () => {
  await withDir(async (root) => {
    const materializationPath = path.join(root, "stub.txt");
    await writeFile(materializationPath, "stub work order\n", "utf8");
    const workOrder = { role: "stub", task: "x" };
    const located = { workOrder, workOrderDigest: workOrderDigest(workOrder), executionIdentity: "e1", materializationPath, materializationHash: materializationHash("stub work order\n"), subject: { id: 1 } };
    try {
      registerWorkOrderRole("stub", { locate: async ({ ref }) => (ref === "stub:1" ? located : null), validate: () => null });
      const args = { ref: "stub:1", digest: located.workOrderDigest, execution: "e1", tmpRoots: [], receiptTmpRoot: root };
      const pulled = await pullWorkOrder(args);
      assert.equal(pulled.workOrderText, "stub work order\n");
      assert.equal(pulled.receipt.role, "stub");
      const refused = async (over) => pullWorkOrder({ ...args, ...over }).then(() => assert.fail("expected refusal"), (err) => (assert.ok(err instanceof WorkOrderRefusal), err.refusal));
      assert.equal(await refused({ ref: "nope:1" }), "unknown_role");
      located.workOrder = { role: "review", task: "x" };
      located.workOrderDigest = workOrderDigest(located.workOrder);
      assert.equal(await refused({ digest: located.workOrderDigest }), "dispatch_identity_mismatch");
      located.workOrder = { role: "ghost", task: "x" };
      located.workOrderDigest = workOrderDigest(located.workOrder);
      assert.equal(await refused({ digest: located.workOrderDigest }), "unknown_role");
    } finally {
      WORK_ORDER_ROLES.delete("stub");
    }
  });
});

// ---------------------------------------------------------------------------
// Step 2 of ADR 0115: the pull accepts the execution identity alone, the only accepted form.
// ---------------------------------------------------------------------------

test("the pull refuses the former 3-flag form with exit 2 and the usage text", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const result = run("pull-work-order.mjs", ["--ref", unit.workOrderRef, "--digest", unit.workOrderDigest, "--execution", unit.executionIdentity], root);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Usage: pull-work-order\.mjs <executionIdentity>/);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(pullReceiptPath(path.join(root, "tmp"), unit.workOrderRef, unit.executionIdentity)), false);
  });
});

test("the short pull prints the work order and writes the receipt, for a review and a judge unit", async () => {
  await withDir(async (root) => {
    const review = await emitRound(root);
    const judge = await emitJudgeWorkOrder(await seedJudgeSources(root, { headSha: HEAD }));
    for (const unit of [review, judge]) {
      const receiptFile = pullReceiptPath(path.join(root, "tmp"), unit.workOrderRef, unit.executionIdentity);
      const shortPull = pullShort(unit.executionIdentity, root);
      assert.equal(shortPull.status, 0, shortPull.stdout + shortPull.stderr);
      assert.equal(shortPull.stdout, await readFile(unit.promptPath, "utf8"));
      const shortReceipt = JSON.parse(await readFile(receiptFile, "utf8"));
      const { executionIdentity, workOrderRef, workOrderDigest: digest, materializationHash: hash } = unit;
      assert.deepEqual({ executionIdentity, workOrderRef, workOrderDigest: digest, materializationHash: hash, role: workOrderRef.split(":")[0] },
        { executionIdentity: shortReceipt.executionIdentity, workOrderRef: shortReceipt.workOrderRef, workOrderDigest: shortReceipt.workOrderDigest, materializationHash: shortReceipt.materializationHash, role: shortReceipt.role });
    }
  });
});

test("a digest mismatch across two code trees names both roots, both versions and the rerun command (#2662 AC6)", async () => {
  await withDir(async (root) => {
    await withDir(async (emitter) => {
      await mkdir(path.join(emitter, "scripts"));
      await writeFile(path.join(emitter, "package.json"), JSON.stringify({ name: "dev-loops", version: "9.9.9" }), "utf8");
      const pullerVersion = JSON.parse(await readFile(path.join(TOOLCHAIN_ROOT, "package.json"), "utf8")).version;
      const unit = await emitRound(root);
      const entryFile = indexPath(root, unit);
      const entry = JSON.parse(await readFile(entryFile, "utf8"));
      assert.equal(entry.emitterRoot, TOOLCHAIN_ROOT);
      const planPath = buildGateEmitPlanPath({ repo: "o/r", pr: "7", gate: GATE, headSha: HEAD, tmpRoot: path.join(root, "tmp") });
      const plan = JSON.parse(await readFile(planPath, "utf8"));
      const mutated = structuredClone(plan);
      mutated.units[0].workOrder.assignedAngles = ["something-else"];
      await writeFile(planPath, JSON.stringify(mutated), "utf8");
      const plain = refusal(pullShort(unit.executionIdentity, root));
      assert.equal(plain.refusal, "semantic_identity_mismatch");
      assert.doesNotMatch(plain.error, /code-tree skew/); // same-root mismatch stays plain
      await writeFile(entryFile, JSON.stringify({ ...entry, emitterRoot: undefined }), "utf8");
      assert.doesNotMatch(refusal(pullShort(unit.executionIdentity, root)).error, /code-tree skew/); // old entry stays plain
      await writeFile(entryFile, JSON.stringify({ ...entry, emitterRoot: emitter }), "utf8");
      for (const result of [pullShort(unit.executionIdentity, root), pull(unit, root)]) {
        const body = refusal(result);
        assert.equal(body.refusal, "semantic_identity_mismatch");
        assert.match(body.error, /no longer reproduces workOrderDigest/);
        for (const part of [emitter, "dev-loops 9.9.9", TOOLCHAIN_ROOT, `dev-loops ${pullerVersion}`, `DEV_LOOPS_PULL_DELEGATED=1 node ${shellQuote(path.join(emitter, `scripts/github/pull-work-order.mjs`))} ${unit.executionIdentity}`]) assert.ok(body.error.includes(part), part);
      }
      // A caller-supplied --tmp-root rides the rerun command as an absolute, quoted path.
      const tmpRoot = path.join(root, "tmp");
      const scoped = refusal(run("pull-work-order.mjs", [unit.executionIdentity, "--tmp-root", tmpRoot], root));
      assert.ok(scoped.error.includes(`node ${shellQuote(path.join(emitter, `scripts/github/pull-work-order.mjs`))} ${unit.executionIdentity} --tmp-root ${shellQuote(tmpRoot)}`), scoped.error);
    });
  });
});

test("codeTreeSkewNote quotes the emitter root, says the identity code may differ and scans every index root (#2662 AC6)", async () => {
  await withDir(async (root) => {
    const execution = "r1-abcdef12-u0";
    const bad = path.join(root, "bad");
    const good = path.join(root, "good");
    const emitter = path.join(root, "my emitter");
    await mkdir(path.dirname(executionIndexPath(bad, execution)), { recursive: true });
    await writeFile(executionIndexPath(bad, execution), "{not json", "utf8");
    await writeExecutionIndex(good, { executionIdentity: execution, workOrderRef: "review:o/r#7:x", workOrderDigest: "sha256:0", emitterRoot: emitter });
    const note = await codeTreeSkewNote({ execution, tmpRoots: [bad, good], script: "scripts/github/pull-work-order.mjs", args: execution, env: "E=1 " });
    assert.ok(note.includes(`E=1 node ${shellQuote(path.join(emitter, `scripts/github/pull-work-order.mjs`))} ${execution}`), note);
    // An emitter that holds the script as `.mts` only: the printed command names that file.
    await mkdir(path.join(emitter, "scripts/github"), { recursive: true });
    await writeFile(path.join(emitter, "scripts/github/probe.mts"), "", "utf8");
    const sourceNote = await codeTreeSkewNote({ execution, tmpRoots: [good], script: "scripts/github/probe.mjs" });
    assert.ok(sourceNote.includes(shellQuote(path.join(emitter, "scripts/github/probe.mts"))), sourceNote);
    // The printed command runs as written from a separate consumer cwd and keeps that cwd (#2662 review).
    await mkdir(path.join(emitter, "scripts/github"), { recursive: true });
    await writeFile(path.join(emitter, `scripts/github/pull-work-order.mjs`), "console.log(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), env: process.env.E }));\n", "utf8");
    const consumer = path.join(root, "consumer");
    await mkdir(consumer);
    const printed = note.match(/`(E=1 node [^`]+)`/)[1];
    const out = JSON.parse(execFileSync("sh", ["-c", printed], { cwd: consumer, encoding: "utf8" }));
    assert.deepEqual({ ...out, cwd: await realpath(out.cwd) }, { cwd: await realpath(consumer), args: [execution], env: "1" });
    assert.match(note, /identity code may differ/);
    assert.doesNotMatch(note, /identity code differs/);
    const linked = path.join(root, "linked-emitter");
    await symlink(root, linked);
    await writeExecutionIndex(path.join(root, "sym"), { executionIdentity: execution, workOrderRef: "review:o/r#7:x", workOrderDigest: "sha256:0", emitterRoot: linked });
    assert.equal(await codeTreeSkewNote({ execution, tmpRoots: [path.join(root, "sym")], script: "x", toolchainRoot: root }), "");
  });
});

test("the pull takes exactly one positional identity; any other shape, including --ref, --digest and --execution, exits 2 with the usage text", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    for (const args of [[], [unit.executionIdentity, "--execution", unit.executionIdentity], ["--ref", unit.workOrderRef, "--execution", unit.executionIdentity], [unit.executionIdentity, unit.executionIdentity], [unit.executionIdentity, "--ref", ""], [unit.executionIdentity, "--digest", ""], [unit.executionIdentity, "--execution", ""]]) {
      const result = run("pull-work-order.mjs", args, root);
      assert.equal(result.status, 2, args.join(" "));
      assert.match(result.stderr, /Usage: pull-work-order\.mjs <executionIdentity>/);
    }
  });
});

test("each emitted unit has one execution index entry; a colliding entry refuses the write", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    assert.deepEqual(JSON.parse(await readFile(indexPath(root, unit), "utf8")), { executionIdentity: unit.executionIdentity, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest, emitterRoot: TOOLCHAIN_ROOT });
    const entry = { executionIdentity: "r1-abcdef12-u0", workOrderRef: "review:o/r#7:x", workOrderDigest: "sha256:0" };
    await writeExecutionIndex(path.join(root, "tmp"), { ...entry, emitterRoot: "/some/emitter" });
    assert.equal(JSON.parse(await readFile(executionIndexPath(path.join(root, "tmp"), entry.executionIdentity), "utf8")).emitterRoot, "/some/emitter");
    await writeExecutionIndex(path.join(root, "tmp"), { ...entry, emitterRoot: "/some/emitter" });
    await assert.rejects(writeExecutionIndex(path.join(root, "tmp"), { ...entry, workOrderDigest: "sha256:1" }), (err) => err.refusal === "execution_index_collision");
  });
});

test("the short pull: an unknown identity or a typed index entry is a retryable dispatch_reference_mismatch; the same unit then pulls", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const indexBefore = await readFile(indexPath(root, unit), "utf8");
    for (const identity of [`${unit.executionIdentity}9`, "r1-abcdef12-u0", "../x"]) {
      const body = refusal(pullShort(identity, root));
      assert.equal(body.refusal, "dispatch_reference_mismatch");
      assert.equal(body.retryable, true);
    }
    const typoDigest = `${unit.workOrderDigest.slice(0, -1)}${unit.workOrderDigest.endsWith("0") ? "1" : "0"}`;
    for (const over of [{ workOrderDigest: typoDigest }, { workOrderRef: `${unit.workOrderRef}x` }]) {
      await writeFile(indexPath(root, unit), JSON.stringify({ ...JSON.parse(indexBefore), ...over }), "utf8");
      const body = refusal(pullShort(unit.executionIdentity, root));
      assert.equal(body.refusal, "dispatch_reference_mismatch");
      assert.equal(body.retryable, true);
    }
    await writeFile(indexPath(root, unit), indexBefore, "utf8");
    assert.equal(pullShort(unit.executionIdentity, root).status, 0);
  });
});

test("the short pull: a corrupt or mis-shaped execution index entry refuses with structured JSON and exit 1", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const valid = await readFile(indexPath(root, unit), "utf8");
    const entry = JSON.parse(valid);
    const { workOrderDigest: _digest, ...noDigest } = entry;
    const shapes = [
      JSON.stringify({ ...entry, workOrderRef: 7 }),
      JSON.stringify(noDigest),
      JSON.stringify({ ...entry, executionIdentity: "r1-0000beef-u0" }),
    ];
    for (const bytes of ["{ truncated", "null", "[]", "{}", ...shapes]) {
      await writeFile(indexPath(root, unit), bytes, "utf8");
      const result = pullShort(unit.executionIdentity, root);
      assert.doesNotMatch(result.stderr, /SyntaxError/);
      const body = refusal(result);
      assert.equal(body.refusal, "local_materialization_integrity_failure", bytes);
      assert.match(body.error, /is not a valid entry/);
    }
    await rm(indexPath(root, unit));
    await mkdir(indexPath(root, unit));
    const unreadable = refusal(pullShort(unit.executionIdentity, root));
    assert.equal(unreadable.refusal, "local_materialization_integrity_failure");
    assert.match(unreadable.error, /is unreadable \(EISDIR\)/);
    await rm(indexPath(root, unit), { recursive: true });
    await writeFile(indexPath(root, unit), valid, "utf8");
    assert.equal(pullShort(unit.executionIdentity, root).status, 0);
  });
});

test("the short pull: a plan digest edited after dispatch refuses as dispatch_reference_mismatch", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const planPath = buildGateEmitPlanPath({ repo: "o/r", pr: "7", gate: GATE, headSha: HEAD, tmpRoot: path.join(root, "tmp") });
    const plan = JSON.parse(await readFile(planPath, "utf8"));
    plan.units[0].workOrderDigest = `sha256:${"0".repeat(64)}`;
    await writeFile(planPath, JSON.stringify(plan), "utf8");
    assert.equal(refusal(pullShort(unit.executionIdentity, root)).refusal, "dispatch_reference_mismatch");
  });
});

test("the short pull: an identity of a superseded round refuses as stale_dispatch", async () => {
  await withDir(async (root) => {
    const old = await emitRound(root);
    const current = await emitRound(root, { prompt: "Review the coverage angle, including error paths." });
    assert.equal(refusal(pullShort(old.executionIdentity, root)).refusal, "stale_dispatch");
    assert.equal(pullShort(current.executionIdentity, root).status, 0);
  });
});

test("the short pull: an identity whose prefix role differs from its index ref refuses as dispatch_identity_mismatch", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const fixerIdentity = "f1790000000000-abcdef12";
    await writeExecutionIndex(path.join(root, "tmp"), { executionIdentity: fixerIdentity, workOrderRef: unit.workOrderRef, workOrderDigest: unit.workOrderDigest });
    assert.equal(refusal(pullShort(fixerIdentity, root)).refusal, "dispatch_identity_mismatch");
    const ghostIdentity = "f1790000000001-abcdef12";
    await writeExecutionIndex(path.join(root, "tmp"), { executionIdentity: ghostIdentity, workOrderRef: "ghost:o/r#7:x", workOrderDigest: unit.workOrderDigest });
    assert.equal(refusal(pullShort(ghostIdentity, root)).refusal, "dispatch_identity_mismatch");
  });
});

test("the short pull: two tmp roots whose index entries for one identity differ refuse as local_materialization_integrity_failure", async () => {
  await withDir(async (a) => withDir(async (b) => {
    const unit = await emitRound(a);
    await writeExecutionIndex(path.join(b, "tmp"), { ...unit, workOrderDigest: `sha256:${"0".repeat(64)}` });
    const tmpRoots = [a, b].map((root) => path.join(root, "tmp"));
    await assert.rejects(pullWorkOrder({ execution: unit.executionIdentity, tmpRoots, receiptTmpRoot: a }), (err) => err.refusal === "local_materialization_integrity_failure");
    await writeFile(executionIndexPath(path.join(b, "tmp"), unit.executionIdentity), await readFile(indexPath(a, unit), "utf8"), "utf8");
    assert.equal((await pullWorkOrder({ execution: unit.executionIdentity, tmpRoots, receiptTmpRoot: a })).receipt.workOrderRef, unit.workOrderRef);
  }));
});

// ADR 0117 pull delegation: on a self-hosting PR the execution index entry sits in the PR worktree,
// so the pull re-runs that worktree's pull script. The stub there prints a marker and exits 7.
const DELEGATE_ID = "r1790000000001-abcdef12-u0";
async function seedDelegateCheckout(dir, { name = "dev-loops", stub = true, ext = "mjs" } = {}) {
  await mkdir(path.join(dir, "scripts", "github"), { recursive: true });
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name }), "utf8");
  if (stub) await writeFile(path.join(dir, `scripts/github/pull-work-order.${ext}`), `console.log("DELEGATED", process.cwd(), process.argv.slice(2).join(" "), process.env.DEV_LOOPS_PULL_DELEGATED);\nprocess.exit(7);\n`, "utf8");
  await writeExecutionIndex(path.join(dir, "tmp"), { executionIdentity: DELEGATE_ID, workOrderRef: `review:o/r#7:${GATE}:${HEAD}:coverage`, workOrderDigest: `sha256:${"0".repeat(64)}` });
}

// A checkout-less linked worktree of THIS repo, so the real toolchain's same-repo check accepts it as a delegate.
async function withRealLinkedWorktree(base, name, fn) {
  const linked = path.join(base, name);
  const git = (args) => execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  git(["worktree", "add", "-q", "--detach", "--no-checkout", linked]);
  try {
    return await fn(linked);
  } finally {
    git(["worktree", "remove", "--force", linked]);
  }
}

test("historical judge pull delegates to the index-owning new renderer and its pinned contracts", async () => {
  const checkout = process.cwd();
  const historical = "09ef0fb40dd890804ab4221ddb793521943a7c55";
  const files = ["scripts", "packages", "lib", "cli", "package.json", "skills", "agents"];
  await withDir(async (base) => withRealLinkedWorktree(base, "old", async (old) => withRealLinkedWorktree(base, "new", async (current) => {
    const archive = execFileSync("git", ["archive", historical, ...files], { maxBuffer: 32 * 1024 * 1024 });
    const unpack = spawnSync("tar", ["-xf", "-", "-C", old], { input: archive, encoding: "utf8" });
    assert.equal(unpack.status, 0, unpack.stderr);
    for (const file of files) await cp(path.join(checkout, file), path.join(current, file), { recursive: true });
    // This puller predates the `.mts` fallback and finds only the `.mjs` name, so the fixture supplies it.
    await writeFile(path.join(current, `scripts/github/pull-work-order.mjs`), `import { runCli } from "./pull-work-order.mts";\nawait runCli(process.argv.slice(2));\n`, "utf8");
    await symlink(path.join(checkout, "node_modules"), path.join(current, "node_modules"), "dir");
    // The historical toolchain resolves its own historical core.
    await mkdir(path.join(old, "node_modules/@dev-loops"), { recursive: true });
    await symlink(path.join(old, "packages/core"), path.join(old, "node_modules/@dev-loops/core"), "dir");
    for (const dep of ["yaml", "zod"]) await symlink(path.join(checkout, "node_modules", dep), path.join(old, "node_modules", dep), "dir");
    const emit = async (root, extra = []) => {
      const sources = await seedJudgeSources(root, { headSha: HEAD, pr: 800000 + parseInt(randomBytes(3).toString("hex"), 16) });
      ensureOriginHead(checkout); // linked worktrees share the checkout's refs; a tmp-dir worktree is not healed on its own
      // The historical checkout holds `.mjs`, the current one `.mts`.
      const result = spawnSync("node", [resolveScriptPath("scripts/loop/emit-judge-work-order.mjs", root),"--repo", sources.repo, "--pr", String(sources.pr), "--gate", sources.gate, "--head-sha", HEAD,
        "--findings-file", sources.findingsFile, "--spec-file", sources.specFile, "--identity-file", sources.identityFile, ...extra], { cwd: root, encoding: "utf8", env: (await writeGhStub(root, [{ stdout: JSON.stringify({ body: "Declared scope: fix the finding.\n" }) }], { repeatLastOnOverflow: true })).env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(await readFile(JSON.parse(result.stdout).planPath, "utf8"));
    };
    const receipts = [];
    // The historical puller keys its receipt by the ref alone.
    const formerReceipt = (plan) => path.join(resolveMainWorktreeRoot(checkout), "tmp", "work-order-receipts", `${materializationHash(plan.workOrderRef)}.json`);
    try {
      const previous = await emit(old);
      receipts.push(previous);
      const oldPull = spawnSync("node", [path.join(old, `scripts/github/pull-work-order.mjs`), previous.executionIdentity], { cwd: old, encoding: "utf8" });
      assert.equal(oldPull.status, 0, oldPull.stdout + oldPull.stderr);
      assert.ok(existsSync(formerReceipt(previous)), "the cleanup names the old puller's receipt");
      assert.equal(oldPull.stdout.includes("## Codex after-pull setup"), false, "real historical renderer is served");
      const plan = await emit(current, ["--harness", "codex"]);
      receipts.push(plan);
      assert.equal(plan.workOrder.executionRules.contract, path.join(current, "agents/judge.agent.md"));
      for (const contract of plan.workOrder.contracts) {
        assert.equal(contract.digest, createHash("sha256").update(await readFile(path.join(current, contract.path))).digest("hex"));
      }
      const coverage = path.join(base, "coverage");
      const pulled = spawnSync("node", [path.join(old, `scripts/github/pull-work-order.mjs`), plan.executionIdentity], { cwd: old, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: coverage } });
      assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
      assert.equal(pulled.stdout, await readFile(plan.promptPath, "utf8"));
      assert.deepEqual(plan.workOrder.roleTemplate.keys, ["harness:codex"], "the Codex setup section moved into the template");
      assert.equal(process.cwd(), checkout, "delegation never changes the judge's native cwd");
      const evidence = plan.workOrder.requiredReads.find((read) => read.kind === "evidence");
      assert.ok((await readFile(evidence.path, "utf8")).includes(`worktree: ${current}\n`));
      const loaded = (await Promise.all((await readdir(coverage)).map(async (file) => JSON.parse(await readFile(path.join(coverage, file), "utf8")).result.map((entry) => entry.url)))).flat();
      for (const file of [path.join(old, `scripts/github/pull-work-order.mjs`), path.join(current, "scripts/github/pull-work-order.mts"),path.join(current, "scripts/loop/emit-judge-work-order.mts")]) assert.ok(loaded.includes(pathToFileURL(file).href), file);
      // The historical puller predates the template forms: the current puller serves the bound template pull.
      const templatePulled = spawnSync("node", [path.join(current, "scripts/github/pull-work-order.mts"), "--role", "judge", plan.executionIdentity], { cwd: current, encoding: "utf8" });
      assert.equal(templatePulled.status, 0, templatePulled.stdout + templatePulled.stderr);
      assert.equal((await verifyPullReceipt({ receiptTmpRoot: path.join(resolveMainWorktreeRoot(checkout), "tmp"), role: "judge", ...plan })).ok, true);
      await writeFile(plan.promptPath, `${pulled.stdout}\nForged setup\n`);
      const tampered = spawnSync("node", [path.join(old, `scripts/github/pull-work-order.mjs`), plan.executionIdentity], { cwd: old, encoding: "utf8" });
      assert.equal(refusal(tampered).refusal, "local_materialization_integrity_failure");
    } finally {
      for (const plan of receipts) {
        await rm(pullReceiptPath(path.join(resolveMainWorktreeRoot(checkout), "tmp"), plan.workOrderRef, plan.executionIdentity), { force: true });
        await rm(templateReceiptPath(path.join(resolveMainWorktreeRoot(checkout), "tmp"), plan.workOrderRef, plan.executionIdentity), { force: true });
        await rm(formerReceipt(plan), { force: true });
        assert.equal(existsSync(formerReceipt(plan)), false);
      }
    }
  })));
});

test("self-hosting pull: from the main cwd, the pull runs the linked worktree's pull script that holds the index entry", async () => {
  await withDir(async (base) => {
    const main = process.cwd();
    await withRealLinkedWorktree(base, "linked", async (linked) => {
    await seedDelegateCheckout(linked);
    const delegated = pullShort(DELEGATE_ID, main);
    assert.equal(delegated.status, 7, delegated.stderr);
    assert.equal(delegated.stdout, `DELEGATED ${linked} ${DELEGATE_ID} 1\n`);
    // An injected receiptTmpRoot keeps the pull local, so the receipt lands where the caller pinned it.
    assert.equal(await pullMain([DELEGATE_ID], { cwd: main, receiptTmpRoot: base }), 1);
    // The marker stops a second delegation: the pull resolves locally and refuses as today.
    const marked = spawnSync("node", [resolveScriptPath(path.join(SCRIPTS, "pull-work-order.mjs")),DELEGATE_ID], { cwd: main, encoding: "utf8", env: { ...process.env, DEV_LOOPS_PULL_DELEGATED: "1" } });
    assert.equal(refusal(marked).refusal, "dispatch_reference_mismatch");
    });
  });
});

test("pullDelegationTarget: a worktree that holds only pull-work-order.mts serves the pull", async () => {
  await withDir(async (base) => withRealLinkedWorktree(base, "renamed", async (linked) => {
    await seedDelegateCheckout(linked, { ext: "mts" });
    assert.equal(pullDelegationTarget(DELEGATE_ID, [path.join(linked, "tmp")], { env: {} }), linked);
    const delegated = pullShort(DELEGATE_ID, process.cwd());
    assert.equal(delegated.status, 7, delegated.stderr);
    assert.equal(delegated.stdout, `DELEGATED ${linked} ${DELEGATE_ID} 1\n`);
  }));
});

test("pullDelegationTarget: no delegation for the own checkout, a non-dev-loops checkout, a missing pull script, the marker, or no index entry", async () => {
  await withDir(async (base) => withRealLinkedWorktree(base, "a", async (a) => withDir(async (b) => withDir(async (c) => {
    await seedDelegateCheckout(a);
    await seedDelegateCheckout(b, { name: "some-consumer-app" });
    await seedDelegateCheckout(c, { stub: false });
    const tmp = (root) => [path.join(root, "tmp")];
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(a), { env: {} }), a);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(a), { toolchainRoot: a, env: {} }), null);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(b), { env: {} }), null);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(c), { env: {} }), null);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(a), { env: { DEV_LOOPS_PULL_DELEGATED: "1" } }), null);
    assert.equal(pullDelegationTarget("r1790000000001-abcdef12-u9", tmp(a), { env: {} }), null);
    // An unrelated dev-loops checkout (its own repo) never delegates, even with index entry and pull script.
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(c), { env: {} }), null);
    await seedDelegateCheckout(c);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(c), { env: {} }), null);
    // A checkout that holds the pull script as `.mts` only still serves the pull.
    await rename(path.join(a, `scripts/github/pull-work-order.mjs`), path.join(a, "scripts/github/pull-work-order.mts"));
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp(a), { env: {} }), a);
  }))));
});

test("pullDelegationTarget: a linked-worktree pull never delegates back to the main checkout's entry", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const linked = path.join(base, "linked");
    await mkdir(main);
    const git = (args) => execFileSync("git", args, { cwd: main, stdio: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    git(["init", "-q"]);
    git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
    git(["worktree", "add", "-q", linked]);
    await seedDelegateCheckout(main);
    await seedDelegateCheckout(linked, { stub: false });
    assert.equal(pullDelegationTarget(DELEGATE_ID, [path.join(main, "tmp")], { toolchainRoot: linked, env: {} }), null);
    // The reverse direction still delegates: toolchain = main, entry in the linked worktree.
    await seedDelegateCheckout(linked);
    assert.equal(pullDelegationTarget(DELEGATE_ID, [path.join(linked, "tmp")], { toolchainRoot: main, env: {} }), linked);
  });
});

test("self-hosting pull: a relative --tmp-root delegates as the absolute path, so the child finds the same tmp root", async () => {
  await withDir(async (base) => withRealLinkedWorktree(base, "linked", async (linked) => {
    await seedDelegateCheckout(linked);
    // This stub succeeds only when the forwarded --tmp-root resolves, under its own cwd, to a real tmp root.
    await writeFile(path.join(linked, `scripts/github/pull-work-order.mjs`), `import { existsSync } from "node:fs";\nconst tmpRoot = process.argv[process.argv.indexOf("--tmp-root") + 1];\nconsole.log(tmpRoot);\nprocess.exit(existsSync(tmpRoot + "/work-order-executions") ? 0 : 9);\n`, "utf8");
    for (const rel of ["linked/tmp", "linked/tmp/"]) {
      const r = run("pull-work-order.mjs", [DELEGATE_ID, "--tmp-root", rel], base);
      assert.equal(r.status, 0, `${rel}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stdout, `${path.join(linked, "tmp")}\n`);
    }
  }));
});

// ADR 0124: a main-anchored fixer entry delegates to the linked worktree whose checked-out branch is the
// digest-pinned order's mutationAuthority.branch. The stub in that worktree stands in for its renderer.
const FIXER_ID = "f1790000000001-abcdef12";
// The plan's order and the index entry share one digest, as the emitter writes them.
async function seedFixerPlan(main, branch) {
  const workOrderRef = `fixer:o/r#7:${HEAD}:${FIXER_ID}`;
  const workOrder = { mutationAuthority: { branch, allowedPaths: ["."] } };
  await writeExecutionIndex(path.join(main, "tmp"), { executionIdentity: FIXER_ID, workOrderRef, workOrderDigest: workOrderDigest(workOrder) });
  const dir = path.join(main, "tmp", "gate-fixer", "o-r", "pr-7");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "fixer-emit-plan.json"), JSON.stringify({ workOrderRef, workOrder }), "utf8");
}

async function seedFixerMain(main, { branch = "issue-9" } = {}) {
  await mkdir(main);
  const git = (args, cwd = main) => execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
  git(["init", "-q"]);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  await seedDelegateCheckout(main);
  await seedFixerPlan(main, branch);
  return git;
}

test("pullDelegationTarget: a main-anchored fixer pull delegates to the linked dev-loops worktree on the order's authority branch", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const git = await seedFixerMain(main);
    const linked = path.join(base, "unit");
    const other = path.join(base, "other");
    git(["worktree", "add", "-q", "-b", "issue-9", linked]);
    git(["worktree", "add", "-q", "-b", "issue-10", other]);
    const tmp = [path.join(main, "tmp")];
    // No dev-loops source checkout at the matching branch: the pull stays local.
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    await seedDelegateCheckout(linked);
    await seedDelegateCheckout(other);
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), linked);
    // A tampered plan branch with the ref and index digest preserved fails the digest check and stays local.
    const planPath = path.join(main, "tmp/gate-fixer/o-r/pr-7/fixer-emit-plan.json");
    const good = await readFile(planPath, "utf8");
    await writeFile(planPath, JSON.stringify({ ...JSON.parse(good), workOrder: { mutationAuthority: { branch: "issue-10", allowedPaths: ["."] } } }), "utf8");
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    // A digest-authentic order whose branch no worktree checks out stays local.
    await rm(executionIndexPath(path.join(main, "tmp"), FIXER_ID));
    await seedFixerPlan(main, "gone");
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
  });
});

test("shouldRetryFixerPullLocally: only a fixer pull that refused with local_materialization_integrity_failure retries", () => {
  const skew = JSON.stringify({ ok: false, refusal: "local_materialization_integrity_failure" });
  assert.equal(shouldRetryFixerPullLocally(FIXER_ID, 1, skew), true);
  assert.equal(shouldRetryFixerPullLocally(FIXER_ID, 1, JSON.stringify({ refusal: "dispatch_reference_mismatch" })), false);
  assert.equal(shouldRetryFixerPullLocally(FIXER_ID, 0, "work order text"), false);
  assert.equal(shouldRetryFixerPullLocally(FIXER_ID, 1, "not json"), false);
  assert.equal(shouldRetryFixerPullLocally(DELEGATE_ID, 1, skew), false);
});

test("pullDelegationTarget: a fixer pull stays local for a consumer worktree, the serving toolchain, the marker, and gate pulls are unchanged", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const git = await seedFixerMain(main);
    const linked = path.join(base, "unit");
    git(["worktree", "add", "-q", "-b", "issue-9", linked]);
    await seedDelegateCheckout(linked, { name: "some-consumer-app" });
    const tmp = [path.join(main, "tmp")];
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    await seedDelegateCheckout(linked);
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: linked, env: {} }), null);
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: { DEV_LOOPS_PULL_DELEGATED: "1" } }), null);
    // A main-anchored gate (r) entry still never delegates to the main checkout or by branch.
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp, { toolchainRoot: linked, env: {} }), null);
    assert.equal(pullDelegationTarget(DELEGATE_ID, tmp, { toolchainRoot: main, env: {} }), null);
  });
});

test("pullDelegationTarget: a fixer entry under a foreign tmp root or a consumer repo checkout stays local", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const git = await seedFixerMain(main);
    const linked = path.join(base, "unit");
    git(["worktree", "add", "-q", "-b", "issue-9", linked]);
    await seedDelegateCheckout(linked);
    const tmp = [path.join(main, "tmp")];
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), linked);
    const entry = await readFile(executionIndexPath(tmp[0], FIXER_ID), "utf8");
    const plan = await readFile(path.join(main, "tmp/gate-fixer/o-r/pr-7/fixer-emit-plan.json"), "utf8");
    // A consumer repo (its own git repo) and a custom tmp root hold the same entry and branch name.
    const consumer = path.join(base, "consumer");
    await mkdir(consumer);
    execFileSync("git", ["init", "-q"], { cwd: consumer, stdio: "ignore", env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    for (const checkout of [consumer, path.join(base, "elsewhere")]) {
      const dir = path.join(checkout, "tmp", "gate-fixer", "o-r", "pr-7");
      await mkdir(dir, { recursive: true });
      await mkdir(path.dirname(executionIndexPath(path.join(checkout, "tmp"), FIXER_ID)), { recursive: true });
      await writeFile(executionIndexPath(path.join(checkout, "tmp"), FIXER_ID), entry, "utf8");
      await writeFile(path.join(dir, "fixer-emit-plan.json"), plan, "utf8");
      assert.equal(pullDelegationTarget(FIXER_ID, [path.join(checkout, "tmp")], { toolchainRoot: main, env: {} }), null);
    }
  });
});

test("pullDelegationTarget: a fixer plan with a different workOrderRef, a missing or malformed plan, or a detached HEAD stays local", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const git = await seedFixerMain(main);
    const linked = path.join(base, "unit");
    git(["worktree", "add", "-q", "-b", "issue-9", linked]);
    await seedDelegateCheckout(linked);
    const tmp = [path.join(main, "tmp")];
    const planPath = path.join(main, "tmp/gate-fixer/o-r/pr-7/fixer-emit-plan.json");
    const good = await readFile(planPath, "utf8");
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), linked);
    await writeFile(planPath, JSON.stringify({ ...JSON.parse(good), workOrderRef: `fixer:o/r#7:${HEAD}:other` }), "utf8");
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    await writeFile(planPath, "{ truncated", "utf8");
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    await rm(planPath);
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
    await writeFile(planPath, good, "utf8");
    git(["checkout", "-q", "--detach"], linked);
    assert.equal(pullDelegationTarget(FIXER_ID, tmp, { toolchainRoot: main, env: {} }), null);
  });
});

test("fixer delegation keeps the receipt under the main checkout and the Edit/Write grant working", async () => {
  await withDir(async (base) => {
    const main = path.join(base, "main");
    const git = await seedFixerMain(main);
    const linked = path.join(base, "unit");
    git(["worktree", "add", "-q", "-b", "issue-9", linked]);
    // The delegated child runs under cwd = the worktree; its receipt root resolves to the main checkout's tmp.
    assert.equal(resolveGateArtifactTmpRoot(linked), path.join(main, "tmp"));
    const output = `${main}/tmp/gate-fixer/o-r/pr-7/${FIXER_ID}/fixer-disposition.json`;
    const decision = decideFixerWriteGuard({
      agentType: "fixer", targetPath: `${linked}/src/x.mjs`,
      checkouts: [{ root: main, branch: "main" }, { root: linked, branch: "issue-9" }],
      grants: [{ branch: "issue-9", allowedPaths: ["."], outputRef: output }],
    });
    assert.equal(decision.decision, "allow");
  });
});

test("self-hosting fixer pull: a delegated skew refusal falls through to the local pull; any other outcome passes through unchanged", async () => {
  await withDir(async (base) => {
    const main = process.cwd();
    await withRealLinkedWorktree(base, "linked", async (linked) => {
      await seedDelegateCheckout(linked);
      await writeExecutionIndex(path.join(linked, "tmp"), { executionIdentity: FIXER_ID, workOrderRef: `fixer:o/r#7:${HEAD}:${FIXER_ID}`, workOrderDigest: `sha256:${"0".repeat(64)}` });
      const stub = path.join(linked, `scripts/github/pull-work-order.mjs`);
      const skew = { ok: false, refusal: "local_materialization_integrity_failure", error: "STUB_SKEW" };
      await writeFile(stub, `console.log(${JSON.stringify(JSON.stringify(skew))});\nprocess.exit(1);\n`, "utf8");
      const retried = pullShort(FIXER_ID, main);
      // The local pull ran: its own refusal replaces the stub's output.
      assert.equal(retried.status, 1, retried.stderr);
      assert.ok(!retried.stdout.includes("STUB_SKEW"), retried.stdout);
      assert.equal(typeof refusal(retried).refusal, "string");
      await writeFile(stub, `console.log("STUB_PASSTHROUGH");\nprocess.exit(7);\n`, "utf8");
      const passed = pullShort(FIXER_ID, main);
      assert.equal(passed.status, 7, passed.stderr);
      assert.equal(passed.stdout, "STUB_PASSTHROUGH\n");
    });
  });
});

// Issue 2581 DoD rows 0 and 1: an order emitted from the main checkout can differ from the linked worktree's
// renderer (PR 2580 mismatch), or that renderer can predate main's (PR 2576 skew). A delegated pull that
// succeeds returns the worktree renderer's text unchanged, with no local re-render. Both rows share this
// assertion; only a skew refusal (covered above) falls back to the local pull.
test("self-hosting fixer pull: a successful delegated pull returns the worktree renderer's text", async () => {
  const mainRoot = resolveMainWorktreeRoot(process.cwd());
  // Per-run unique names so concurrent or crashed runs cannot collide on the shared repo.
  const uniq = randomBytes(4).toString("hex");
  const prNumber = 100000 + (parseInt(uniq, 16) % 900000);
  const id = `f1790000000002-${uniq}`;
  const workOrderRef = `fixer:o/r#${prNumber}:${HEAD}:${id}`;
  const mainTmp = path.join(mainRoot, "tmp");
  const planDir = path.join(mainTmp, "gate-fixer", "o-r", `pr-${prNumber}`);
  const branch = `issue-2581-dod-test-${uniq}`;
  await withDir(async (base) => {
    const linked = path.join(base, "unit");
    const git = (args) => execFileSync("git", args, { cwd: mainRoot, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined } });
    git(["worktree", "add", "-q", "--no-checkout", "-b", branch, linked]);
    try {
      await seedDelegateCheckout(linked);
      await writeFile(path.join(linked, `scripts/github/pull-work-order.mjs`), `console.log("WORKTREE TEXT");\nprocess.exit(0);\n`, "utf8");
      const workOrder = { mutationAuthority: { branch, allowedPaths: ["."] } };
      await writeExecutionIndex(mainTmp, { executionIdentity: id, workOrderRef, workOrderDigest: workOrderDigest(workOrder) });
      await mkdir(planDir, { recursive: true });
      await writeFile(path.join(planDir, "fixer-emit-plan.json"), JSON.stringify({ workOrderRef, workOrder }), "utf8");
      const pulled = pullShort(id, mainRoot);
      assert.equal(pulled.status, 0, pulled.stdout + pulled.stderr);
      assert.equal(pulled.stdout, "WORKTREE TEXT\n");
    } finally {
      await rm(planDir, { recursive: true, force: true });
      await rm(executionIndexPath(mainTmp, id), { force: true });
      git(["worktree", "remove", "--force", linked]);
      git(["branch", "-D", branch]);
    }
  });
});

test("a pull with a custom-root execution refuses naming the searched roots and the default root", async () => {
  await withDir(async (root) => {
    const unit = await emitRound(root);
    const custom = path.join(root, "custom-tmp");
    const body = refusal(run("pull-work-order.mjs", [unit.executionIdentity, "--tmp-root", custom], root));
    assert.equal(body.refusal, "dispatch_reference_mismatch");
    assert.match(body.message ?? body.error ?? JSON.stringify(body), new RegExp(`searched tmp roots ${custom.replaceAll(".", "\\.")}; the default tmp root is ${resolveGateArtifactTmpRoot(root).replaceAll(".", "\\.")}`));
    assert.match(JSON.stringify(body), /a caller that passed --tmp-root re-runs with no --tmp-root, and otherwise re-dispatches the SAME unit/);
    assert.equal(pull(unit, root).status, 0);
  });
});
