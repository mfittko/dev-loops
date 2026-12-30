// Thread-mode judge: external review threads are judged before the fixer (EXTERNAL-REVIEW-JUDGE-BEFORE-FIX).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, realpath, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "bun:test";
import { guardCommentBodyNoIssuePrIds } from "@dev-loops/core/github/comment-id-guard";
import { validateResolutionMessage } from "../../scripts/github/_review-thread-mutations.mts";
import { pullWorkOrder } from "../../scripts/github/_work-order-protocol.mts";
import { emitThreadJudgeWorkOrder, main as emitMain } from "../../scripts/loop/emit-judge-work-order.mts";
import { applyThreadJudge, runCli as applyCli } from "../../scripts/loop/apply-thread-judge.mts";
import { runForCode, withTempDir } from "../_helpers.mjs";
import { seedJudgeSources, writeVerdictAfterPull } from "./_judge-delivery-fixture.mjs";

const HEAD = "d".repeat(40);
const REPO = "o/r";
const MARKER = "<!-- dev-loops:finding 0123456789abcdef severity=high angle=dry round=1 -->";
const thread = (threadId, body, line = 3) => ({ threadId, path: `src/${threadId}.mjs`, line, isOutdated: false, bodies: [body] });
const EXTERNAL = [thread("T_human", "Please rename this."), thread("T_copilot", "Possible null deref.", 9), thread("T_bot", "Lint: unused variable.", null)];
const capture = (threads = [...EXTERNAL, thread("T_gate", `${MARKER}\nA gate finding.`)]) => ({ ok: true, source: { type: "github", repo: REPO, pr: 7 }, summary: {}, skippedUntrusted: [], threads });

const applyMain = (argv, io) => runForCode(applyCli, argv, io);
const withDir = (fn) => withTempDir(async (dir) => fn(await realpath(dir)), { prefix: "dev-loops-thread-judge-" });

async function seed(root, { threads, focus } = {}) {
  const base = await seedJudgeSources(root, { headSha: HEAD });
  await writeFile(path.join(root, "threads.json"), JSON.stringify(capture(threads)));
  if (focus) await writeFile(path.join(root, "focus.json"), JSON.stringify(focus));
  return { repo: REPO, pr: 7, headSha: HEAD, cwd: root, threadsFile: "threads.json", specFile: base.specFile, identityFile: base.identityFile, ...(focus ? { operatorFocusFile: "focus.json" } : {}) };
}

const entry = (index, over = {}) => ({
  index, disposition: "act", severity: "medium", title: `title ${index}`, detail: "detail", fix: "fix", rationale: `rationale ${index}`,
  ...(over.disposition && over.disposition !== "act" ? { reason: "out of scope" } : {}),
  ...(over.disposition === "defer" ? { followUpDraft: { title: `follow up ${index}`, body: "b" } } : {}),
  ...over,
});
const verdictOf = (dispositions) => ({ headSha: HEAD, scopeDrift: { verdict: "within_scope", rationale: "in scope" }, dispositions });

async function pull(root, plan) {
  const tmp = path.join(root, "tmp");
  const args = { ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmp], receiptTmpRoot: tmp };
  const context = await pullWorkOrder(args);
  await pullWorkOrder({ ...args, templateRole: "judge" });
  return context;
}

/** Emit, pull and write the verdict; returns a runner for the apply script. */
async function judged(root, dispositions, seedOptions) {
  const plan = await emitThreadJudgeWorkOrder(await seed(root, seedOptions));
  await pull(root, plan);
  if (dispositions) await writeVerdictAfterPull(plan.workOrder.outputRefs[0], JSON.stringify(verdictOf(dispositions)));
  const out = path.join(root, "out.json");
  const apply = (over = {}) => applyThreadJudge({ planPath: plan.planPath, headSha: HEAD, out, cwd: root, receiptTmpRoot: path.join(root, "tmp"), ...over });
  return { plan, out, apply };
}
const keptIds = async (out) => JSON.parse(await readFile(out, "utf8")).threads.map((t) => t.threadId);
const refused = (promise, refusal, recovery) => assert.rejects(promise, (error) => {
  assert.equal(error.refusal, refusal, error.message);
  assert.match(error.recovery, recovery);
  return true;
});

