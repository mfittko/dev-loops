import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { DEFAULT_TEST_PR_BODY, initGitFixture, runGitFixture, runIdFreeEnv, useGhBridge, withTempDir } from "../_helpers.mjs";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { closeGateThreadsOfCleanPost, parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, resolveDeferredGateThreads, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { writeGateFindingsLog } from "../../scripts/github/write-gate-findings-log.mts";

// GATE-EXEC-OPERATOR-FOCUS: the clean post closes the gate thread of each deferred fingerprint and no other thread.
const REPO = "owner/repo";
const PR = 17;
const HEAD = "abc1234000000000000000000000000000000000";
const DEFERRED_FP = "da9735d5c9d6ec81";
const OTHER_FP = "20f6d24370c05022";

const node = (id, commentId, fp, author = "gate-bot", body = `${buildFindingMarker({ fp, severity: "medium", angle: "correctness", round: 1 })}\nfinding ${fp}`) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.mjs",
  line: 1,
  comments: { nodes: [{ id: `gid-${commentId}`, databaseId: commentId, body, authorAssociation: "OWNER", author: { login: author, __typename: "User" } }] },
});

const makeRunChild = (...args) => useGhBridge(stubRunChild(...args));
function stubRunChild(nodes, calls) {
  return async (cmd, args = [], _env, stdin = "") => {
    const a = args.join(" ");
    calls.push({ a, stdin: String(stdin ?? "") });
    if (a.includes("api user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
    if (a.includes("resolveReviewThread")) {
      const threadId = args.find((arg) => arg.startsWith("threadId="))?.slice("threadId=".length);
      return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } }) + "\n", stderr: "" };
    }
    if (a.includes("graphql")) return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } }) + "\n", stderr: "" };
    if (a.includes("/replies")) return { code: 0, stdout: '{"id":9001,"html_url":"https://github.com/owner/repo/pull/17#discussion_r9001"}\n', stderr: "" };
    return { code: 0, stdout: "{}\n", stderr: "" };
  };
}

const posted = { ok: true, headSha: HEAD, gate: "draft_gate" };

test("3652: the clean post replies to and resolves only the gate thread of a deferred fingerprint", async () => {
  await withTempDir(async (tempDir) => {
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint: DEFERRED_FP, decision: "defer" }] }), "utf8");
    const calls = [];
    const nodes = [node("T-def", 501, DEFERRED_FP), node("T-other", 502, OTHER_FP), node("T-foreign", 503, DEFERRED_FP, "someone-else")];
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", operatorFocusFile: focus };
    const out = await resolveDeferredGateThreads(posted, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeRunChild(nodes, calls) });
    assert.equal(out.deferredThreadsResolved, 1);
    const resolves = calls.filter((c) => c.a.includes("resolveReviewThread"));
    assert.equal(resolves.length, 1);
    assert.match(resolves[0].a, /threadId=T-def/);
    const replies = calls.filter((c) => c.a.includes("/replies"));
    assert.equal(replies.length, 1);
    assert.match(replies[0].a, /comments\/501\/replies/);
    assert.equal(JSON.parse(replies[0].stdin).body, `Operator decision: the operator decided to defer or reject this finding, so the clean draft_gate verdict at head ${HEAD} stands and this thread closes without a fix.`);
  }, { prefix: "dev-loops-deferred-threads-" });
});

test("3577: the clean post replies to and resolves the gate thread of a rejected fingerprint", async () => {
  await withTempDir(async (tempDir) => {
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint: DEFERRED_FP, decision: "reject: keep Closes" }] }), "utf8");
    const calls = [];
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", operatorFocusFile: focus };
    const out = await resolveDeferredGateThreads(posted, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeRunChild([node("T-rej", 505, DEFERRED_FP), node("T-other", 506, OTHER_FP)], calls) });
    assert.equal(out.deferredThreadsResolved, 1);
    assert.match(calls.find((c) => c.a.includes("resolveReviewThread")).a, /threadId=T-rej/);
  }, { prefix: "dev-loops-rejected-threads-" });
});

