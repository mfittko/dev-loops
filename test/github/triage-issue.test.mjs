// `issue triage --record` (ARTIFACT-TRIAGE-START-ORDER). Every GitHub call goes to the injected fake `run`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { ASK_APPROVAL_KEY_RECOVERY, buildFilingQuestion, buildStartQuestion, parseOperatorQuestion, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { findTriageVerdict } from "@dev-loops/core/loop/issue-triage";
import { confirmStart, recordTriageVerdict, runCli } from "../../scripts/github/triage-issue.mts";
import { emitTriageJudgeWorkOrder, main as emitMain } from "../../scripts/loop/emit-judge-work-order.mts";
import { pullWorkOrder } from "../../scripts/github/_work-order-protocol.mts";
import { writeVerdictAfterPull } from "../loop/_judge-delivery-fixture.mjs";
import { ensureOriginHead, initGitFixture, resolverTestEnv, runForCode, runNode,useGhBridge, withTempDir, writeGhStub } from "../_helpers.mjs";

const REPO = "o/r";
const ENV = { DEV_LOOPS_GH_STUB: "1" };
const VERDICT = { decision: "accept", level: "P2", reason: "The read has no check.", evidence: ["src/a.mjs:3"] };

const main = (argv, io) => runForCode(runCli, argv, io);

// The command reads the comment-trust config from the default branch.
function originHead(cwd) {
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });
}

function fakeGitHub({ labels = [], failLabel = false } = {}) {
  const state = { title: "T", body: "B", labels: labels.map((name) => ({ name })), comments: [], writes: [] };
  const run = async (_gh, args) => {
    const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "issue" && args[1] === "view") return ok(JSON.stringify({ title: state.title, body: state.body, labels: state.labels, assignees: [] }));
    if (args[1] === "graphql") return ok(JSON.stringify([{ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: state.comments } } } } }]));
    if (args[0] === "issue" && args[1] === "comment") {
      state.writes.push("comment");
      state.comments.push({ body: args[args.indexOf("--body") + 1], createdAt: "2027-01-02T00:00:00Z", viewerDidAuthor: true, author: { login: "me" } });
      return ok("https://github.com/o/r/issues/7#issuecomment-1\n");
    }
    if (args[0] === "issue" && args[1] === "edit") {
      if (failLabel) return { code: 1, stdout: "", stderr: typeof failLabel === "string" ? failLabel : "'prio:2' not found" };
      state.writes.push("label");
      return ok("");
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  // The reads of the package answer from the same fake.
  useGhBridge(run);
  return { state, run };
}

async function withOrder(fn, { verdict = VERDICT, pulled = true, github = fakeGitHub() } = {}) {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    await initGitFixture(root);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x"], { cwd: root });
    const plan = await emitTriageJudgeWorkOrder({ repo: REPO, issue: "7", harness: "claude", cwd: root, fetchIssue: async () => ({ title: "T", body: "B", comments: [] }) });
    const tmp = path.join(root, "tmp");
    if (pulled) {
      const args = { ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmp], receiptTmpRoot: tmp };
      await pullWorkOrder(args);
      await pullWorkOrder({ ...args, templateRole: "judge" });
    }
    await mkdir(path.dirname(plan.workOrder.outputRefs[0]), { recursive: true });
    await writeVerdictAfterPull(plan.workOrder.outputRefs[0], JSON.stringify(verdict));
    const record = (over = {}) => recordTriageVerdict({ planPath: plan.planPath, cwd: root, env: ENV, run: github.run, receiptTmpRoot: tmp, ...over });
    await fn({ root, plan, record, github: github.state });
  }, { prefix: "dev-loops-triage-" });
}

async function assertRefused(context, refusal, over) {
  await assert.rejects(context.record(over), (error) => {
    assert.equal(error.refusal, refusal, error.message);
    assert.ok(error.recovery);
    return true;
  });
  assert.deepEqual(context.github.writes, []);
}

const QUESTION = buildStartQuestion({ repo: REPO, issue: 7 });
const piEnv = { ...ENV, CLAUDECODE: "", CODEX_THREAD_ID: "" };

