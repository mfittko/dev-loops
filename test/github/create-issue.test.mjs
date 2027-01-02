// `issue create` and core `createIssue` (ARTIFACT-TRIAGE-START-ORDER). Every GitHub call goes to a fake `run`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test } from "bun:test";

import { buildFilingQuestion, parseOperatorQuestion, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";
import { createIssue } from "@dev-loops/core/github/issue-ops";
import { createGithubTrackerAdapter } from "@dev-loops/core/tracker";
import { findTriageVerdict, hasStartConfirmation } from "@dev-loops/core/loop/issue-triage";
import { fileIssues, runCli } from "../../scripts/github/create-issue.mjs";
import { recordTriageVerdict } from "../../scripts/github/triage-issue.mjs";
import { emitDraftTriageJudgeWorkOrder, main as emitMain } from "../../scripts/loop/emit-judge-work-order.mjs";
import { pullWorkOrder } from "../../scripts/github/_work-order-protocol.mjs";
import { writeVerdictAfterPull } from "../loop/_judge-delivery-fixture.mjs";
import { captureStream, initGitFixture, makeGhStub, withTempDir } from "../_helpers.mjs";

const REPO = "o/n";
const YES_LINE = "Operator confirmation to file this issue.";
const BASE_ENV = { DEV_LOOPS_GH_STUB: "1", CLAUDECODE: "", CODEX_THREAD_ID: "" };

// ── core createIssue ─────────────────────────────────────────────────────

const coreStub = (create = {}) => makeGhStub([{ code: 0, stdout: "https://github.com/o/n/issues/42\n", stderr: "", ...create }], { repeatLastOnOverflow: true });
const core = (options, io) => createIssue({ repo: REPO, title: "T", labels: [], assignees: [], basis: "operator", ...options }, io);

test("createIssue: a call without a filing basis is refused before any gh call, with the filing command as recovery", async () => {
  for (const basis of [undefined, "", "blocker"]) {
    const { run, calls } = coreStub();
    await assert.rejects(core({ body: "b", basis }, { run }), (error) => {
      assert.match(error.recovery, /issue create --repo <owner\/name> --draft <path>/);
      return true;
    });
    assert.deepEqual(calls, []);
  }
});

test("createIssue: the refusal names the filing command in the launcher form of the harness", async () => {
  const { run } = coreStub();
  for (const [env, form] of [[{ CLAUDECODE: "1" }, "`dev-loops-run --repo-root <checkout> cli/index.mjs issue create "], [{}, "`node <dev-loops-package-root>/cli/index.mjs issue create "]]) {
    await assert.rejects(core({ body: "b", basis: undefined }, { run, env }), (error) => error.recovery.includes(form));
  }
});

test("tracker adapter: createIssue passes no basis, so it is refused with zero gh calls", async () => {
  const { run, calls } = coreStub();
  const adapter = createGithubTrackerAdapter({ run });
  await assert.rejects(adapter.createIssue({ repo: REPO, title: "T", body: "b" }), (error) => /issue create/.test(error.recovery));
  assert.deepEqual(calls, []);
});

test("createIssue: builds gh issue create args and parses issueNumber + url", async () => {
  const { run, calls } = coreStub();
  const result = await core({ body: "Body", milestone: "v1", labels: ["bug"], assignees: ["me"] }, { run });
  assert.deepEqual(result, { ok: true, issueNumber: 42, url: "https://github.com/o/n/issues/42" });
  assert.deepEqual(calls[0], ["issue", "create", "--repo", REPO, "--title", "T", "--body", "Body", "--milestone", "v1", "--label", "bug", "--assignee", "me"]);
});

test("createIssue: refuses a missing, empty, whitespace-only or null body with no gh call", async () => {
  for (const input of [{}, { body: "   \n" }, { body: "null" }]) {
    const { run, calls } = coreStub();
    await assert.rejects(core(input, { run }));
    assert.deepEqual(calls, []);
  }
});

test("createIssue: throws when gh fails or prints no issue URL", async () => {
  await assert.rejects(core({ body: "b" }, { run: coreStub({ code: 1, stdout: "", stderr: "forbidden" }).run }), /gh issue create failed: forbidden/);
  await assert.rejects(core({ body: "b" }, { run: coreStub({ stdout: "not-a-url\n" }).run }), /no parseable issue URL/);
});

// ── issue create ─────────────────────────────────────────────────────────

function fakeGitHub() {
  const state = { issues: [], writes: [], calls: [], nextNumber: 100, list: null, failComment: 0, labels: ["prio:0", "prio:1", "prio:2", "prio:3"], milestones: ["v1"] };
  const add = (over) => {
    const issue = { number: state.nextNumber++, title: "T", body: "B", state: "OPEN", closedAt: null, labels: [], comments: [], ...over };
    state.issues.push(issue);
    return issue;
  };
  const find = (number) => state.issues.find((issue) => issue.number === Number(number));
  const run = async (_gh, args) => {
    const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
    const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    state.calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      return state.list?.() ?? ok(JSON.stringify(state.issues.map(({ number, title, state: s, closedAt }) => ({ number, title, state: s, closedAt, labels: [] }))));
    }
    if (args[0] === "issue" && args[1] === "view") {
      const { title, body } = find(args[2]);
      return ok(JSON.stringify({ title, body, assignees: [] }));
    }
    if (args[0] === "issue" && args[1] === "create") {
      state.writes.push("create");
      const issue = add({ title: flag("--title"), body: flag("--body"), labels: args.flatMap((arg, i) => (arg === "--label" ? [args[i + 1]] : [])), milestone: flag("--milestone"), assignee: flag("--assignee") });
      return ok(`https://github.com/o/n/issues/${issue.number}\n`);
    }
    if (args[0] === "issue" && args[1] === "comment") {
      if (state.failComment-- > 0) return { code: 1, stdout: "", stderr: "boom" };
      state.writes.push("comment");
      find(args[2]).comments.push({ body: flag("--body"), createdAt: "2027-01-02T00:00:00Z", viewerDidAuthor: true, author: { login: "me" } });
      return ok(`https://github.com/o/n/issues/${args[2]}#issuecomment-1\n`);
    }
    if (args[0] === "api" && args.at(-1).startsWith(`repos/${REPO}/`)) {
      const [key, names] = args.at(-1).includes("/labels?") ? ["name", state.labels] : ["title", state.milestones];
      return names ? ok(JSON.stringify([names.map((name) => ({ [key]: name }))])) : { code: 1, stdout: "", stderr: "down" };
    }
    if (args[1] === "graphql") {
      const number = args.find((arg) => arg.startsWith("number=")).slice("number=".length);
      return ok(JSON.stringify([{ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: find(number).comments } } } } }]));
    }
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { state, add, run };
}