async function captured(fn) {
  const out = [];
  const err = [];
  const [writeOut, writeErr] = [process.stdout.write, process.stderr.write];
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (err.push(String(chunk)), true);
  try {
    return { code: await fn(), stdout: out.join(""), stderr: err.join("") };
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
}

const CLI_BASE = ["--repo", REPO, "--pr", "7", "--head-sha", HEAD, "--threads-file", "threads.json", "--spec-file", "judge-fixture/spec.json", "--identity-file", "judge-fixture/identity.json"];

test("thread mode pins every non-gate thread with its path and line, and no gate-authored thread", async () => {
  await withDir(async (root) => {
    const plan = await emitThreadJudgeWorkOrder(await seed(root));
    assert.deepEqual(plan.workOrder.threads.map((t) => [t.index, t.threadId, t.path, t.line]), [[0, "T_human", "src/T_human.mjs", 3], [1, "T_copilot", "src/T_copilot.mjs", 9], [2, "T_bot", "src/T_bot.mjs", null]]);
    assert.equal(plan.workOrder.threadMode, true);
    assert.equal(plan.workOrder.outputRefs.length, 1);
    assert.match(plan.workOrder.outputRefs[0], new RegExp(`gate-judge/o-r/pr-7/external_threads-${HEAD}/j[^/]+/judge-verdict\\.json$`));
    const text = await readFile(plan.promptPath, "utf8");
    assert.ok(text.includes("Possible null deref.") && !text.includes("A gate finding."));
    assert.ok(text.includes(`"checkoutRoot": ${JSON.stringify(root)}`), "the order renders the code locator");
  });
});

test("thread mode with only gate-authored threads writes no work order and prints judgeSkipped", async () => {
  await withDir(async (root) => {
    await seed(root, { threads: [thread("T_gate", `${MARKER}\nA gate finding.`), thread("T_unreadable", `${MARKER.replace(" round=1", "")}\nA gate finding.`)] });
    const { code, stdout } = await captured(() => emitMain(CLI_BASE, { cwd: root }));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), { ok: true, judgeSkipped: true });
    assert.equal(existsSync(path.join(root, "tmp", "gate-judge")), false);
  });
});

test("thread mode keeps an external thread that quotes a partial finding marker", async () => {
  await withDir(async (root) => {
    const quoted = "Use this form:\n```suggestion\n<!-- dev-loops:finding <fp16> severity=<s> angle=<a>\n```";
    const plan = await emitThreadJudgeWorkOrder(await seed(root, { threads: [thread("T_quoted", quoted)] }));
    assert.deepEqual(plan.workOrder.threads.map((t) => t.threadId), ["T_quoted"]);
  });
});

test("thread mode refuses a capture of another PR and writes no work order", async () => {
  await withDir(async (root) => {
    const args = await seed(root);
    await writeFile(path.join(root, "threads.json"), JSON.stringify({ ...capture(), source: { type: "github", repo: REPO, pr: 8 } }));
    await refused(emitThreadJudgeWorkOrder(args), "invalid_threads_file", /capture-review-threads\.mjs --repo o\/r --pr 7/);
    assert.equal(existsSync(path.join(root, "tmp", "gate-judge")), false);
  });
});

for (const [flag, value] of [["--gate", "draft_gate"], ["--findings-file", "judge-fixture/ledger.json"], ["--prior-verdict", "v.json"], ["--round", "1"]]) {
  test(`thread mode refuses ${flag} with --threads-file as a usage error`, async () => {
    await withDir(async (root) => {
      await seed(root);
      const { code, stderr } = await captured(() => emitMain([...CLI_BASE, flag, value], { cwd: root }));
      assert.equal(code, 2);
      assert.ok(stderr.includes(`--threads-file takes no ${flag}`), stderr);
    });
  });
}