// A temp approval directory only; the real one is never read.
async function withConfirm(fn, { harness = "claude" } = {}) {
  await withTempDir(async (dir) => {
    const github = fakeGitHub();
    const env = { ...piEnv, ...(harness === "claude" ? { CLAUDECODE: "1" } : harness === "codex" ? { CODEX_THREAD_ID: "t" } : {}), DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(dir, "approvals") };
    const answerFile = async (over = {}) => {
      const file = path.join(dir, "answer.json");
      await writeFile(file, JSON.stringify({ question: QUESTION, option: "Yes", answer: "start it", ...over }));
      return file;
    };
    const record = (question = QUESTION) => writeApprovalRecord({ approval: { ...parseOperatorQuestion(question), question, answer: "Yes" } }, env);
    const confirm = (over = {}) => confirmStart({ repo: REPO, issue: 7, cwd: dir, env, run: github.run, ...over });
    await fn({ dir, env, github: github.state, answerFile, record, confirm });
  }, { prefix: "dev-loops-confirm-" });
}

async function assertUnconfirmed(context, refusal, over) {
  let caught;
  await assert.rejects(context.confirm(over), (error) => {
    caught = error;
    return error.refusal === refusal;
  });
  assert.deepEqual(context.github.writes, []);
  assert.equal(caught.extra.question, QUESTION);
  assert.deepEqual(caught.extra.options, [{ label: "Yes", description: "Approve this action" }, { label: "No", description: "Do not approve" }]);
  return caught;
}

for (const harness of ["claude", "pi", "codex"]) {
  test(`--confirm on ${harness} posts one comment with the marker in its first line, and a rerun posts none`, async () => {
    await withConfirm(async ({ confirm, record, answerFile, github }) => {
      let file;
      if (harness === "claude") record();
      else file = await answerFile();
      assert.equal((await confirm({ answerFile: file })).posted, true);
      const [first, second] = github.comments[0].body.split("\n");
      assert.equal(first, "<!-- dev-loops:operator-confirmation target=issue-7 action=start -->");
      assert.match(second, /start/);
      assert.doesNotMatch(github.comments[0].body, /start it/, "no quoted answer");
      // A rerun needs neither the record nor the answer file.
      assert.equal((await confirm()).posted, false);
      assert.deepEqual(github.writes, ["comment"]);
    }, { harness });
  });
}

test("--confirm on Claude Code refuses without a signed record, also with an answer file or a record of another question", async () => {
  await withConfirm(async (context) => {
    const missing = await assertUnconfirmed(context, "confirmation_missing");
    assert.match(missing.recovery, /interactive session.*issue triage --confirm --repo o\/r --issue 7.*update the main checkout or the plugin/);
    assert.doesNotMatch(missing.recovery, /answer file/);
    await assertUnconfirmed(context, "confirmation_missing", { answerFile: await context.answerFile() });
    context.record(buildStartQuestion({ repo: REPO, issue: 8 }));
    await assertUnconfirmed(context, "confirmation_missing");
    context.record(buildFilingQuestion({ repo: REPO, digest: "a".repeat(64) }));
    await assertUnconfirmed(context, "confirmation_missing");
  });
});

test("--confirm with an unusable key names the key recovery", async () => {
  await withConfirm(async (context) => {
    context.record();
    await chmod(path.join(context.env.DEVLOOPS_APPROVAL_DIR, ".key"), 0o644);
    const refused = await assertUnconfirmed(context, "approval_key_unusable");
    assert.ok(refused.recovery.includes(ASK_APPROVAL_KEY_RECOVERY));
  });
});