const VERDICT = { decision: "accept", level: "P2", reason: "The read has no check.", evidence: ["src/a.mjs:3"] };

async function withRepo(fn, { harness = "pi", devloops = null } = {}) {
  await withTempDir(async (dir) => {
    const root = await realpath(dir);
    await initGitFixture(root);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-qm", "x"], { cwd: root });
    if (devloops) await writeFile(join(root, ".devloops"), devloops);
    const github = fakeGitHub();
    const env = { ...BASE_ENV, ...(harness === "claude" ? { CLAUDECODE: "1" } : harness === "codex" ? { CODEX_THREAD_ID: "t" } : {}), DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: join(root, "approvals") };
    const draft = async (name, content) => {
      const file = join(root, `${name}.json`);
      await writeFile(file, typeof content === "string" ? content : JSON.stringify({ title: `Fix the ${name} reader`, body: `Body of ${name}.`, ...content }));
      return file;
    };
    const emit = async (file) => emitDraftTriageJudgeWorkOrder({ repo: REPO, draftPath: file, harness: "claude", env, cwd: root, run: github.run });
    const deliver = async (plan, over = {}, { pulled = true } = {}) => {
      const tmp = join(root, "tmp");
      if (pulled) {
        const args = { ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmp], receiptTmpRoot: tmp };
        await pullWorkOrder(args);
        await pullWorkOrder({ ...args, templateRole: "judge" });
      }
      const verdict = { ...VERDICT, candidates: plan.workOrder.candidates.map(({ number }) => ({ number, answer: "another problem" })), ...over };
      await mkdir(join(plan.workOrder.outputRefs[0], ".."), { recursive: true });
      await writeVerdictAfterPull(plan.workOrder.outputRefs[0], JSON.stringify(verdict));
    };
    const judged = async (name, over = {}, content = {}) => {
      const file = await draft(name, content);
      await deliver(await emit(file), over);
      return file;
    };
    // The refusal names the filled question; the yes then answers exactly that text.
    const yes = async (refused) => {
      const question = refused.extra.question;
      if (harness === "claude") {
        writeApprovalRecord({ approval: { ...parseOperatorQuestion(question), question, answer: "Yes" } }, env);
        return undefined;
      }
      const file = join(root, "answer.json");
      await writeFile(file, JSON.stringify({ question, option: "Yes", answer: "file them" }));
      return file;
    };
    const file = (draftPaths, over = {}) => fileIssues({ repo: REPO, draftPaths, cwd: root, env, run: github.run, detectOriginSlug: () => null, ...over });
    const refused = async (refusal, draftPaths, over) => {
      const before = github.state.writes.length;
      let caught;
      await assert.rejects(file(draftPaths, over), (error) => {
        caught = error;
        assert.equal(error.refusal, refusal, error.message);
        assert.ok(error.recovery);
        return true;
      });
      assert.equal(github.state.writes.length, before, "a refusal writes nothing");
      return caught;
    };
    // The whole path: refused without a yes, then filed with it.
    const confirmed = async (draftPaths, over = {}) => file(draftPaths, { ...over, answerFile: await yes(await refused("confirmation_missing", draftPaths, over)) });
    await fn({ root, env, github: github.state, add: github.add, run: github.run, draft, emit, deliver, judged, yes, file, refused, confirmed });
  }, { prefix: "dev-loops-filing-" });
}