test("the pull serves a thread-mode work order and refuses one without its reads or with two output refs", async () => {
  await withDir(async (root) => {
    const plan = await emitThreadJudgeWorkOrder(await seed(root));
    const context = await pull(root, plan);
    assert.equal(context.workOrderText, await readFile(plan.promptPath, "utf8"));
    const { WORK_ORDER_ROLES } = await import("../../scripts/github/_work-order-protocol.mts");
    const { validate } = WORK_ORDER_ROLES.get("judge");
    assert.equal(validate(plan.workOrder), null);
    for (const kind of ["threads", "spec", "spec-identity"]) {
      assert.match(validate({ ...plan.workOrder, requiredReads: plan.workOrder.requiredReads.filter((read) => read.kind !== kind) }), new RegExp(`missing required read\\(s\\) ${kind}`));
    }
    assert.match(validate({ ...plan.workOrder, outputRefs: ["a", "b"] }), /one verdict outputRef/);
  });
});

const PREFIX = "Declined after the thread judge pass: ";
const THREE = [entry(0), entry(1, { disposition: "defer" }), entry(2, { disposition: "reject" })];

test("apply keeps act threads and gate threads in --out and lists each declined thread once with its rationale", async () => {
  await withDir(async (root) => {
    const { apply, out } = await judged(root, THREE);
    const result = await apply();
    assert.deepEqual(await keptIds(out), ["T_human", "T_gate"]);
    assert.deepEqual(result.declined, [
      { threadId: "T_copilot", disposition: "deferred", body: `${PREFIX}rationale 1\n\nFollow-up: follow up 1` },
      { threadId: "T_bot", disposition: "rejected", body: `${PREFIX}rationale 2` },
    ]);
  });
});

test("a declined body passes the reply guards: no bare issue id, no operator-owned phrase and never below the dismissal minimum", async () => {
  await withDir(async (root) => {
    const { apply } = await judged(root, [entry(0, { disposition: "defer", rationale: "See #12.", followUpDraft: { title: "Track ##34", body: "b" } }), entry(1, { disposition: "reject", rationale: "Needs approve release v1.3.0." }), entry(2)]);
    const bodies = (await apply()).declined.map((item) => item.body);
    assert.deepEqual(bodies, [`${PREFIX}See 12.\n\nFollow-up: Track 34`, `${PREFIX}Needs \`approve release\` v1.3.0.`]);
    for (const body of bodies) {
      assert.equal(guardCommentBodyNoIssuePrIds(body), body);
      assert.equal(validateResolutionMessage(body).hasDismissalReason, true);
    }
  });
});

test("a declined body escapes images and comment openers from the judge text", async () => {
  await withDir(async (root) => {
    const { apply } = await judged(root, [entry(0, { disposition: "defer", rationale: "Quoted ![x](https://host/p.png)", followUpDraft: { title: "Track <!-- hidden", body: "b" } }), entry(1), entry(2)]);
    const [{ body }] = (await apply()).declined;
    assert.equal(body, `${PREFIX}Quoted !&#91;x](https://host/p.png)\n\nFollow-up: Track &lt;!-- hidden`);
    assert.equal(guardCommentBodyNoIssuePrIds(body), body);
  });
});

test("apply never declines a high thread on the judge alone", async () => {
  await withDir(async (root) => {
    const { apply, out } = await judged(root, [entry(0, { disposition: "reject", severity: "high" }), entry(1, { disposition: "defer", severity: "high" }), entry(2)]);
    assert.deepEqual((await apply()).declined, []);
    assert.deepEqual(await keptIds(out), ["T_human", "T_copilot", "T_bot", "T_gate"]);
  });
});

test("apply declines a medium thread below the round cap and keeps it with --at-round-cap", async () => {
  await withDir(async (root) => {
    const { apply, out } = await judged(root, [entry(0, { disposition: "reject" }), entry(1, { disposition: "defer" }), entry(2, { disposition: "reject", severity: "low" })]);
    assert.deepEqual((await apply()).declined.map((d) => d.threadId), ["T_human", "T_copilot", "T_bot"]);
    assert.deepEqual((await apply({ atRoundCap: true })).declined.map((d) => d.threadId), ["T_bot"]);
    assert.deepEqual(await keptIds(out), ["T_human", "T_copilot", "T_gate"]);
  });
});

test("apply records a judge defer of a nit thread as rejected", async () => {
  await withDir(async (root) => {
    const { apply } = await judged(root, [entry(0, { disposition: "defer", severity: "nit" }), entry(1), entry(2)]);
    assert.deepEqual((await apply()).declined, [{ threadId: "T_human", disposition: "rejected", body: `${PREFIX}rationale 0` }]);
  });
});