test("3652: a merged gate thread with a deferred and an undeferred fingerprint stays open", async () => {
  await withTempDir(async (tempDir) => {
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint: DEFERRED_FP, decision: "defer" }] }), "utf8");
    const calls = [];
    const merged = node("T-merged", 504, DEFERRED_FP);
    merged.comments.nodes[0].body += `\n${buildFindingMarker({ fp: OTHER_FP, severity: "medium", angle: "correctness", round: 1 })}`;
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", operatorFocusFile: focus };
    const out = await resolveDeferredGateThreads(posted, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeRunChild([merged], calls) });
    assert.equal(out.deferredThreadsResolved, undefined);
    assert.equal(calls.filter((c) => c.a.includes("resolveReviewThread") || c.a.includes("/replies")).length, 0);
  }, { prefix: "dev-loops-deferred-merged-" });
});

test("3652: no thread closes for a non-clean verdict, a focus file without a defer decision or the review gate", async () => {
  await withTempDir(async (tempDir) => {
    const deferFocus = path.join(tempDir, "defer.json");
    await writeFile(deferFocus, JSON.stringify({ items: [{ fingerprint: DEFERRED_FP, decision: "defer" }] }), "utf8");
    const fixFocus = path.join(tempDir, "fix.json");
    await writeFile(fixFocus, JSON.stringify({ items: [{ fingerprint: DEFERRED_FP, decision: "apply remedy 1" }] }), "utf8");
    for (const [name, result, options] of [
      ["findings_present", posted, { verdict: "findings_present", operatorFocusFile: deferFocus }],
      ["blocked by a gate blocker", { ...posted, reviewVerdict: "clean", gateBlockers: ["round_cap_reached"] }, { verdict: "clean", operatorFocusFile: deferFocus }],
      ["no defer decision", posted, { verdict: "clean", operatorFocusFile: fixFocus }],
      ["no focus file", posted, { verdict: "clean" }],
      ["review", posted, { verdict: "clean", gate: "review", operatorFocusFile: deferFocus }],
    ]) {
      const calls = [];
      const out = await resolveDeferredGateThreads(result, { repo: REPO, pr: PR, gate: "draft_gate", ...options }, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeRunChild([node("T-def", 501, DEFERRED_FP)], calls) });
      assert.equal(out.deferredThreadsResolved, undefined, name);
      assert.equal(calls.length, 0, `${name} makes no gh call`);
    }
  }, { prefix: "dev-loops-deferred-threads-skip-" });
});

// Issue 3572: the clean post runs the close-gate-findings.mjs passes in the same call (GATE-EXEC-THREAD-DISPOSITION).
// A stateful runChild: a resolve flips the thread, so the close re-reads what the operator close already closed.
const makeCloseRunChild = (...args) => useGhBridge(stubCloseRunChild(...args));
function stubCloseRunChild(nodes, calls, gate, { failThreadRead = false } = {}) {
  const verdictComment = [{ id: 1, body: renderGateReviewCommentBody({ gate, headSha: HEAD, verdict: "clean", findingsSummary: "no issues found", nextAction: "proceed" }), author_association: "MEMBER", user: { login: "maintainer", type: "User" } }];
  return async (cmd, args = [], env, stdin = "") => {
    const a = args.join(" ");
    if (failThreadRead && a.includes("reviewThreads")) return { code: 1, stdout: "", stderr: "graphql down" };
    if (a.includes("resolveReviewThread")) {
      const id = args.find((arg) => arg.startsWith("threadId=")).slice("threadId=".length);
      nodes.find((n) => n.id === id).isResolved = true;
    }
    if (a.includes("pulls/comments/")) calls.push({ a, stdin: String(stdin ?? "") });
    if (a.includes("--slurp") && a.includes(`pulls/${PR}/reviews`)) return { code: 0, stdout: "[]\n", stderr: "" };
    if (a.includes("--slurp") && a.includes(`issues/${PR}/comments`)) return { code: 0, stdout: `${JSON.stringify(verdictComment)}\n`, stderr: "" };
    if (a.includes("--slurp")) return { code: 0, stdout: "[]\n", stderr: "" };
    // The target resolves through the lone Refs slice line (the PR no longer closes the issue, ADR 3892).
    if (a.includes("pr view")) return { code: 0, stdout: `${JSON.stringify({ closingIssuesReferences: [], body: "Refs #9500 [slice: s1]" })}\n`, stderr: "" };
    if (a.includes("issue comment")) return { code: 0, stdout: "https://github.com/owner/repo/issues/9500#issuecomment-1\n", stderr: "" };
    const commentId = a.match(/pulls\/comments\/(\d+)/)?.[1];
    if (commentId) return { code: 0, stdout: `${JSON.stringify({ id: Number(commentId), body: nodes.find((n) => String(n.comments.nodes[0].databaseId) === commentId).comments.nodes[0].body })}\n`, stderr: "" };
    return stubRunChild(nodes, calls)(cmd, args, env, stdin);
  };
}