for (const harness of ["claude", "pi", "codex"]) {
  test(`${harness}: a finding is filed with the label of its level after the verdict and the yes of that harness`, async () => {
    await withRepo(async ({ judged, confirmed, github, root }) => {
      const result = await confirmed([await judged("alpha")]);
      assert.deepEqual(github.calls.find((args) => args[1] === "list"), ["issue", "list", "--repo", REPO, "--state", "all", "--limit", "20000", "--json", "number,title,state,labels,closedAt"]);
      const [issue] = github.issues;
      assert.deepEqual(issue.labels, ["prio:2"]);
      assert.equal(issue.assignee, "@me");
      assert.deepEqual(github.writes, ["create", "comment"]);
      assert.equal(result.issues[0].issueNumber, issue.number);
      assert.equal(result.draftsPath, join(root, "tmp", "issue-drafts", result.draftsPath.split("/").pop()));
      assert.match(await readFile(result.draftsPath, "utf8"), /Level: P2/);
      assert.equal(findTriageVerdict(issue.comments, issue.number).level, "P2");
      assert.match(issue.comments[0].body.split("\n")[0], /^<!-- dev-loops:triage-verdict /);
      assert.ok(issue.comments[0].body.split("\n").includes(YES_LINE));
      assert.equal(hasStartConfirmation(issue.comments, issue.number), false);
    }, { harness });
  });
}

test("Claude Code refuses an answer file alone", async () => {
  await withRepo(async ({ judged, refused, root }) => {
    const draft = await judged("alpha");
    const missing = await refused("confirmation_missing", [draft]);
    const answerFile = join(root, "answer.json");
    await writeFile(answerFile, JSON.stringify({ question: missing.extra.question, option: "Yes", answer: "file it" }));
    await refused("confirmation_missing", [draft], { answerFile });
  }, { harness: "claude" });
});

test("a missing yes prints the filled question, its options, the drafts file and one line per draft", async () => {
  await withRepo(async ({ judged, refused, file }) => {
    const draft = await judged("alpha", {}, { milestone: "v1" });
    const missing = await refused("confirmation_missing", [draft]);
    const digest = missing.extra.draftsPath.split("/").pop().replace(".md", "");
    assert.equal(missing.extra.question, buildFilingQuestion({ repo: REPO, digest }));
    assert.equal(missing.extra.options.length, 2);
    assert.deepEqual(missing.extra.drafts, [{ basis: "finding", level: "P2", milestone: "v1", title: "Fix the alpha reader" }]);
    assert.match(missing.recovery, /--operator-answer-file <path>/);
    await assert.rejects(file([draft]), (error) => error.extra.question === missing.extra.question, "the same draft writes the same drafts file");
  });
});

