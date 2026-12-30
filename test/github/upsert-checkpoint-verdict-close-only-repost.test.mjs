import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { DEFAULT_TEST_PR_BODY, runIdFreeEnv, useGhBridge } from "../_helpers.mjs";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-surface.mts";
import { parseUpsertCheckpointVerdictCliArgs, renderGateReviewCommentBody, upsertCheckpointVerdict } from "../../scripts/github/upsert-checkpoint-verdict.mts";

// Issue 3868: a same-head clean repost is the close-only step for open defer, reject, evidence-only and pr_body gate threads.
const REPO = "owner/repo";
const PR = 17;
const HEAD = "abc1234000000000000000000000000000000000";
const OTHER_HEAD = "def5678000000000000000000000000000000000";

const threadNode = (id, commentId, finding, judge) => {
  const fp = fingerprintFinding(finding);
  return {
    id,
    isResolved: false,
    isOutdated: false,
    path: "a.mjs",
    line: 1,
    comments: { nodes: [{ id: `gid-${commentId}`, databaseId: commentId, body: `${buildFindingMarker({ fp, severity: finding.severity, angle: finding.angle, round: 1 })}\n**${finding.severity}** (\`${finding.angle}\`): ${finding.summary} — judge: ${judge}`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] },
  };
};

const deferred = { severity: "medium", angle: "perf", summary: "n+1 query", judgeDisposition: "defer", judgeRationale: "later", followUpDraft: { title: "t", body: "b" } };
const open = { severity: "medium", angle: "correctness", summary: "unchecked input", judgeDisposition: "act", judgeRationale: "fix it", remedyKind: "code" };

// Runs the real entry point against a stubbed gh. `markers` lists the gates whose clean verdict comment sits at HEAD.
async function repost({ gate, draft, markers, ledgerGate = gate, ledgerHead = HEAD, verdict = "clean", findings = [deferred, open], ledgerVerdict = findings.some((f) => f.judgeDisposition === "act") ? "findings_present" : "clean", ledgerBody, omitLedger = false, shippedConfig = false, ledgerMode = "fanout_fanin", labels = [], threads, hook } ) {
  const gitStubDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-repost-gitstub-"));
  const root = await mkdtemp(path.join(os.tmpdir(), "dev-loops-repost-repo-"));
  const originalPath = process.env.PATH;
  try {
    await writeFile(path.join(gitStubDir, "git"), "#!/bin/sh\n[ \"$1\" = cat-file ] && exit 1\nexit 0\n", "utf8");
    await chmod(path.join(gitStubDir, "git"), 0o755);
    process.env.PATH = [gitStubDir, originalPath ?? ""].filter(Boolean).join(path.delimiter);
    const real = await readFile(path.resolve(".devloops"), "utf8");
    const noFanout = real.replace("requireFanoutEvidence: true", "requireFanoutEvidence: false");
    await writeFile(path.join(root, ".devloops"), shippedConfig ? real : noFanout.replace("\n  draft:\n", "\n  draft:\n    maxReviewRounds: 0\n"), "utf8");
    // The shipped config requires the durable ledger at its canonical path.
    const ledger = shippedConfig ? path.join(root, "tmp", "gate-findings", "owner-repo", `pr-${PR}`, `${gate}-${HEAD}.json`) : path.join(root, "ledger.json");
    if (shippedConfig) {
      await mkdir(path.dirname(ledger), { recursive: true });
      const validation = path.join(root, "tmp", "gate-context", "owner-repo", `pr-${PR}`, `${gate}-${HEAD}.validation.json`);
      await mkdir(path.dirname(validation), { recursive: true });
      await writeFile(validation, JSON.stringify({ headSha: HEAD, status: "passed", allPassed: true }), "utf8");
    }
    await writeFile(ledger, ledgerBody ?? JSON.stringify({ repo: REPO, pr: PR, gate: ledgerGate, headSha: ledgerHead, verdict: ledgerVerdict, overallVerdict: ledgerVerdict, executionMode: ledgerMode, provenance: { distinctReviewers: 4, perAngle: ["pr-description", "holistic", "kiss", "yagni"].map((angle) => ({ angle, reviewer: `r-${angle}` })) }, loggedAt: "2026-12-07T00:00:00.000Z", findings }), "utf8");
    const nodes = threads ?? [threadNode("T-def", 801, deferred, "defer"), threadNode("T-open", 802, open, "act")];
    const comments = markers.map((g) => ({ id: g === "draft_gate" ? 1 : 2, body: renderGateReviewCommentBody({ gate: g, headSha: HEAD, verdict: "clean", findingsSummary: "no issues found", nextAction: "proceed" }), author_association: "MEMBER", user: { login: "maintainer", type: "User" } }));
    const calls = [];
    const prJson = JSON.stringify({ number: PR, state: "OPEN", isDraft: draft, headRefOid: HEAD, body: DEFAULT_TEST_PR_BODY, closingIssuesReferences: [], reviews: [], statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }] }) + "\n";
    const runChild = async (cmd, args = [], _env, stdin = "") => {
      const a = args.join(" ");
      calls.push(a);
      const hooked = hook?.(a, String(stdin ?? ""));
      if (hooked) return hooked;
      if (cmd === "git") return { code: 0, stdout: "", stderr: "" };
      if (a.includes("api user")) return { code: 0, stdout: '{"login":"gate-bot"}\n', stderr: "" };
      if (a.includes("resolveReviewThread")) {
        const id = args.find((arg) => arg.startsWith("threadId=")).slice("threadId=".length);
        nodes.find((n) => n.id === id).isResolved = true;
        return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id, isResolved: true } } } }) + "\n", stderr: "" };
      }
      const commentId = a.match(/pulls\/comments\/(\d+)/)?.[1];
      if (commentId && !a.includes("/replies")) return { code: 0, stdout: `${JSON.stringify({ id: Number(commentId), body: nodes.find((n) => String(n.comments.nodes[0].databaseId) === commentId).comments.nodes[0].body })}\n`, stderr: "" };
      if (a.includes("graphql")) return { code: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } }) + "\n", stderr: "" };
      if (a.includes("/replies")) return { code: 0, stdout: '{"id":9001,"html_url":"https://github.com/owner/repo/pull/17#discussion_r9001"}\n', stderr: "" };
      if (/-X (POST|PATCH)/.test(a) && a.includes("issues/") && !a.includes("/replies") && !a.includes("issues/9500")) return { code: 0, stdout: '{"id":7,"html_url":"https://github.com/owner/repo/pull/17#issuecomment-7"}\n', stderr: "" };
      if (a.includes(`pulls/${PR}/reviews`) && a.includes("-X POST")) return { code: 0, stdout: '{"id":101,"html_url":"https://github.com/owner/repo/pull/17#pullrequestreview-101"}\n', stderr: "" };
      if (a.includes("requested_reviewers")) return { code: 0, stdout: '{"users":[],"teams":[]}\n', stderr: "" };
      if (a.includes("--slurp") && a.includes(`issues/${PR}/comments`)) return { code: 0, stdout: `${JSON.stringify(comments)}\n`, stderr: "" };
      if (a.includes("--slurp")) return { code: 0, stdout: "[]\n", stderr: "" };
      if (a.includes(`issues/${PR}/comments`)) return { code: 0, stdout: "[]\n", stderr: "" };
      if (a.includes(`pulls/${PR}/files`)) return { code: 0, stdout: "[]\n", stderr: "" };
      if (a.includes("--json") && a.includes("headRefOid") && !a.includes("state") && !a.includes("statusCheckRollup")) return { code: 0, stdout: JSON.stringify({ headRefOid: HEAD }) + "\n", stderr: "" };
      if (a.includes("--json") && a.includes("files") && !a.includes("statusCheckRollup")) return { code: 0, stdout: "src/db.mjs\n", stderr: "" };
      if (a.includes("--json") && a.includes("statusCheckRollup")) return { code: 0, stdout: prJson, stderr: "" };
      if (a.includes("baseRefOid,labels")) return { code: 0, stdout: `${JSON.stringify({ baseRefOid: OTHER_HEAD, labels: labels.map((name) => ({ name })) })}\n`, stderr: "" };
      // The target resolves through the lone Refs slice line (the PR no longer closes the issue, ADR 3892).
      if (a.includes("pr view")) return { code: 0, stdout: `${JSON.stringify({ closingIssuesReferences: [], body: "Refs #9500 [slice: s1]" })}\n`, stderr: "" };
      if (a.includes("issue comment")) return { code: 0, stdout: "https://github.com/owner/repo/issues/9500#issuecomment-1\n", stderr: "" };
      return { code: 0, stdout: "{}\n", stderr: "" };
    };
    const args = [
      "--repo", REPO, "--pr", String(PR), "--gate", gate, "--head-sha", HEAD,
      "--findings-summary", "same-head repost", ...(omitLedger ? [] : ["--findings-ledger", ledger]),
      "--next-action", "proceed", "--inline-reason", "same-head repost", "--verdict", verdict,
      "--findings-severity-counts", JSON.stringify({ high: 0, medium: 1, low: 0, question: 0, nit: 0 }),
    ];
    useGhBridge(runChild);
    const run = await upsertCheckpointVerdict(parseUpsertCheckpointVerdictCliArgs(args), { env: runIdFreeEnv({ DEVLOOPS_RUN_ID: "" }), ghCommand: "gh", repoRoot: root, runChild }).then((out) => ({ out }), (error) => ({ error }));
    return { ...run, calls, nodes };
  } finally {
    if (originalPath !== undefined) process.env.PATH = originalPath;
    else delete process.env.PATH;
    await rm(gitStubDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

const reviewWrites = (calls) => calls.filter((a) => a.includes(`pulls/${PR}/reviews`) && /-X (POST|PUT|PATCH)/.test(a));

test("3868: the same-head clean pre_approval_gate repost where gate entry is forbidden posts no review and closes the deferred thread only", async () => {
  const { out, error, calls, nodes } = await repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"] });
  assert.equal(error, undefined, error?.message);
  assert.equal(out.ok, true);
  assert.equal(out.action, "noop");
  assert.equal(out.executionMode, "fanout_fanin");
  assert.equal(out.headSha, HEAD);
  assert.equal(reviewWrites(calls).length, 0);
  assert.equal(out.closeError, undefined);
  assert.equal(out.gateClose.deferredResolved, 1, JSON.stringify(out.gateClose));
  assert.equal(nodes.find((n) => n.id === "T-def").isResolved, true);
  assert.equal(nodes.find((n) => n.id === "T-open").isResolved, false);
});

test("3868: the pre_approval_gate repost keeps the gate-entry refusal for another head, another gate, a marker that is not clean and a verdict that is not clean", async () => {
  const cases = [
    ["a ledger for another head", { ledgerHead: OTHER_HEAD }],
    ["a ledger for another gate", { ledgerGate: "draft_gate" }],
    ["no clean current-head pre_approval_gate marker", { markers: ["draft_gate"] }],
    ["a verdict that is not clean", { verdict: "findings_present" }],
  ];
  for (const [name, overrides] of cases) {
    const { out, error, calls } = await repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"], ...overrides });
    assert.equal(out, undefined, name);
    assert.match(error?.message ?? "", /Cannot enter pre_approval_gate/, name);
    assert.equal(reviewWrites(calls).length, 0, name);
  }
});

test("3868: the close-only refusal carries the ledger reason for a malformed ledger and a missing ledger", async () => {
  const malformed = await repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"], ledgerBody: "{not json" });
  assert.equal(malformed.out, undefined);
  assert.match(malformed.error?.message ?? "", /Cannot enter pre_approval_gate.*close-only repost refused: .+/);
  const noLedger = await repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"], omitLedger: true });
  assert.equal(noLedger.out, undefined);
  assert.match(noLedger.error?.message ?? "", /Cannot enter pre_approval_gate.*close-only repost refused: no --findings-ledger was given/);
});

// A judged round whose fan-in severity verdict is findings_present (a judge-rejected high) still has a clean marker at this head, so the repost closes.
test("3868: the same-head clean pre_approval_gate repost closes a judged round whose ledger verdict is findings_present", async () => {
  const rejectedHigh = { severity: "high", angle: "security", summary: "not reproducible", judgeDisposition: "reject", judgeRationale: "does not reproduce" };
  const { out, error, calls, nodes } = await repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"], findings: [rejectedHigh, deferred], ledgerVerdict: "findings_present" });
  assert.equal(error, undefined, error?.message);
  assert.equal(out.action, "noop");
  assert.equal(reviewWrites(calls).length, 0);
  assert.equal(out.gateClose.deferredResolved, 1, JSON.stringify(out.gateClose));
  assert.equal(nodes.find((n) => n.id === "T-def").isResolved, true);
});

// The shipped config keeps the round cap and fan-out enforcement on.
test("3868: the same-head clean draft_gate repost on a draft PR is not refused under the shipped config and closes the deferred thread at the same head", async () => {
  const { out, error, nodes } = await repost({ gate: "draft_gate", draft: true, markers: ["draft_gate"], findings: [deferred], shippedConfig: true });
  assert.equal(error, undefined, error?.message);
  assert.equal(out.ok, true);
  assert.equal(out.action, "updated");
  assert.equal(out.headSha, HEAD);
  assert.equal(out.closeError, undefined);
  assert.equal(out.gateClose.deferredResolved, 1);
  assert.equal(nodes.find((n) => n.id === "T-def").isResolved, true);
});

const fullLabelRepost = (ledgerMode) => repost({ gate: "pre_approval_gate", draft: false, markers: ["draft_gate", "pre_approval_gate"], findings: [deferred], shippedConfig: true, labels: ["gate:full"], ledgerMode });

test("4216: under gate:full a fan-out ledger over an inline pre_approval_gate marker gets the gate-entry refusal, not the close-only noop", async () => {
  const { out, error, calls, nodes } = await fullLabelRepost("fanout_fanin");
  assert.equal(out, undefined);
  assert.match(error?.message ?? "", /Cannot enter pre_approval_gate.*close-only repost refused: the full-review verdict is not posted yet; post it after the block named above clears/);
  assert.equal(reviewWrites(calls).length, 0);
  assert.equal(nodes.find((n) => n.id === "T-def").isResolved, false);
});

test("a post that stops after its first write is completed by the next call at the same head, and no text is posted twice", async () => {
  // The fake GitHub keeps what each write posts, so the second call reads the state that the first one left.
  const threads = [threadNode("T-def", 801, deferred, "defer")];
  const reviews = [];
  const issueComments = [];
  const writes = [];
  let stopAfterFirstWrite = true;
  const ok = (value) => ({ code: 0, stdout: `${typeof value === "string" ? value : JSON.stringify(value)}\n`, stderr: "" });
  const hook = (a, stdin) => {
    const kind = a.includes("resolveReviewThread") ? "resolve"
      : a.includes("/replies") ? "reply"
      : a.startsWith("issue comment") ? "deferral comment"
      : /-X (POST|PUT)/.test(a) && a.includes(`pulls/${PR}/reviews`) ? `review ${/-X (\w+)/.exec(a)[1]}`
      : null;
    if (kind === null) {
      if (a.includes("--slurp") && a.includes(`pulls/${PR}/reviews`)) return ok([reviews]);
      if (a.includes("--slurp") && a.includes("issues/9500/comments")) return ok([issueComments]);
      return null;
    }
    if (stopAfterFirstWrite && writes.length > 0) return { code: 1, stdout: "", stderr: "crash" };
    const text = kind === "resolve" ? "" : JSON.parse(stdin || "{}").body ?? a;
    writes.push({ kind, text });
    if (kind === "resolve") return null;
    if (kind === "review POST") reviews.push({ id: 101, state: "COMMENTED", body: text, commit_id: HEAD, submitted_at: "2026-12-08T00:00:00.000Z", user: { login: "gate-bot", type: "User" }, author_association: "MEMBER" });
    if (kind === "deferral comment") issueComments.push({ id: 7, body: text, user: { login: "gate-bot", type: "User" }, author_association: "MEMBER" });
    return kind === "reply" ? ok({ id: 9001, html_url: "https://github.com/owner/repo/pull/17#discussion_r9001" })
      : kind === "deferral comment" ? ok("https://github.com/owner/repo/issues/9500#issuecomment-1")
      : ok({ id: 101, html_url: "https://github.com/owner/repo/pull/17#pullrequestreview-101" });
  };
  const call = () => repost({ gate: "draft_gate", draft: true, markers: [], findings: [deferred], shippedConfig: true, threads, hook });

  const first = await call();
  assert.deepEqual(writes.map((w) => w.kind), ["review POST"], first.error?.message);
  assert.equal(threads[0].isResolved, false);

  stopAfterFirstWrite = false;
  const second = await call();
  assert.equal(second.error, undefined, second.error?.message);
  assert.deepEqual(writes.map((w) => w.kind), ["review POST", "deferral comment", "reply", "resolve"]);
  assert.equal(threads[0].isResolved, true);
  const posted = writes.filter((w) => w.kind !== "resolve").map((w) => w.text);
  assert.equal(new Set(posted).size, posted.length);
});

test("4216: under gate:full an inline ledger over an inline pre_approval_gate marker keeps the close-only noop", async () => {
  const { out, error } = await fullLabelRepost("inline_single_agent");
  assert.equal(error, undefined, error?.message);
  assert.equal(out.action, "noop");
  assert.equal(out.executionMode, "inline_single_agent");
});