const closeLedger = (gate, headSha, findings = [], extra = {}) => ({ repo: REPO, pr: PR, gate, headSha, verdict: "clean", loggedAt: "2026-08-03T00:00:00.000Z", findings, ...extra });
const gateThread = (id, commentId, finding, judge, markerSeverity = finding.severity) => {
  const fp = fingerprintFinding(finding);
  return node(id, commentId, fp, "gate-bot", `${buildFindingMarker({ fp, severity: markerSeverity, angle: finding.angle, round: 1 })}\n**${markerSeverity}** (\`${finding.angle}\`): ${finding.summary} — judge: ${judge}`);
};
const repliesOf = (calls) => calls.filter((c) => c.a.includes("/replies"));
const resolvesOf = (calls) => calls.filter((c) => c.a.includes("resolveReviewThread"));

test("3572: a clean draft_gate post with a ledger closes a gate act thread that the round shows fixed", async () => {
  await withTempDir(async (tempDir) => {
    initGitFixture(tempDir);
    const a = runGitFixture(tempDir, ["rev-parse", "HEAD"]);
    runGitFixture(tempDir, ["commit", "-q", "--allow-empty", "-m", "fix"]);
    const b = runGitFixture(tempDir, ["rev-parse", "HEAD"]);
    const finding = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated" };
    const ledger = path.join(tempDir, "ledger.json");
    await writeFile(ledger, JSON.stringify(closeLedger("draft_gate", b, [], { provenance: { perAngle: [{ angle: "perf", reviewer: "review-a" }] } })), "utf8");
    const priorDir = path.join(tempDir, "tmp", "gate-findings", "owner-repo", `pr-${PR}`);
    await mkdir(priorDir, { recursive: true });
    await writeFile(path.join(priorDir, `draft_gate-${a}.json`), JSON.stringify(closeLedger("draft_gate", a, [{ ...finding, judgeDisposition: "act", judgeRationale: "fix it" }], { verdict: "findings_present" })), "utf8");
    const calls = [];
    const nodes = [gateThread("T-act", 601, finding, "act")];
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", findingsLedger: ledger };
    const out = await closeGateThreadsOfCleanPost({ ...posted, reviewVerdict: "clean" }, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild(nodes, calls, "draft_gate"), repoRoot: tempDir });
    assert.equal(out.ok, true);
    assert.equal(out.gateClose.fixedActClosed, 1);
    assert.equal(out.gateClose.unresolvedGateThreadCount, 0);
    assert.equal(resolvesOf(calls).length, 1);
    assert.match(repliesOf(calls)[0].stdin, /did not raise it again/);
  }, { prefix: "dev-loops-clean-close-fixed-" });
});

test("3572: a clean pre_approval_gate post reject-closes a rejected medium thread and closes a deferred thread", async () => {
  await withTempDir(async (tempDir) => {
    initGitFixture(tempDir);
    const rejected = { severity: "medium", angle: "correctness", summary: "the claim about parsing", judgeDisposition: "reject", judgeRationale: "The claim contradicts the spec." };
    const deferred = { severity: "high", angle: "perf", summary: "n+1 query", judgeDisposition: "defer", followUpDraft: { title: "t", body: "b" } };
    const ledger = path.join(tempDir, "ledger.json");
    await writeFile(ledger, JSON.stringify(closeLedger("pre_approval_gate", HEAD, [rejected, deferred])), "utf8");
    const calls = [];
    const nodes = [gateThread("T-rej", 611, rejected, "reject"), gateThread("T-def", 612, deferred, "defer", "worth-fixing-now")];
    const options = { repo: REPO, pr: PR, gate: "pre_approval_gate", verdict: "clean", findingsLedger: ledger };
    const out = await closeGateThreadsOfCleanPost({ ...posted, gate: "pre_approval_gate", reviewVerdict: "clean" }, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild(nodes, calls, "pre_approval_gate"), repoRoot: tempDir });
    assert.equal(out.gateClose.rejectClosed, 1);
    assert.equal(out.gateClose.deferredResolved, 1);
    assert.equal(out.gateClose.unresolvedGateThreadCount, 0);
    const replies = repliesOf(calls);
    assert.equal(replies.length, 2);
    assert.match(replies.find((c) => c.a.includes("comments/611/")).stdin, /Examined on merits:[\s\S]*The claim contradicts the spec\./);
    assert.match(replies.find((c) => c.a.includes("comments/612/")).stdin, /Deferred at gate close \(round/);
    assert.ok(calls.some((c) => c.a.includes("PATCH") && c.a.includes("disposition=deferred")));
  }, { prefix: "dev-loops-clean-close-reject-defer-" });
});