test("a finding without a judge order, or without a pull receipt, files nothing", async () => {
  await withRepo(async ({ draft, emit, deliver, refused }) => {
    const path = await draft("alpha");
    const missing = await refused("verdict_missing", [path]);
    assert.match(missing.recovery, /emit-coordinator-work-order\.mjs --entry fresh --harness pi --repo o\/n --triage-draft \S*alpha\.json/);
    assert.match(missing.recovery, /hands back, then the orchestrator re-runs the same issue create command/);
    await deliver(await emit(path), {}, { pulled: false });
    await refused("receipt_missing", [path]);
  });
});

test("a refused or duplicate verdict files nothing, also with a yes", async () => {
  for (const [decision, refusal, recovery] of [["refuse", "verdict_refused", /draft file stays/], ["duplicate", "verdict_duplicate", /comment on the existing issue/]]) {
    await withRepo(async ({ judged, emit, deliver, refused, yes }) => {
      // The yes answers the drafts file of an accepting verdict; a newer order at the same level keeps that file.
      const draft = await judged("alpha");
      const answerFile = await yes(await refused("confirmation_missing", [draft]));
      await deliver(await emit(draft), { decision });
      assert.match((await refused(refusal, [draft], { answerFile })).recovery, recovery);
    });
  }
});

test("a draft body above the GitHub limit in any draft of the call refuses with zero GitHub calls", async () => {
  await withRepo(async ({ draft, refused, github }) => {
    const paths = [await draft("alpha"), await draft("beta", { body: "b".repeat(65_537) })];
    assert.match((await refused("invalid_draft", paths, { basis: "operator" })).message, /at most 65536 characters/);
    assert.deepEqual(github.calls, []);
  });
});

test("a duplicate verdict writes nothing on an open issue that already holds the draft", async () => {
  await withRepo(async ({ add, judged, refused }) => {
    add({ title: "Fix the alpha reader", body: "Body of alpha." });
    await refused("verdict_duplicate", [await judged("alpha", { decision: "duplicate", level: "none" })]);
  });
});

test("a verdict that does not answer a candidate, or a candidate found after the verdict, files nothing", async () => {
  await withRepo(async ({ add, judged, refused }) => {
    add({ title: "Fix the alpha reader" });
    const draft = await judged("alpha", { candidates: [] });
    await refused("invalid_verdict", [draft]);
  });
  await withRepo(async ({ add, judged, refused }) => {
    const draft = await judged("alpha");
    const late = add({ title: "Fix the alpha reader", body: "another body" });
    assert.match((await refused("new_candidate", [draft])).message, new RegExp(`#${late.number}`));
  });
});

test("an unmapped level files nothing", async () => {
  await withRepo(async ({ judged, refused }) => {
    await refused("unmapped_level", [await judged("alpha")]);
  }, { devloops: "version: 1\npriorities:\n  P0: urgent\n" });
});

test("a missing label of the second draft names the label command before the question and files nothing", async () => {
  await withRepo(async ({ judged, refused, github, root }) => {
    const drafts = [await judged("alpha"), await judged("beta", { level: "P1" })];
    github.labels = ["PRIO:2"];
    assert.match((await refused("label_missing", drafts)).recovery, /create-label\.mjs --repo o\/n --name prio:1`/);
    assert.equal(existsSync(join(root, "tmp", "issue-drafts")), false);
    github.labels = null;
    await refused("repo_read_failed", drafts);
  });
});

test("a level label outside workflow.labelAllowlist files nothing", async () => {
  await withRepo(async ({ judged, refused }) => {
    const error = await refused("label_not_allowed", [await judged("alpha")]);
    assert.match(error.recovery, /workflow\.labelAllowlist/);
  }, { devloops: "version: 1\nworkflow:\n  labelAllowlist: [bug]\n" });
});

test("a milestone that is not open refuses before the question and any write, for every basis", async () => {
  await withRepo(async ({ draft, judged, refused, confirmed, github, root }) => {
    const first = await draft("alpha");
    const lost = await draft("beta", { milestone: "v9" });
    for (const basis of ["operator", "epic", "recurring"]) {
      assert.match((await refused("milestone_missing", [first, lost], { basis })).recovery, /milestone\.mjs create --repo o\/n --title v9`/);
    }
    await refused("milestone_missing", [await judged("gamma", {}, { milestone: "v9" })]);
    assert.equal(existsSync(join(root, "tmp", "issue-drafts")), false);
    github.milestones = null;
    await refused("repo_read_failed", [lost], { basis: "operator" });
    github.milestones = ["V9"];
    await confirmed([lost], { basis: "operator" });
    github.milestones = [];
    // A filed draft needs no open milestone, so a rerun still works after the milestone closed.
    await confirmed([lost], { basis: "operator" });
  });
});