for (const harness of ["pi", "codex"]) {
  test(`--confirm on ${harness} refuses a missing, unreadable or wrong answer file`, async () => {
    await withConfirm(async (context) => {
      const missing = await assertUnconfirmed(context, "confirmation_missing");
      assert.match(missing.recovery, /write the answer file.*--operator-answer-file <path>/);
      await assertUnconfirmed(context, "confirmation_missing", { answerFile: path.join(context.dir, "none.json") });
      for (const over of [{ option: "No" }, { option: "yes" }, { question: buildStartQuestion({ repo: REPO, issue: 8 }) }, { question: `${QUESTION} ` }, { answer: "" }]) {
        await assertUnconfirmed(context, "confirmation_missing", { answerFile: await context.answerFile(over) });
      }
      // A signed record is no answer file on this harness.
      context.record();
      await assertUnconfirmed(context, "confirmation_missing");
    }, { harness });
  });
}

test("the CLI confirms from an answer file, prints a refusal with the question and rejects bad arguments", async () => {
  await withTempDir(async (dir) => {
    await initGitFixture(dir);
    originHead(dir);
    const github = fakeGitHub();
    const out = [];
    const { stdout, stderr } = process;
    const writes = [stdout.write, stderr.write];
    stdout.write = (chunk) => (out.push(String(chunk)), true);
    stderr.write = () => true;
    const call = (argv) => main(argv, { cwd: dir, env: piEnv, run: github.run });
    try {
      assert.equal(await call(["--confirm", "--repo", REPO, "--issue", "7"]), 1);
      assert.equal(JSON.parse(out.at(-1)).question, QUESTION);
      await writeFile(path.join(dir, "answer.json"), JSON.stringify({ question: QUESTION, option: "Yes", answer: "go" }));
      assert.equal(await call(["--confirm", "--repo", REPO, "--issue", "7", "--operator-answer-file", "answer.json"]), 0);
      for (const argv of [
        ["--confirm", "--issue", "7"], ["--confirm", "--repo", REPO], ["--confirm", "--repo", REPO, "--issue", "07"], ["--confirm", "--repo", "a/..", "--issue", "7"],
        ["--confirm", "--repo", REPO, "--issue", "7", "--plan", "p.json"], ["--confirm", "--record", "--repo", REPO, "--issue", "7"],
        ["--record", "--plan", "p.json", "--issue", "7"],
      ]) assert.equal(await call(argv), 2, argv.join(" "));
    } finally {
      [stdout.write, stderr.write] = writes;
    }
    assert.deepEqual(github.state.writes, ["comment"]);
  }, { prefix: "dev-loops-confirm-cli-" });
});

test("records one comment and the label of the level", async () => {
  await withOrder(async ({ record, github }) => {
    const result = await record();
    assert.deepEqual([result.posted, result.level, result.label], [true, "P2", { ok: true, added: "prio:2" }]);
    assert.deepEqual(github.writes, ["comment", "label"]);
    assert.equal(findTriageVerdict(github.comments, 7).decision, "accept");
  });
});

test("a rerun after the post finds the comment, posts no second one, also after a body edit", async () => {
  await withOrder(async ({ record, github }) => {
    await record();
    github.body = "rewritten by the grill";
    assert.equal((await record()).posted, false);
    assert.equal(github.writes.filter((write) => write === "comment").length, 1);
  });
});

test("an issue with a priority label gets no second label", async () => {
  await withOrder(async ({ record, github }) => {
    assert.equal((await record()).label.skipped, "has_priority_label");
    assert.deepEqual(github.writes, ["comment"]);
  }, { github: fakeGitHub({ labels: ["prio:1"] }) });
});

test("a failed label write keeps the verdict and names the label command", async () => {
  await withOrder(async ({ record, github }) => {
    const result = await record();
    assert.equal(result.ok, true);
    assert.equal(result.label.ok, false);
    assert.match(result.label.recovery, /create-label\.mjs --repo o\/r --name '?prio:2'?/);
    assert.equal(findTriageVerdict(github.comments, 7).level, "P2");
  }, { github: fakeGitHub({ failLabel: true }) });
});

test("a label write that fails for another reason does not name the label command", async () => {
  await withOrder(async ({ record }) => {
    const { label } = await record();
    assert.match(label.recovery, /^fix the error, then re-run/);
    assert.doesNotMatch(label.recovery, /create-label/);
  }, { github: fakeGitHub({ failLabel: "HTTP 502" }) });
});