test("an operator thread disposition decides its thread whatever the judge returned", async () => {
  await withDir(async (root) => {
    const focus = { items: [{ fingerprint: "T_human", decision: "reject: we keep the name" }, { fingerprint: "T_copilot", decision: "act" }, { fingerprint: "T_bot", decision: "defer" }] };
    const { apply, out } = await judged(root, [entry(0, { severity: "high" }), entry(1, { disposition: "reject" }), entry(2, { severity: "medium" })], { focus });
    const result = await apply({ atRoundCap: true });
    assert.deepEqual(result.declined, [
      { threadId: "T_human", disposition: "rejected", body: `${PREFIX}Operator decision: reject: we keep the name` },
      { threadId: "T_bot", disposition: "deferred", body: `${PREFIX}Operator decision: defer\n\nFollow-up: title 2` },
    ]);
    assert.deepEqual(await keptIds(out), ["T_copilot", "T_gate"]);
    assert.deepEqual(JSON.parse(await readFile(out, "utf8")).declinedThreadIds, ["T_human", "T_bot"]);
  });
});

test("an operator defer over a reject entry with a non-string follow-up title uses the entry title", async () => {
  await withDir(async (root) => {
    const focus = { items: [{ fingerprint: "T_human", decision: "defer" }] };
    const { apply } = await judged(root, [entry(0, { disposition: "reject", followUpDraft: { title: 5 } }), entry(1), entry(2)], { focus });
    assert.equal((await apply()).declined[0].body, `${PREFIX}Operator decision: defer\n\nFollow-up: title 0`);
  });
});

test("a rerun on the same plan writes the same --out and declined list, and the CLI prints it", async () => {
  await withDir(async (root) => {
    const { plan, out } = await judged(root, THREE);
    const run = async () => {
      const { code, stdout } = await captured(() => applyMain(["--plan", plan.planPath, "--head-sha", HEAD, "--out", out], { cwd: root, receiptTmpRoot: path.join(root, "tmp") }));
      assert.equal(code, 0, stdout);
      return { stdout, out: await readFile(out, "utf8") };
    };
    const first = await run();
    assert.deepEqual(await run(), first);
    // After a crash mid-reply the coordinator replies only to declined threads that the unresolved listing still holds.
    const stillListed = new Set(["T_human", "T_bot", "T_gate"]);
    assert.deepEqual(JSON.parse(first.stdout).declined.filter((d) => stillListed.has(d.threadId)).map((d) => d.threadId), ["T_bot"]);
  });
});

for (const [name, dispositions] of [
  ["a verdict that validateJudgeVerdict refuses", [entry(0, { disposition: "nope" }), entry(1), entry(2)]],
  ["a verdict that misses a pinned thread", [entry(0), entry(1)]],
  ["an index outside the pinned list", [entry(0), entry(1), entry(2), entry(3)]],
  ["an entry without a severity", [entry(0), entry(1, { severity: undefined }), entry(2)]],
]) {
  test(`apply refuses ${name} and writes no output`, async () => {
    await withDir(async (root) => {
      const { apply, out, plan } = await judged(root, dispositions);
      await refused(apply(), "invalid_verdict", new RegExp(`command rm -f \\S*${plan.executionIdentity}\\S*judge-verdict\\.json\\S*, then re-dispatch the judge with the same work order.*${plan.executionIdentity}`, "s"));
      assert.equal(existsSync(out), false);
    });
  });
}

test("apply refuses a verdict that does not postdate the pull", async () => {
  await withDir(async (root) => {
    const { apply, out, plan } = await judged(root, THREE);
    await utimes(plan.workOrder.outputRefs[0], new Date(0), new Date(0));
    await refused(apply(), "result_predates_pull", /re-dispatch the judge with the same work order/);
    assert.equal(existsSync(out), false);
  });
});

test("a second emission at the same head supersedes the first; apply refuses the older plan and names the newest", async () => {
  await withDir(async (root) => {
    const { apply, out, plan } = await judged(root, THREE);
    // Both emissions of one head write the same plan path, so the older plan survives only as a copy.
    const older = path.join(root, "older-plan.json");
    await writeFile(older, await readFile(plan.planPath));
    const newer = await emitThreadJudgeWorkOrder({ ...(await seed(root)), roundId: `j${Date.now() + 1000}-ffffffff` });
    await refused(apply({ planPath: older }), "plan_superseded", new RegExp(`--plan ${newer.planPath}`));
    assert.equal(existsSync(out), false);
  });
});