test("claude: both commands of the milestone recovery use the launcher form for a title with a space", async () => {
  await withRepo(async ({ draft, refused }) => {
    const { recovery } = await refused("milestone_missing", [await draft("alpha", { milestone: "v1 beta" })], { basis: "operator" });
    assert.match(recovery, /--title 'v1 beta'/);
    assert.doesNotMatch(recovery, /node <dev-loops-package-root>/);
  }, { harness: "claude" });
});

const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

test("a finding sees an issue closed 89 days ago as a new candidate, and one closed 91 days ago not", async () => {
  await withRepo(async ({ add, judged, refused }) => {
    const draft = await judged("alpha");
    const closed = add({ title: "Fix the alpha reader", state: "CLOSED", closedAt: daysAgo(89) });
    await refused("new_candidate", [draft]);
    closed.closedAt = daysAgo(91);
    await refused("confirmation_missing", [draft]);
  });
});

test("a corrupt or conflicting stored plan refuses with a recovery", async () => {
  await withRepo(async ({ draft, emit, deliver, refused, root }) => {
    const path = await draft("alpha");
    const plan = await emit(path);
    await deliver(plan);
    const original = await readFile(plan.planPath, "utf8");
    execFileSync("git", ["worktree", "add", "-q", "--detach", "wt"], { cwd: root });
    const copy = join(root, "wt", relative(root, await realpath(plan.planPath)));
    await mkdir(join(copy, ".."), { recursive: true });
    await writeFile(copy, JSON.stringify({ ...JSON.parse(original), workOrderDigest: "0".repeat(64) }));
    assert.match((await refused("local_materialization_integrity_failure", [path])).recovery, /judge-emit-plan\.json.*--triage-draft/);
    await writeFile(copy, "{");
    assert.match((await refused("local_materialization_integrity_failure", [path])).recovery, /judge-emit-plan\.json/);
    await rm(copy);
    await writeFile(plan.planPath, "{");
    assert.match((await refused("verdict_missing", [path])).recovery, /--triage-draft/);
  });
});

test("a plan of an order for another repository is refused", async () => {
  await withRepo(async ({ draft, emit, deliver, refused, env, root, run }) => {
    const path = await draft("alpha");
    const own = await emit(path);
    const other = await emitDraftTriageJudgeWorkOrder({
      repo: "o/other", draftPath: path, harness: "claude", env, cwd: root,
      run: (gh, args, ...rest) => run(gh, args, ...rest),
    });
    await deliver(other);
    await writeFile(own.planPath, await readFile(other.planPath, "utf8"));
    await refused("plan_integrity", [path]);
  });
});

test("an invalid priorities key refuses with a recovery", async () => {
  await withRepo(async ({ draft, refused }) => {
    assert.match((await refused("config_invalid", [await draft("alpha")], { basis: "operator" })).recovery, /priorities key/);
  }, { devloops: "version: 1\npriorities:\n  P9: urgent\n" });
});

test("a drafts file that cannot be written refuses with a recovery (EACCES, ENOTDIR)", async () => {
  await withRepo(async ({ draft, refused, root }) => {
    const path = await draft("alpha");
    const dir = join(root, "tmp", "issue-drafts");
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o500);
    assert.match((await refused("drafts_file_unwritable", [path], { basis: "recurring" })).message, /EACCES/);
    await rm(join(root, "tmp"), { recursive: true });
    await writeFile(join(root, "tmp"), "");
    assert.match((await refused("drafts_file_unwritable", [path], { basis: "recurring" })).message, /ENOTDIR/);
  });
});