test("an unreadable .devloops keeps the verdict and adds no label", async () => {
  await withOrder(async ({ root, record, github }) => {
    await writeFile(path.join(root, ".devloops"), "[]\n");
    const { label } = await record();
    assert.match(label.error, /must be an object/);
    assert.deepEqual(github.writes, ["comment"]);
  });
});

test("an unmapped level is recorded and adds no label", async () => {
  await withOrder(async ({ root, record, github }) => {
    await writeFile(path.join(root, ".devloops"), "priorities: {}\n");
    const result = await record();
    assert.deepEqual([result.level, result.label.skipped], ["P2", "unmapped_level"]);
    assert.deepEqual(github.writes, ["comment"]);
  });
});

for (const [name, argv, code] of [
  ["record without a plan", ["--record"], 2],
  ["a plan without record", ["--plan", "p.json"], 2],
  ["an unreadable plan", ["--record", "--plan", "p.json", "--silent"], 1],
  ["an unknown flag", ["--record", "--plan", "p.json", "--bogus"], 2],
  ["a stray positional", ["--record", "--plan", "p.json", "extra"], 2],
]) {
  test(`the CLI answers ${name} with exit ${code}`, async () => {
    await withTempDir(async (dir) => {
      await initGitFixture(dir);
      originHead(dir);
      const write = process.stderr.write;
      process.stderr.write = () => true;
      try {
        assert.equal(await main(argv, { cwd: dir }), code);
      } finally {
        process.stderr.write = write;
      }
    }, { prefix: "dev-loops-triage-cli-" });
  });
}

test("the emitter refuses --triage-issue with a gate input or a bad number", async () => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(await emitMain(["--repo", REPO, "--triage-issue", "7", "--pr", "1"]), 2);
    assert.equal(await emitMain(["--repo", REPO, "--triage-issue", "0"]), 2);
    assert.equal(await emitMain(["--triage-issue", "7"]), 2);
  } finally {
    process.stderr.write = write;
  }
});

test("the emitter CLI reads the live issue and prints the dispatch prompt and the plan path", async () => {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    await initGitFixture(root, { remote: "git@github.com:o/r.git" });
    ensureOriginHead(root);
    const stubDir = path.join(root, "tmp", "gh");
    await mkdir(stubDir, { recursive: true });
    const stub = await writeGhStub(stubDir, [
      { assertArgs: ["issue", "view", "7", "title,body"], stdout: JSON.stringify({ title: "Stub title", body: "Stub body" }) },
      // Without this entry the stub answers the comment read with an accepted verdict.
      { assertArgContains: ["query TriageComments"], stdout: JSON.stringify([{ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }]) },
    ]);
    const script = fileURLToPath(new URL("../../scripts/loop/emit-judge-work-order.mts", import.meta.url));
    const result = await runNode(script, ["--repo", REPO, "--triage-issue", "7"], { cwd: root, env: { ...stub.env, ...resolverTestEnv() } });
    assert.equal(result.code, 0, result.stderr + result.stdout);
    const { dispatchPrompt, planPath } = JSON.parse(result.stdout);
    assert.ok(dispatchPrompt);
    assert.deepEqual(JSON.parse(await readFile(planPath, "utf8")).workOrder.issue, { title: "Stub title", body: "Stub body" });
  }, { prefix: "dev-loops-triage-emit-" });
});

test("refuses without a pull receipt", async () => {
  await withOrder((context) => assertRefused(context, "receipt_missing"), { pulled: false });
});

for (const [name, field] of [["title", "title"], ["body", "body"]]) {
  test(`refuses a changed issue ${name}`, async () => {
    await withOrder(async (context) => {
      context.github[field] = "changed";
      await assertRefused(context, "issue_text_changed");
    });
  });
}

test("refuses an issue that already has a verdict of another execution", async () => {
  await withOrder(async (context) => {
    context.github.comments.push({ body: "<!-- dev-loops:triage-verdict issue=7 decision=refuse level=none execution=j1-old -->", createdAt: "2027-01-01T00:00:00Z", authorAssociation: "OWNER", author: { login: "o" } });
    await assertRefused(context, "verdict_exists");
  });
});