test("3572: no close runs for findings_present, the review gate, a post without a ledger or a gate blocker", async () => {
  await withTempDir(async (tempDir) => {
    const ledger = path.join(tempDir, "ledger.json");
    for (const [name, result, options] of [
      ["findings_present", posted, { verdict: "findings_present" }],
      ["review", posted, { verdict: "clean", gate: "review" }],
      ["no ledger", { ...posted, reviewVerdict: "clean" }, { verdict: "clean", findingsLedger: undefined }],
      ["gate blocker", { ...posted, reviewVerdict: "clean", gateBlockers: ["round_cap_reached"] }, { verdict: "clean" }],
      ["failed post", { ok: false }, { verdict: "clean" }],
      ["draft gate already satisfied", { ...posted, reviewVerdict: "clean", action: "noop", draftGateAlreadySatisfied: true }, { verdict: "clean" }],
    ]) {
      const calls = [];
      const out = await closeGateThreadsOfCleanPost(result, { repo: REPO, pr: PR, gate: "draft_gate", findingsLedger: ledger, ...options }, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild([node("T", 1, DEFERRED_FP)], calls, "draft_gate"), repoRoot: tempDir });
      assert.equal(out.gateClose, undefined, name);
      assert.equal(out.closeError, undefined, name);
      assert.equal(calls.length, 0, `${name} makes no gh call`);
    }
  }, { prefix: "dev-loops-clean-close-skip-" });
});