test("a rerun adds the filed issue to the configured board in Backlog", async () => {
  await withRepo(async ({ draft, refused, yes, file, run }) => {
    const path = await draft("alpha");
    const answerFile = await yes(await refused("confirmation_missing", [path], { basis: "operator" }));
    const page = { hasNextPage: false, endCursor: null };
    const responses = [
      { user: { id: "U_1" } },
      { user: { projectsV2: { pageInfo: page, nodes: [{ id: "PVT_1", number: 7, title: "Q", url: "u" }] } } },
      { node: { fields: { pageInfo: page, nodes: [{ id: "PVTSSF_1", name: "Status", options: [{ id: "o1", name: "Backlog" }] }] } } },
      { repository: { issueOrPullRequest: { projectItems: { pageInfo: page, nodes: [] } } } },
      { repository: { issueOrPullRequest: { id: "I_1", __typename: "Issue" } } },
      { addProjectV2ItemById: { item: { id: "PVTI_1" } } },
      { updateProjectV2ItemFieldValue: { projectV2Item: { id: "PVTI_1" } } },
    ];
    const boardCalls = [];
    const withBoard = async (gh, args, ...rest) => {
      if (args[1] !== "graphql" || args.join(" ").includes("TriageComments")) return run(gh, args, ...rest);
      boardCalls.push(args.join(" "));
      return { code: 0, stdout: JSON.stringify({ data: responses.shift() }), stderr: "" };
    };
    await file([path], { basis: "operator", answerFile });
    const rerun = await file([path], { basis: "operator", answerFile, run: withBoard });
    assert.equal(rerun.issues[0].created, false);
    assert.deepEqual([rerun.issues[0].board.enqueued, rerun.issues[0].board.status], [true, "Backlog"]);
    assert.equal(boardCalls.filter((call) => call.includes("addProjectV2ItemById")).length, 1);
  }, { devloops: "version: 1\ntracker:\n  board:\n    number: 7\n" });
});

test("a failed, timed-out, truncated or partly unusable search files nothing, for every basis", async () => {
  const rows = (count) => JSON.stringify(Array.from({ length: count }, (_, i) => ({ number: i + 1, title: "x", state: "OPEN", labels: [] })));
  for (const list of [
    () => ({ code: 1, stdout: "", stderr: "rate limited" }),
    () => ({ code: null, stdout: "", stderr: "", timedOut: true }),
    () => ({ code: 0, stdout: rows(20_000), stderr: "" }),
    () => ({ code: 0, stdout: "[{}]", stderr: "" }),
  ]) {
    await withRepo(async ({ draft, refused, github }) => {
      github.list = list;
      for (const basis of ["finding", "operator", "epic", "recurring"]) await refused("search_failed", [await draft("alpha")], { basis });
    });
  }
});

test("without a judge, an equal title refuses when the issue is open or closed within 90 days", async () => {
  await withRepo(async ({ add, draft, refused, file }) => {
    const closed = add({ title: "fix the ALPHA reader", state: "CLOSED", closedAt: daysAgo(89) });
    const path = await draft("alpha");
    assert.match((await refused("equal_title", [path], { basis: "recurring" })).recovery, new RegExp(`#${closed.number}`));
    closed.closedAt = daysAgo(91);
    assert.equal((await file([path], { basis: "recurring" })).issues[0].created, true);
  });
});

test("the four bases: operator and epic need the yes, recurring needs none, and no basis counts as a finding", async () => {
  for (const basis of ["operator", "epic"]) {
    await withRepo(async ({ draft, confirmed, github }) => {
      const result = await confirmed([await draft("alpha"), await draft("beta")], { basis });
      assert.deepEqual(github.writes, ["create", "comment", "create", "comment"]);
      assert.deepEqual(github.issues.map((issue) => [issue.labels, issue.comments[0].body.split("\n")[0]]), [[[], YES_LINE], [[], YES_LINE]]);
      assert.equal(result.issues[0].level, "none");
      assert.match(await readFile(result.draftsPath, "utf8"), new RegExp(`Basis: ${basis}`));
    });
  }
  await withRepo(async ({ draft, file, github }) => {
    await file([await draft("alpha")], { basis: "recurring" });
    assert.deepEqual(github.writes, ["create"]);
  });
  await withRepo(async ({ draft, refused }) => {
    await refused("verdict_missing", [await draft("alpha")]);
  });
});