test("refuses a superseded order", async () => {
  await withOrder(async (context) => {
    // A later emission at another checkout head keeps the old plan file.
    execFileSync("git", ["commit", "--allow-empty", "-qm", "next"], { cwd: context.root });
    await emitTriageJudgeWorkOrder({ repo: REPO, issue: "7", harness: "claude", cwd: context.root, fetchIssue: async () => ({ title: "T", body: "B", comments: [] }) });
    await assertRefused(context, "plan_superseded");
  });
});

for (const [name, verdict] of [
  ["an accept without a level", { ...VERDICT, level: "none" }],
  ["an unknown decision", { ...VERDICT, decision: "maybe" }],
  ["the level none in an array", { ...VERDICT, level: ["none"] }],
  ["a level in an array", { ...VERDICT, level: ["P1"] }],
  ["no evidence", { ...VERDICT, evidence: [] }],
  ["no reason", { ...VERDICT, reason: " " }],
]) {
  test(`refuses a verdict with ${name}`, async () => {
    await withOrder((context) => assertRefused(context, "invalid_verdict"), { verdict });
  });
}

test("refuses a plan whose pinned issue text was edited after the pull", async () => {
  await withOrder(async (context) => {
    const plan = JSON.parse(await readFile(context.plan.planPath, "utf8"));
    plan.workOrder.issue.body = "edited";
    const edited = path.join(context.root, "edited.json");
    await writeFile(edited, JSON.stringify(plan));
    await assertRefused(context, "plan_integrity", { planPath: edited });
  });
});

test("records a refuse verdict with the level none", async () => {
  await withOrder(async ({ record }) => {
    const result = await record();
    assert.deepEqual([result.decision, result.level, result.label.skipped], ["refuse", null, "no_level"]);
  }, { verdict: { ...VERDICT, decision: "refuse", level: "none" } });
});

test("refuses a plan that is no triage order", async () => {
  await withOrder(async (context) => {
    const other = path.join(context.root, "other.json");
    await writeFile(other, JSON.stringify({ workOrder: { role: "judge" } }));
    await assert.rejects(context.record({ planPath: other }), { refusal: "invalid_plan" });
    const plan = JSON.parse(await readFile(context.plan.planPath, "utf8"));
    await writeFile(other, JSON.stringify({ ...plan, executionIdentity: 1 }));
    await assert.rejects(context.record({ planPath: other }), { refusal: "invalid_plan" });
    assert.deepEqual(context.github.writes, []);
  });
});

test("the order holds no label and no milestone of the issue", async () => {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    await initGitFixture(root);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x"], { cwd: root });
    const plan = await emitTriageJudgeWorkOrder({
      repo: REPO, issue: "7", harness: "claude", cwd: root,
      fetchIssue: async () => ({ title: "T", body: "B", comments: [], labels: [{ name: "prio:3" }], milestone: { title: "v9.9.9" } }),
    });
    const order = await readFile(plan.promptPath, "utf8");
    assert.doesNotMatch(order, /prio:|v9\.9\.9/);
    assert.equal(plan.workOrder.levelDefinitions.length, 4);
    assert.deepEqual(plan.workOrder.issue, { title: "T", body: "B" });
  }, { prefix: "dev-loops-triage-" });
});

test("no order for an issue that has a verdict, or that cannot be read", async () => {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    await initGitFixture(root);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x"], { cwd: root });
    const emit = (fetchIssue) => emitTriageJudgeWorkOrder({ repo: REPO, issue: "7", harness: "claude", cwd: root, fetchIssue });
    const body = "<!-- dev-loops:triage-verdict issue=7 decision=accept level=P1 execution=j1-a -->";
    await assert.rejects(emit(async () => ({ title: "T", body: "B", comments: [{ body, viewerDidAuthor: true }] })), { refusal: "verdict_exists" });
    await assert.rejects(emit(async () => { throw new Error("offline"); }), { refusal: "issue_unreadable" });
  }, { prefix: "dev-loops-triage-" });
});