test("apply refuses a non-thread plan, an edited plan, a changed source, a foreign verdict head", async () => {
  await withDir(async (root) => {
    const { apply, out, plan } = await judged(root, THREE);
    await refused(apply({ planPath: "threads.json" }), "invalid_plan", /emit-judge-work-order\.mjs/);

    const edited = path.join(root, "edited-plan.json");
    const saved = JSON.parse(await readFile(plan.planPath, "utf8"));
    saved.workOrder.threads.pop();
    await writeFile(edited, JSON.stringify(saved));
    await refused(apply({ planPath: edited }), "plan_integrity", /emit-judge-work-order\.mjs/);

    await writeVerdictAfterPull(plan.workOrder.outputRefs[0], JSON.stringify({ ...verdictOf(THREE), headSha: "e".repeat(40) }));
    await refused(apply(), "invalid_verdict", /same work order/);

    await writeFile(path.join(root, "threads.json"), JSON.stringify(capture(EXTERNAL)));
    await refused(apply(), "plan_stale", /emit-judge-work-order\.mjs/);
    assert.equal(existsSync(out), false);
  });
});

test("apply without --plan, --head-sha or --out is a usage error", async () => {
  const { code, stderr } = await captured(() => applyMain([]));
  assert.equal(code, 2);
  assert.match(stderr, /missing --plan, --head-sha, --out/);
});

test("apply refuses a plan for an earlier head with head_moved", async () => {
  await withDir(async (root) => {
    const { apply, out } = await judged(root, THREE);
    await refused(apply({ headSha: "e".repeat(40) }), "head_moved", /capture-review-threads\.mjs.*emit-judge-work-order\.mjs/s);
    assert.equal(existsSync(out), false);
  });
});

test("apply refuses head_moved before the delivery checks when the judge wrote no verdict", async () => {
  await withDir(async (root) => {
    const { apply } = await judged(root, null);
    await refused(apply({ headSha: "e".repeat(40) }), "head_moved", /capture-review-threads\.mjs/);
    await refused(apply(), "result_missing", /re-dispatch the judge/);
  });
});

test("apply takes the recovery of the delivery check when it names one", async () => {
  await withDir(async (root) => {
    const plan = await emitThreadJudgeWorkOrder(await seed(root));
    await refused(applyThreadJudge({ planPath: plan.planPath, headSha: HEAD, out: "out.json", cwd: root, receiptTmpRoot: path.join(root, "tmp") }), "receipt_missing", /pull-work-order\.mjs/);
  });
});

test("apply refuses a plan with missing or malformed outputRefs as invalid_plan", async () => {
  await withDir(async (root) => {
    const { apply, plan } = await judged(root, THREE);
    const broken = path.join(root, "broken-plan.json");
    for (const outputRefs of [undefined, [], "x", [7], ["a", "b"]]) {
      await writeFile(broken, JSON.stringify({ ...plan, workOrder: { ...plan.workOrder, outputRefs } }));
      await refused(apply({ planPath: broken }), "invalid_plan", /emit-judge-work-order\.mjs/);
    }
  });
});

test("the CLI prints a work-order refusal and exits 1", async () => {
  await withDir(async (root) => {
    const { plan, out } = await judged(root, THREE);
    const copy = path.join(root, "plan-copy.json");
    await writeFile(copy, await readFile(plan.planPath));
    await writeFile(plan.planPath, "{");
    const { code, stdout } = await captured(() => applyMain(["--plan", copy, "--head-sha", HEAD, "--out", out], { cwd: root, receiptTmpRoot: path.join(root, "tmp") }));
    assert.equal(code, 1, stdout);
    const payload = JSON.parse(stdout);
    assert.equal(payload.refusal, "local_materialization_integrity_failure");
    assert.match(payload.recovery, /emit-judge-work-order\.mjs --threads-file/);
    assert.equal(existsSync(out), false);
  });
});