test("3572: a result that already carries gateClose or closeError is not closed a second time", async () => {
  await withTempDir(async (tempDir) => {
    const ledger = path.join(tempDir, "ledger.json");
    for (const prior of [{ gateClose: { fixedActClosed: 0 } }, { closeError: "boom" }]) {
      const calls = [];
      const result = { ...posted, reviewVerdict: "clean", ...prior };
      const out = await closeGateThreadsOfCleanPost(result, { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", findingsLedger: ledger }, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild([node("T", 1, DEFERRED_FP)], calls, "draft_gate"), repoRoot: tempDir });
      assert.deepEqual(out, result);
      assert.equal(calls.length, 0);
    }
  }, { prefix: "dev-loops-clean-close-twice-" });
});

test("3572: a close that throws after the verdict posted keeps the verdict and reports closeError", async () => {
  await withTempDir(async (tempDir) => {
    initGitFixture(tempDir);
    const ledger = path.join(tempDir, "ledger.json");
    await writeFile(ledger, JSON.stringify(closeLedger("draft_gate", HEAD)), "utf8");
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", findingsLedger: ledger };
    const out = await closeGateThreadsOfCleanPost({ ...posted, reviewVerdict: "clean" }, options, { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild([], [], "draft_gate", { failThreadRead: true }), repoRoot: tempDir });
    assert.equal(out.ok, true);
    assert.equal(out.headSha, HEAD);
    assert.equal(out.gateClose, undefined);
    assert.match(out.closeError, /graphql down/);
  }, { prefix: "dev-loops-clean-close-error-" });
});

test("3572: a thread the operator-focus close closed is not replied to a second time by the close", async () => {
  await withTempDir(async (tempDir) => {
    initGitFixture(tempDir);
    // The ledger defers the same fingerprint, so the deferral pass targets the thread unless its isResolved skip holds.
    const deferred = { severity: "medium", angle: "perf", summary: "n+1 query", judgeDisposition: "defer", judgeRationale: "later", followUpDraft: { title: "t", body: "b" } };
    const focus = path.join(tempDir, "focus.json");
    await writeFile(focus, JSON.stringify({ items: [{ fingerprint: fingerprintFinding(deferred), decision: "defer" }] }), "utf8");
    const ledger = path.join(tempDir, "ledger.json");
    await writeFile(ledger, JSON.stringify(closeLedger("draft_gate", HEAD, [deferred])), "utf8");
    const calls = [];
    const options = { repo: REPO, pr: PR, gate: "draft_gate", verdict: "clean", operatorFocusFile: focus, findingsLedger: ledger };
    const runtime = { env: runIdFreeEnv(), ghCommand: "gh", runChild: makeCloseRunChild([gateThread("T-def", 501, deferred, "defer")], calls, "draft_gate"), repoRoot: tempDir };
    const out = await closeGateThreadsOfCleanPost(await resolveDeferredGateThreads({ ...posted, reviewVerdict: "clean" }, options, runtime), options, runtime);
    assert.equal(out.deferredThreadsResolved, 1);
    assert.equal(out.gateClose.unresolvedGateThreadCount, 0);
    assert.equal(repliesOf(calls).length, 1);
    assert.equal(resolvesOf(calls).length, 1);
  }, { prefix: "dev-loops-clean-close-operator-" });
});

// AC row 2 through the real entry point: the one upsertCheckpointVerdict call posts the clean verdict and closes the deferred gate thread.
// unjudgedLedger: the ledger file carries no judgeDisposition and a --findings-json supplies it, so the close must read the merged evidence.
// reject: the judged finding is a rejected medium with a rationale, and the close must reply with that rationale.
// inline: the writer produces the inline clean log, and a focus defer on the fingerprint read from it closes the thread.
async function runE2eCleanPostClose({ unjudgedLedger = false, reject = false, inline = false }) {
  const gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-e2e-close-gitstub-"));
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-e2e-close-repo-"));
  const originalPath = process.env.PATH;
  try {
    await writeFile(path.join(gitStubDir, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", "utf8");
    await chmod(path.join(gitStubDir, "git"), 0o755);
    process.env.PATH = [gitStubDir, originalPath ?? ""].filter(Boolean).join(path.delimiter);
    const real = await readFile(path.resolve(".devloops"), "utf8");
    const noFanout = real.replace("requireFanoutEvidence: true", "requireFanoutEvidence: false");
    assert.notEqual(noFanout, real);
    const noRounds = noFanout.replace("\n  draft:\n", "\n  draft:\n    maxReviewRounds: 0\n");
    assert.notEqual(noRounds, noFanout);
    await writeFile(path.join(root, ".devloops"), noRounds, "utf8");
    const deferred = reject
      ? { severity: "medium", angle: "perf", summary: "n+1 query", judgeDisposition: "reject", judgeRationale: "The template already covers it." }
      : { severity: "medium", angle: "perf", summary: "n+1 query", judgeDisposition: "defer", judgeRationale: "later", followUpDraft: { title: "t", body: "b" } };
    let ledger = path.join(root, "ledger.json");
    const bare = { severity: deferred.severity, angle: deferred.angle, summary: deferred.summary };
    const focus = path.join(root, "focus.json");
    if (inline) {
      const written = await writeGateFindingsLog({ repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD, verdict: "clean", executionMode: "inline_single_agent", inlineReason: "under_threshold", findings: JSON.stringify([bare]), tmpRoot: path.join(root, "tmp") }, { repoRoot: root });
      ledger = path.resolve(root, written.path);
      const [{ fingerprint }] = JSON.parse(await readFile(ledger, "utf8")).findings;
      await writeFile(focus, JSON.stringify({ items: [{ fingerprint, decision: "defer" }] }), "utf8");
    } else {
      await writeFile(ledger, JSON.stringify(closeLedger("draft_gate", HEAD, [unjudgedLedger ? bare : deferred], { overallVerdict: "clean" })), "utf8");
    }
    const findingsJson = path.join(root, "findings.json");
    await writeFile(findingsJson, JSON.stringify([{ angle: "perf", findings: [deferred] }]), "utf8");
    const calls = [];
    const nodes = [gateThread("T-e2e", 701, deferred, reject ? "reject" : "defer")];
    const closeChild = makeCloseRunChild(nodes, calls, "draft_gate");
    let verdictPosted = false;
    const prJson = JSON.stringify({ number: PR, state: "OPEN", isDraft: true, headRefOid: HEAD, body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n";
    // The post's own gh reads are answered here; every other call (threads, replies, resolves) goes to the stateful close stub.
    const runChild = useGhBridge(async (cmd, args = [], env, stdin = "") => {
      const a = args.join(" ");
      if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
      if (a.includes("/actions/runs?head_sha=")) return { code: 0, stdout: '[{"workflow_runs":[]}]', stderr: "" };
      if (a.includes(`pulls/${PR}/reviews`) && a.includes("-X POST")) {
        verdictPosted = true;
        return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
      }
      if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
      // No verdict comment exists until the post lands, so the post creates one; the close then reads it.
      if (a.includes(`issues/${PR}/comments`) && (!verdictPosted || !a.includes("--slurp"))) return { code: 0, stdout: "[]\n", stderr: "" };
      if (a.includes(`pulls/${PR}/files`)) return { code: 0, stdout: "[]\n", stderr: "" };
      if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state") && !a.includes("statusCheckRollup")) return { code: 0, stdout: JSON.stringify({ headRefOid: HEAD }) + "\n", stderr: "" };
      if (a.includes("--json") && a.includes("files") && !a.includes("statusCheckRollup")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
      if (a.includes("--json") && a.includes("statusCheckRollup")) return { code: 0, stdout: prJson, stderr: "" };
      return closeChild(cmd, args, env, stdin);
    });
    const args = [
      "--repo", REPO, "--pr", String(PR), "--gate", "draft_gate", "--head-sha", HEAD,
      "--findings-summary", "e2e close", "--findings-ledger", ledger,
      ...(unjudgedLedger ? ["--findings-json", findingsJson] : []),
      ...(inline ? ["--operator-focus-file", focus] : []),
      "--next-action", "mark ready for review", "--inline-reason", "e2e close", "--verdict", "clean",
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
    ];
    const out = await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: root, runChild });
    assert.equal(out.ok, true);
    assert.equal(verdictPosted, true);
    assert.equal(out.closeError, undefined);
    assert.equal(inline ? out.deferredThreadsResolved : out.gateClose[reject ? "rejectClosed" : "deferredResolved"], 1);
    assert.equal(resolvesOf(calls).length, 1);
    assert.match(resolvesOf(calls)[0].a, /threadId=T-e2e/);
    if (reject) assert.match(repliesOf(calls).find((c) => c.a.includes("comments/701/")).stdin, /Examined on merits:[\s\S]*The template already covers it\./);
  } finally {
    if (originalPath !== undefined) process.env.PATH = originalPath;
    else delete process.env.PATH;
    await rm(gitStubDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

test("3572: upsertCheckpointVerdict posts a clean draft_gate verdict and closes the deferred gate thread in the same call", () => runE2eCleanPostClose({ unjudgedLedger: false }));

test("3572: an unjudged ledger plus a judge-enriched --findings-json closes the deferred gate thread from the merged evidence", () => runE2eCleanPostClose({ unjudgedLedger: true }));

test("3952: an unjudged ledger plus a --findings-json reject closes the rejected gate thread with the judge rationale in the reply", () => runE2eCleanPostClose({ unjudgedLedger: true, reject: true }));

test("a focus defer on the fingerprint of a written inline clean log resolves that gate thread on the clean post", () => runE2eCleanPostClose({ inline: true }));

test("3652: a relative --operator-focus-file resolves once against cwd for every reader", async () => {
  const options = { operatorFocusFile: "focus.json", repo: REPO, pr: PR, gate: "pre_approval_gate" };
  // The refusal for a non-draft gate runs after the path is resolved, so the mutated option shows the one resolution.
  await withTempDir(async (coordinationSnapshotRoot) => {
    await upsertCheckpointVerdict(options, { env: runIdFreeEnv(), ghCommand: "gh", coordinationSnapshotRoot, runChild: async () => ({ code: 1, stdout: "", stderr: "" }) }).catch(() => {});
  });
  assert.equal(options.operatorFocusFile, path.resolve("focus.json"));
});