test("without a judge, a similar title does not refuse and the candidate is printed", async () => {
  await withRepo(async ({ add, draft, confirmed }) => {
    const similar = add({ title: "fix the alpha reader again" });
    const result = await confirmed([await draft("alpha")], { basis: "operator" });
    assert.deepEqual(result.issues[0].candidates.map((candidate) => candidate.number), [similar.number]);
  });
});

test("an unknown draft key names the allowed keys, and two drafts with one text refuse", async () => {
  await withRepo(async ({ draft, refused, github }) => {
    const unknown = await draft("alpha", { labels: ["prio:0"] });
    assert.match((await refused("invalid_draft", [unknown])).message, /unknown key\(s\) labels; the allowed keys are title, body, milestone/);
    for (const content of ["not json", JSON.stringify({ title: "a\nb", body: "b" }), JSON.stringify({ title: "a", body: " " }), JSON.stringify({ title: "a", body: "b", milestone: "" })]) {
      await refused("invalid_draft", [await draft("bad", content)]);
    }
    const same = await draft("beta");
    await refused("duplicate_draft", [same, same]);
    assert.deepEqual(github.calls, []);
  });
});

test("the five steps file two drafts whose judge orders were both emitted before the first verdict", async () => {
  await withRepo(async ({ draft, emit, deliver, confirmed, github }) => {
    const paths = [await draft("alpha"), await draft("beta")];
    const plans = [await emit(paths[0]), await emit(paths[1])];
    assert.match(plans[0].workOrderRef, /^judge:o\/n#0:issue_triage:[0-9a-f]{64}:j/);
    for (const plan of plans) await deliver(plan);
    await confirmed(paths);
    for (const issue of github.issues) {
      assert.equal(findTriageVerdict(issue.comments, issue.number).decision, "accept");
      assert.equal(hasStartConfirmation(issue.comments, issue.number), false);
    }
    assert.equal(github.issues.length, 2);
  });
});

test("only a newer order of the same draft supersedes an order, and the newest one counts", async () => {
  await withRepo(async ({ draft, emit, deliver, refused }) => {
    const path = await draft("alpha");
    await deliver(await emit(path));
    await emit(path);
    await refused("receipt_missing", [path]);
  });
});

test("after a crash behind the first creation, a rerun creates only the other draft, also with similar titles", async () => {
  await withRepo(async ({ draft, emit, deliver, refused, yes, file, github }) => {
    const paths = [await draft("alpha", { title: "Fix the alpha reader", body: "one" }), await draft("beta", { title: "Fix the alpha reader too", body: "two" })];
    for (const path of paths) await deliver(await emit(path));
    const answerFile = await yes(await refused("confirmation_missing", paths));
    github.failComment = 1;
    await assert.rejects(file(paths, { answerFile }), (error) => {
      assert.match(error.message, /boom; these issues exist already: #100$/);
      assert.match(error.recovery, /re-run the same issue create command/);
      return true;
    });
    assert.equal(github.issues.length, 1);
    const rerun = await file(paths, { answerFile });
    assert.deepEqual(rerun.issues.map((issue) => [issue.created, issue.commented]), [[false, true], [true, true]]);
    assert.equal(github.issues.length, 2);
  });
});

for (const basis of ["finding", "operator"]) {
  test(`after a crash before the comment (${basis}), a rerun files nothing, repeats the board add and posts once`, async () => {
    await withRepo(async ({ draft, judged, refused, yes, file, github }) => {
      const path = basis === "finding" ? await judged("alpha") : await draft("alpha");
      const answerFile = await yes(await refused("confirmation_missing", [path], { basis }));
      github.failComment = 1;
      await assert.rejects(file([path], { basis, answerFile }), /boom/);
      const second = await file([path], { basis, answerFile });
      assert.deepEqual([second.issues[0].created, second.issues[0].commented], [false, true]);
      assert.equal(second.issues[0].board.reason, "no-board-configured");
      const third = await file([path], { basis, answerFile });
      assert.deepEqual([third.issues[0].created, third.issues[0].commented], [false, false]);
      assert.deepEqual(github.writes, ["create", "comment"]);
    });
  });
}

test("without a judge, a rerun after the issue was closed or its body edited writes nothing", async () => {
  for (const change of [{ state: "CLOSED", closedAt: new Date().toISOString() }, { body: "edited" }]) {
    await withRepo(async ({ draft, confirmed, refused, github }) => {
      const path = await draft("alpha");
      await confirmed([path], { basis: "operator" });
      Object.assign(github.issues[0], change);
      await refused("equal_title", [path], { basis: "operator" });
    });
  }
});

test("a changed draft needs a new verdict, and a partial yes does not file another list", async () => {
  await withRepo(async ({ draft, judged, refused, yes, root }) => {
    const alpha = await judged("alpha");
    const beta = await judged("beta");
    const answerFile = await yes(await refused("confirmation_missing", [alpha]));
    await refused("confirmation_missing", [alpha, beta], { answerFile });
    await draft("alpha", { body: "changed" });
    await refused("verdict_missing", [alpha], { answerFile });
    assert.equal(readdirSync(join(root, "tmp", "issue-drafts")).length, 2, "one drafts file for each list");
  });
});

test("runCli: a removed option files nothing and names the new form, and a bad call is a usage error", async () => {
  await withRepo(async ({ draft, root, env, run, github }) => {
    const path = await draft("alpha");
    const call = async (args) => {
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await runCli(args, { stdout, stderr, env, run, cwd: root, detectOriginSlug: () => null });
      return { code, out: stdout.get(), err: stderr.get() };
    };
    for (const name of ["title", "body", "body-file", "milestone", "label", "assignee"]) {
      const { code, out, err } = await call(["--repo", REPO, "--draft", path, `--${name}`, "x"]);
      assert.equal(code, 1);
      const payload = JSON.parse(out || err);
      assert.equal(payload.refusal, "removed_option");
      assert.match(payload.recovery, /--draft <path>/);
    }
    for (const args of [["--repo", REPO], ["--draft", path], ["--repo", "bad", "--draft", path], ["--repo", REPO, "--draft", path, "--basis", "blocker"], ["--repo", REPO, "--draft", path, "--nope"]]) {
      assert.equal((await call(args)).code, 2, args.join(" "));
    }
    const help = await call(["--help"]);
    assert.match(help.out, /--draft <path>\.\.\./);
    const filed = await call(["--repo", REPO, "--draft", path, "--basis", "recurring", "--jq", ".issues[0].issueNumber"]);
    assert.deepEqual([filed.code, filed.out.trim()], [0, "100"]);
    assert.deepEqual(github.writes, ["create"]);
  });
});

test("runCli: a --repo other than the checkout's origin skips the board add", async () => {
  await withRepo(async ({ draft, file }) => {
    const result = await file([await draft("alpha")], { basis: "recurring", detectOriginSlug: () => "consumer/app" });
    assert.deepEqual(result.issues[0].board, { enqueued: false, reason: "cross-repo" });
  });
});

test("--record refuses the order of a draft, and --triage-draft refuses a clash, a bad draft and a failed search", async () => {
  await withRepo(async ({ draft, emit, deliver, env, run, root, github }) => {
    const plan = await emit(await draft("alpha"));
    await deliver(plan);
    await assert.rejects(recordTriageVerdict({ planPath: plan.planPath, cwd: root, env, run }), (error) => error.refusal === "invalid_plan");
    await assert.rejects(emit(await draft("bad", "nope")), (error) => error.refusal === "invalid_draft" && Boolean(error.recovery));
    github.list = () => ({ code: 1, stdout: "", stderr: "down" });
    await assert.rejects(emit(await draft("beta")), (error) => error.refusal === "search_failed" && Boolean(error.recovery));
    assert.equal(await emitMain(["--repo", REPO, "--triage-draft", "d.json", "--triage-issue", "7"], { cwd: root }), 2);
    assert.equal(await emitMain(["--triage-draft", "d.json"], { cwd: root }), 2);
    assert.deepEqual(github.writes, []);
  });
});

test("chmod keeps an unusable key a refusal with the key recovery", async () => {
  await withRepo(async ({ judged, refused, yes, env }) => {
    const draft = await judged("alpha");
    await yes(await refused("confirmation_missing", [draft]));
    await chmod(join(env.DEVLOOPS_APPROVAL_DIR, ".key"), 0o644);
    await refused("approval_key_unusable", [draft]);
  }, { harness: "claude" });
});
