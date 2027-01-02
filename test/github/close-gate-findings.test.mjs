import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { initGitFixture, makeGhMock, mergeBaseBranch, rewrittenCommit, runGitFixture, runIdFreeEnv, runNode, trustCommentFixtures, useGhBridge, writeGhStub } from "../_helpers.mjs";

import {
  buildMeritRationale,
  closeGateFindings,
  parseCloseGateFindingsCliArgs,
} from "../../scripts/github/close-gate-findings.mts";
import { shellQuote } from "../../scripts/_cli-primitives.mts";
import { buildFindingMarker, fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { renderInlineCommentBody } from "../../scripts/github/_finding-rendering.mts";
import { buildDeferredFindingsComment } from "../../scripts/github/_finding-markers.mts";
import { releaseClosingRefs } from "../../scripts/loop/_slice-linkage.mts";
import { writeFixerDelivery } from "../_fixer-delivery.mjs";
import { buildGateArtifactPath, buildGateEmitPlanPath, buildPreApprovalVerificationPath, prBodyReadSuffix } from "../../scripts/github/_gate-artifact-paths.mts";
import { readSealed, writeSealed } from "../../scripts/github/_gate-artifact-seal.mts";
import { buildGateBriefingPrefixPath, buildGateBriefingVolatilePath, buildGateContextPath } from "../../scripts/github/_gate-artifact-paths.mts";
import { prBodySha256 } from "../../scripts/github/_gate-context-reader.mts";
import { main as emitFanoutDispatchMain } from "../../scripts/github/emit-fanout-dispatch.mts";
import { renderGateReviewCommentBody } from "../../scripts/github/upsert-checkpoint-verdict.mts";
import { loadDevLoopConfig, resolveTrackerProvider } from "@dev-loops/core/config";

// #1592: several fixtures below deliberately keep pre-rename severity
// spellings ("must-fix"/"worth-fixing-now"/"nice-to-have") as INPUT — this is
// intentional backward-compat coverage (normalizeSeverity normalizes them on
// read), not stale fixture drift; do not mass-rewrite them to the canonical
// spelling.
const SCRIPT_PATH = path.join(process.cwd(), "scripts/github/close-gate-findings.mts");
const REPO = "owner/repo";
const PR = 42;
// A deferral comment from this PR: marker and source line, then the given bullets.
const deferralFromPr = (bullets) => `${buildDeferredFindingsComment({ repo: REPO, pr: PR, entries: [] })}\n${bullets}`;
const HEAD_SHA = "abc123def4560000000000000000000000000000";

// The `gh api user` login closeGateFindings resolves once and uses as the sole
// trust boundary for gate-authored provenance (selectDispositionTargets' author
// check). Every thread fixture defaults to it; a test proving FOREIGN authorship
// is rejected passes an explicit, different author instead.
const AUTHENTICATED_LOGIN = "gate-bot";

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function userEntry({ login = AUTHENTICATED_LOGIN } = {}) {
  return { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login })}\n` };
}

function makeLedger(overrides = {}) {
  return {
    repo: REPO,
    pr: PR,
    gate: "pre_approval_gate",
    headSha: HEAD_SHA,
    verdict: "findings_present",
    loggedAt: "2026-08-03T00:00:00.000Z",
    findings: [],
    ...overrides,
  };
}

async function withLedgerFile(ledger, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-ledger-"));
  try {
    const ledgerPath = path.join(tmpDir, "ledger.json");
    await writeFile(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");
    return await fn(ledgerPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function withGhStub(entries, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-gh-"));
  try {
    const { runChild } = makeGhMock(entries);
    return await fn({ env: runIdFreeEnv(), ghCommand: "gh", runChild, repoRoot: tmpDir });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function withCliGhStub(entries, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-gh-cli-"));
  try {
    const { env } = await writeGhStub(tmpDir, entries);
    return await fn({ env, repoRoot: tmpDir });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function threadsGraphqlResponse(nodes) {
  return `${JSON.stringify({
    data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } },
  })}\n`;
}

// `replies` (default []) models comments AFTER the thread's own first
// (marker) comment — captureParsedReviewThreads' full-comments walk (the
// reject-close answer-reply detection) sees these; the LISTING walk
// (fetchAllReviewThreads, comments(first: 1)) only ever reads index 0, so
// adding replies here never changes existing listing-only fixtures.
function threadNode({ id, isResolved = false, path: filePath = null, line = null, commentId, body, author = AUTHENTICATED_LOGIN, replies = [] }) {
  return {
    id,
    isResolved,
    isOutdated: false,
    path: filePath,
    line,
    comments: {
      nodes: [
        { id: `gid-${commentId}`, databaseId: commentId, body, authorAssociation: "OWNER", author: { login: author, __typename: "User" } },
        ...replies.map((r, i) => ({
          id: `gid-${commentId}-reply-${i}`,
          databaseId: r.commentId ?? `${commentId}-reply-${i}`,
          body: r.body,
          authorAssociation: "OWNER", author: { login: r.author ?? "operator", __typename: "User" },
        })),
      ],
    },
  };
}

// Rendered through the real producer (upsert-checkpoint-verdict.mjs's
// renderGateReviewCommentBody) rather than restating its header literal, so
// this fixture can never drift from what round source (A)'s
// matchGateReviewCommentHeader/reviewed-head-SHA parsing actually recognizes.
function verdictBody(gate, headSha = HEAD_SHA) {
  return renderGateReviewCommentBody({
    gate,
    headSha,
    verdict: "clean",
    findingsSummary: "no issues found",
    nextAction: "proceed",
  });
}

// A distinct-but-valid 40-hex "reviewed head sha" for round-history fixtures.
// Round source (A) counts DISTINCT reviewed-head SHAs UNIONED with the ledger's
// own head, so N completed rounds are modelled by N-1 older heads plus the
// ledger head — the way production data (a new head per fix round) actually is.
function nthHeadSha(n) {
  return `${HEAD_SHA.slice(0, -2)}${String(n).padStart(2, "0")}`;
}

// N completed rounds' verdict surfaces for `gate`: N-1 older heads plus this
// round's own head (already posted by upsert-checkpoint-verdict.mjs).
function roundHistory(gate, rounds) {
  const bodies = [];
  for (let n = 1; n < rounds; n += 1) bodies.push(verdictBody(gate, nthHeadSha(n)));
  bodies.push(verdictBody(gate, HEAD_SHA));
  return bodies.map((body, i) => ({ id: 8000 + i, body }));
}

function reviewsEntry(reviews) {
  // Fixtures model SUBMITTED reviews; listPrReviews filters out anything
  // without a real submitted_at (same predicate as normalizePrReviewsPayload).
  const submitted = reviews.map((r) => ({ state: "COMMENTED", submitted_at: "2026-08-03T10:00:00Z", author_association: "MEMBER", user: { login: "maintainer", type: "User" }, ...r }));
  return {
    assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/pulls/${PR}/reviews?per_page=100`],
    stdout: `${JSON.stringify(submitted)}\n`,
  };
}

function threadsEntry(nodes) {
  // "reviewThreads" pins this to a thread-LISTING query (both
  // list-review-threads.mjs's and capture-review-threads.mjs's GraphQL query
  // text contain it): a regression that issues the resolveReviewThread
  // MUTATION here instead of a listing must fail this assertion rather than
  // silently returning the canned listing payload.
  return { assertArgs: ["api", "graphql"], assertArgContains: ["reviewThreads"], stdout: threadsGraphqlResponse(nodes) };
}

function issueCommentsEntry(comments) {
  return {
    assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${PR}/comments?per_page=100`],
    stdout: `${JSON.stringify(comments.map((c) => ({ author_association: "MEMBER", user: { login: "maintainer", type: "User" }, ...c })))}\n`,
  };
}

function postReplyEntry(commentId, { id = 7001 } = {}) {
  return {
    assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/${commentId}/replies`, "--input", "-"],
    stdout: `${JSON.stringify({ id, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r${id}` })}\n`,
  };
}

function resolveThreadEntry(threadId) {
  return {
    assertArgs: ["api", "graphql"],
    // Pins the mutation to THIS thread: the sequential stub position alone
    // previously decided which thread got resolved.
    assertArgContains: ["resolveReviewThread", `threadId=${threadId}`],
    stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } })}\n`,
  };
}

// The defer pass GETs the full review-comment body, then PATCHes the marker
// with disposition=deferred before the reply+resolve.
function getReviewCommentEntry(commentId, body) {
  return {
    assertArgs: ["api", `repos/${REPO}/pulls/comments/${commentId}`],
    stdout: `${JSON.stringify({ id: commentId, body })}\n`,
  };
}

function patchReviewCommentEntry(commentId) {
  return {
    assertArgs: ["api", "-X", "PATCH", `repos/${REPO}/pulls/comments/${commentId}`, "-f"],
    // Pins the stamped body itself: a regression that PATCHes an unstamped or
    // wrongly-stamped marker must fail this, not just the comment id in the path.
    assertArgContains: ["disposition=deferred"],
    stdout: `${JSON.stringify({ id: commentId })}\n`,
  };
}

// The deferral comment target lookup: `gh pr view --json closingIssuesReferences --json body`.
// `closing` lists the PR's closing issue numbers; `body` is the PR body.
function prViewEntry(closing = [], body = "") {
  return {
    assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "closingIssuesReferences", "body"],
    stdout: `${JSON.stringify({ body, closingIssuesReferences: closing.map((number) => ({ number, repository: { name: "repo", owner: { login: "owner" } } })) })}\n`,
  };
}

// The target's existing comments, read for already-listed fingerprints.
function targetCommentsEntry(target, comments = []) {
  return {
    assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${target}/comments?per_page=100`],
    stdout: `${JSON.stringify(trustCommentFixtures(comments))}\n`,
  };
}

// The ONE batched deferral comment: `gh issue comment` prints the new
// comment's URL on stdout.
function appendFollowUpIssueEntry(issueNumber, { contains = [], notContains = [] } = {}) {
  return {
    assertArgs: ["issue", "comment", String(issueNumber), "--repo", REPO],
    assertArgContains: contains,
    assertArgNotContains: notContains,
    stdout: `https://github.com/${REPO}/issues/${issueNumber}#issuecomment-1\n`,
  };
}

// The full deferral comment sequence when the PR has exactly one closing
// reference (`target`): target lookup, listed-fingerprint read, one comment.
// No `gh issue create` fixture exists: any issue-create call overflows the
// sequential stub and fails the run.
function deferralCommentEntries(target, { listed = [], contains = [], notContains = [] } = {}) {
  return [prViewEntry([target]), targetCommentsEntry(target, listed), appendFollowUpIssueEntry(target, { contains, notContains }), ...releaseEntries(target, { listed })];
}

// ADR 3892: after the comment, the reread of the target's comments sees what the run just posted, then the
// release reads the PR body (it already holds its Refs slice line, so nothing is written) and rereads the closing relationship.
function releaseEntries(target, { listed = [], posted = true } = {}) {
  return [
    {
      assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/issues/${target}/comments?per_page=100`],
      stdout: ({ calls }) => {
        const comment = calls.findLast((call) => call.args[0] === "issue" && call.args[1] === "comment");
        const body = comment?.args[comment.args.indexOf("--body") + 1];
        return `${JSON.stringify(trustCommentFixtures([...listed, ...(posted && body ? [{ body }] : [])]))}\n`;
      },
    },
    // ADR 4122: the Non-goals reopen line marks a non-last slice, the only kind the release applies to.
    prViewEntry([target], `## Non-goals\n\n- Reopens #${target} for the next slice.\n\nRefs #${target} [slice: s1]`),
    prViewEntry([]),
  ];
}

// closeGateFindings' fixed gh call order: `api user`, reviews, issue comments,
// then the thread listing + full-body walk that feed the disposition pass.
function roundEntries({ reviews = [], issueComments = [{ id: 1, body: verdictBody("draft_gate") }], threads = [], fullBodyThreads = threads } = {}) {
  return [
    userEntry(),
    reviewsEntry(reviews),
    issueCommentsEntry(issueComments),
    threadsEntry(threads),
    threadsEntry(fullBodyThreads),
  ];
}

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

test("parseCloseGateFindingsCliArgs: --ledger required, --tmp-root optional (default undefined -> main-worktree ledger anchor)", () => {
  const result = parseCloseGateFindingsCliArgs(["--ledger", "/tmp/x.json"]);
  assert.equal(result.ledgerPath, "/tmp/x.json");
  // Undefined (not "tmp") so an omitted --tmp-root reaches the main-worktree
  // ledger anchor in closeGateFindings; an explicit --tmp-root wins.
  assert.equal(result.tmpRoot, undefined);
});

test("parseCloseGateFindingsCliArgs: --tmp-root overrides the default", () => {
  assert.equal(parseCloseGateFindingsCliArgs(["--ledger", "x.json", "--tmp-root", "custom-tmp"]).tmpRoot, "custom-tmp");
});

test("parseCloseGateFindingsCliArgs: --allowed-refs parses to a deduped positive-int id list (default [])", () => {
  assert.deepEqual(parseCloseGateFindingsCliArgs(["--ledger", "x.json"]).allowedRefs, []);
  assert.deepEqual(parseCloseGateFindingsCliArgs(["--ledger", "x.json", "--allowed-refs", "1951, 1951, 42"]).allowedRefs, ["1951", "42"]);
});

test("parseCloseGateFindingsCliArgs: --allowed-refs rejects a non-positive-integer id", () => {
  assert.throws(() => parseCloseGateFindingsCliArgs(["--ledger", "x.json", "--allowed-refs", "abc"]), /--allowed-refs must be a comma-separated list of positive integers/);
});

test("parseCloseGateFindingsCliArgs requires --ledger", () => {
  assert.throws(() => parseCloseGateFindingsCliArgs([]), /Missing required argument: --ledger/);
});

test("parseCloseGateFindingsCliArgs rejects an unknown argument", () => {
  assert.throws(() => parseCloseGateFindingsCliArgs(["--ledger", "x", "--bogus"]), /Unknown argument/);
});

// ---------------------------------------------------------------------------
// Ledger validation (no gh calls)
// ---------------------------------------------------------------------------

test("closeGateFindings rejects a ledger whose repo is not an owner/name slug", async () => {
  await withLedgerFile(makeLedger({ repo: "not-a-slug" }), async (ledgerPath) => {
    await assert.rejects(() => closeGateFindings({ ledgerPath }), /"repo" must be an owner\/name slug/);
  });
});

test("closeGateFindings rejects a short (prefix) headSha", async () => {
  await withLedgerFile(makeLedger({ headSha: "abc1234" }), async (ledgerPath) => {
    await assert.rejects(() => closeGateFindings({ ledgerPath }), /"headSha" must be the full 40- or 64-char hex commit SHA/);
  });
});

test("closeGateFindings rejects an invalid verdict", async () => {
  await withLedgerFile(makeLedger({ verdict: "bogus" }), async (ledgerPath) => {
    await assert.rejects(() => closeGateFindings({ ledgerPath }), /"verdict" must be clean, findings_present, or blocked/);
  });
});

test("closeGateFindings rejects a missing --ledger file", async () => {
  await assert.rejects(() => closeGateFindings({ ledgerPath: "/nonexistent/ledger.json" }), /Cannot read gate findings ledger/);
});

test("closeGateFindings rejects a finding whose files[] entry is blank", async () => {
  const ledger = makeLedger({ findings: [{ severity: "nice-to-have", angle: "naming", summary: "x", files: ["   "] }] });
  await withLedgerFile(ledger, async (ledgerPath) => {
    await assert.rejects(() => closeGateFindings({ ledgerPath }), /findings\[0\]\.files\[0\] must be a non-empty string/);
  });
});

test("closeGateFindings rejects a finding whose files[] entry is not a string", async () => {
  const ledger = makeLedger({ findings: [{ severity: "nice-to-have", angle: "naming", summary: "x", files: [42] }] });
  await withLedgerFile(ledger, async (ledgerPath) => {
    await assert.rejects(() => closeGateFindings({ ledgerPath }), /findings\[0\]\.files\[0\] must be a non-empty string/);
  });
});

// ---------------------------------------------------------------------------
// AC1: this helper posts NOTHING of its own — no review, no summary comment
// ---------------------------------------------------------------------------

test("closeGateFindings posts no review and no comment of its own: a round with findings makes only read calls plus thread disposition", async () => {
  const finding = { severity: "must-fix", angle: "security", summary: "SQL injection", files: ["src/db.mjs"], line: 2 };
  const ledger = makeLedger({ findings: [finding] });

  await withLedgerFile(ledger, (ledgerPath) => withGhStub(
    // Exactly the five read calls: a POST review / issue comment / files fetch
    // would overflow the stub (exit 97) and fail this run.
    roundEntries({ issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.deepEqual(result, {
        ok: true,
        repo: REPO,
        pr: PR,
        gate: "pre_approval_gate",
        headSha: HEAD_SHA,
        round: 1,
        deferredResolved: 0,
        rejectClosed: 0,
        evidenceOnlyClosed: 0,
        prBodyActClosed: 0,
        fixedActClosed: 0,
        unresolvedGateThreadCount: 0,
        foldedFiled: 0,
      });
    },
  ));
});

test("closeGateFindings leaves a thread with an unreadable finding marker open and names the comment and the next command", async () => {
  const body = "<!-- dev-loops:finding aaaaaaaaaaaaaaaa severity=low angle=dry -->\n**Problem:** x";
  await withLedgerFile(makeLedger(), (ledgerPath) => withGhStub(
    // The read calls only: a reply or a resolve would overflow the stub.
    roundEntries({ issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }], threads: [threadNode({ id: "t1", commentId: 501, body })] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const operatorFocusFile = path.join(repoRoot, "my focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: [{ fingerprint: "bbbbbbbbbbbbbbbb", decision: "defer" }] }), "utf8");
      const tmpRoot = path.join(repoRoot, "tmp");
      const result = await closeGateFindings({ ledgerPath, operatorFocusFile, tmpRoot, allowedRefs: [12, 34] }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.deepEqual(result.dispositionFailures.map((f) => f.commentId), [501]);
      assert.match(result.dispositionFailures[0].error, /review comment 501 .*fingerprint aaaaaaaaaaaaaaaa/);
      assert.ok(result.dispositionFailures[0].error.includes(`close-gate-findings.mjs --ledger ${shellQuote(ledgerPath)} --operator-focus-file '${operatorFocusFile}' --tmp-root ${shellQuote(tmpRoot)} --allowed-refs 12,34\``));
      assert.doesNotMatch(result.dispositionFailures[0].error, /write-gate-findings-log/);
    },
  ));
  // Dispositions passed in memory over a file without them: the rerun reads the file, so the recovery writes it first.
  const unjudged = { fingerprint: "bbbbbbbbbbbbbbbb", severity: "low", angle: "dry", summary: "x" };
  await withLedgerFile(makeLedger({ findings: [unjudged] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }], threads: [threadNode({ id: "t1", commentId: 501, body })] }),
    async (gh) => {
      const result = await closeGateFindings({ ledgerPath, findings: [{ ...unjudged, judgeDisposition: "reject" }], tmpRoot: path.join(gh.repoRoot, "tmp") }, gh);
      assert.match(result.dispositionFailures[0].error, /write-gate-findings-log\.mjs --judge-verdict <path>` and pass its output path as `--ledger`, then run `close-gate-findings\.mjs/);
    },
  ));
  // Equal unjudged findings in memory and in the file (an inline round): no judge verdict exists to write.
  await withLedgerFile(makeLedger({ findings: [unjudged] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }], threads: [threadNode({ id: "t1", commentId: 501, body })] }),
    async (gh) => {
      const result = await closeGateFindings({ ledgerPath, findings: [unjudged], tmpRoot: path.join(gh.repoRoot, "tmp") }, gh);
      assert.doesNotMatch(result.dispositionFailures[0].error, /write-gate-findings-log/);
    },
  ));
});

test.each([
  ["only an unreadable finding marker", "<!-- dev-loops:finding aaaaaaaaaaaaaaaa severity=low angle=dry -->\n**Problem:** x"],
  ["a readable and an unreadable finding marker", "<!-- dev-loops:finding bbbbbbbbbbbbbbbb severity=low angle=dry round=1 -->\n<!-- dev-loops:finding aaaaaaaaaaaaaaaa severity=low angle=dry -->\n**Problem:** x"],
])("--verify-pre-approval names a thread with %s", async (_row, body) => {
  const thread = threadNode({ id: "t1", commentId: 501, body });
  const stateEntry = { assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid,isDraft,state,body"], stdout: JSON.stringify({ headRefOid: HEAD_SHA, isDraft: true, state: "OPEN", body: "Reviewed PR" }) };
  await withGhStub(
    [stateEntry, userEntry(), threadsEntry([thread]), threadsEntry([thread])],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const args = ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--tmp-root", path.join(repoRoot, "my tmp")];
      const result = await closeGateFindings(parseCloseGateFindingsCliArgs(args), { env, ghCommand, runChild, repoRoot });
      assert.deepEqual(result.dispositionFailures.map((f) => f.commentId), [501]);
      assert.match(result.dispositionFailures[0].error, /review comment 501 .*close-gate-findings\.mjs --verify-pre-approval --repo /);
      assert.ok(result.dispositionFailures[0].error.includes(` --tmp-root '${path.join(repoRoot, "my tmp")}'\``));
    },
  );
});

// ---------------------------------------------------------------------------
// Round source (A): distinct reviewed heads across both verdict surfaces
// ---------------------------------------------------------------------------

test("round source (A): a findings-review artifact and a deferred-summary comment never count toward the round", async () => {
  // A historical standalone findings review that quotes this gate's name and
  // the current head sha — exactly the shape the LENIENT field parser would
  // match — plus a historical deferred-summary comment doing the same.
  const legacyFindingsReview = [
    "Gate findings — pre_approval_gate round 1 @ abc123d",
    `<!-- dev-loops:gate-findings-review pre_approval_gate ${HEAD_SHA} round=1 -->`,
    "",
    "No out-of-diff findings this round.",
  ].join("\n");
  const legacyDeferredSummary = [
    "<!-- dev-loops:deferred-summary -->",
    "### Deferred gate findings — PR #42",
    "",
    `| worth-fixing-now | pre_approval_gate | quotes head ${HEAD_SHA} | — | 1 | — |`,
  ].join("\n");

  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      issueComments: [
        ...roundHistory("pre_approval_gate", 2),
        { id: 3, body: legacyFindingsReview },
        { id: 4, body: legacyDeferredSummary },
      ],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      // 2 genuine verdict surfaces (distinct reviewed heads) — never 4.
      assert.equal(result.round, 2);
    },
  ));
});

test("round source (A): N genuine verdict surfaces for THIS gate count exactly N, ignoring the other gate's", async () => {
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      issueComments: [...roundHistory("draft_gate", 3), { id: 4, body: verdictBody("pre_approval_gate", nthHeadSha(9)) }],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 3);
    },
  ));
});

test("round source (A): a comment merely QUOTING the verdict header (a blockquoted reply) never counts toward the round", async () => {
  const quotedHeaderReply = `> ${verdictBody("draft_gate").split("\n")[0]}\nAgreed, looks good.`;
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: [{ id: 1, body: verdictBody("draft_gate") }, { id: 2, body: quotedHeaderReply }] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 1);
    },
  ));
});

// The verdict now lives on the PR-REVIEW stream, with the issue-comment stream
// kept as the legacy/back-compat source. Round is the SIZE of the SET of
// distinct reviewed heads across BOTH, so the same head on both counts ONCE — a
// raw per-stream count would inflate the round and end the fix window early.
test("round source (A): the SAME reviewed head's verdict on BOTH the review and issue-comment streams counts ONCE", async () => {
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      reviews: [{ id: 501, body: verdictBody("pre_approval_gate") }],
      issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 1);
    },
  ));
});

test("round source (A): DISTINCT reviewed heads across the review and issue-comment streams count distinctly", async () => {
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      reviews: [{ id: 501, body: verdictBody("pre_approval_gate", HEAD_SHA) }],
      issueComments: [{ id: 1, body: verdictBody("pre_approval_gate", nthHeadSha(1)) }],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 2);
    },
  ));
});

test("round source (A): a PR review merely quoting the verdict header, with no parseable reviewed-head line, does not count", async () => {
  const headerOnlyNoHeadSha = "### Gate review: `pre_approval_gate`\n\nThis PR follows the standard gate-review comment format.";
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      reviews: [{ id: 501, body: headerOnlyNoHeadSha }],
      issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 1);
    },
  ));
});

// ---------------------------------------------------------------------------
// Round sources (B) and (C): cross-checks can only push the round UP
// ---------------------------------------------------------------------------

test("round source (B): a gate-header marker's round wins over a lower verdict-surface count", async () => {
  const priorReview = [
    "### Gate review: `pre_approval_gate`",
    `<!-- dev-loops:gate-findings-review pre_approval_gate ${HEAD_SHA} round=5 -->`,
    "",
    `**Reviewed head SHA:** \`${HEAD_SHA}\``,
  ].join("\n");
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ reviews: [{ id: 600, body: priorReview }], issueComments: [{ id: 1, body: verdictBody("pre_approval_gate") }] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 5);
    },
  ));
});

test("round source (B): the cross-check never mixes gates — a HIGHER round on the OTHER gate's header must never leak in", async () => {
  const draftGateReview = `### Gate review: \`draft_gate\`\n<!-- dev-loops:gate-findings-review draft_gate ${HEAD_SHA} round=9 -->\n\n**Reviewed head SHA:** \`${nthHeadSha(1)}\``;
  const preApprovalReview = `### Gate review: \`pre_approval_gate\`\n<!-- dev-loops:gate-findings-review pre_approval_gate ${HEAD_SHA} round=2 -->\n\n**Reviewed head SHA:** \`${HEAD_SHA}\``;
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      reviews: [{ id: 601, body: draftGateReview }, { id: 602, body: preApprovalReview }],
      issueComments: [],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 2);
    },
  ));
});

test("round source (B): a stranger's round-bearing review and verdict comments never raise the round (ADR 0248)", async () => {
  const forged = `<!-- dev-loops:gate-findings-review draft_gate ${HEAD_SHA} round=3 -->`;
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({
      reviews: [{ id: 700, body: forged, author_association: "NONE", user: { login: "stranger" } }],
      issueComments: [
        { id: 1, body: verdictBody("draft_gate") },
        { id: 2, body: verdictBody("draft_gate", nthHeadSha(1)), author_association: "NONE", user: { login: "stranger" } },
      ],
    }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 1);
    },
  ));
});

test("round source (C): real <gate>-*.json findings-log files under --tmp-root count, ignoring the other gate's and non-.json files", async () => {
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries(),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(path.join(findingsDir, `draft_gate-${HEAD_SHA}.json`), "{}", "utf8");
      await writeFile(path.join(findingsDir, "draft_gate-0000000000000000000000000000000000000000.json"), "{}", "utf8");
      await writeFile(path.join(findingsDir, `pre_approval_gate-${HEAD_SHA}.json`), "{}", "utf8"); // other gate — excluded
      await writeFile(path.join(findingsDir, `draft_gate-${HEAD_SHA}.txt`), "not json", "utf8"); // wrong extension — excluded

      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      // Verdict-surface count is 1; the local fallback (2 real draft_gate-*.json
      // files) pushes the round up to 2.
      assert.equal(result.round, 2);
    },
  ));
});

// ---------------------------------------------------------------------------
// Disposition pass: the round window
// ---------------------------------------------------------------------------

test("buildMeritRationale requires per-finding engagement, not severity-only closure text", () => {
  const body = `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity: "low", angle: "correctness", round: 1 })}\n**low** (\`correctness\`): wrong guidance reaches operators`;
  const rationale = buildMeritRationale({ body, judgeReason: "Out of scope for this PR." });
  assert.match(rationale, /^Examined on merits:/);
  assert.match(rationale, /wrong guidance reaches operators/);
  assert.match(rationale, /scope and acceptance criteria/);
  assert.throws(
    () => buildMeritRationale({ body: "<!-- dev-loops:finding aaaaaaaaaaaaaaaa severity=low angle=correctness round=1 -->", judgeReason: "x" }),
    /finding summary/,
  );
});

test("buildMeritRationale states the judge's reason, else its rationale, never a severity or round text", () => {
  const bodyFor = (severity) =>
    `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity, angle: "correctness", round: 1 })}\n**${severity}** (\`correctness\`): wrong guidance reaches operators`;
  for (const severity of ["medium", "low", "nit"]) {
    assert.match(buildMeritRationale({ body: bodyFor(severity), judgeReason: "Belongs to the follow-up.", judgeRationale: "ignored" }), /; Belongs to the follow-up\.$/);
    assert.match(buildMeritRationale({ body: bodyFor(severity), judgeRationale: "Only the rationale." }), /; Only the rationale\.$/);
    assert.match(buildMeritRationale({ body: bodyFor(severity) }), /the judge recorded no reason text/);
  }
  assert.doesNotMatch(buildMeritRationale({ body: bodyFor("medium"), judgeReason: "r" }), /fix window|cosmetic|filing bar/);
});

test("buildMeritRationale collapses embedded double quotes so the wrapped summary stays legible (#1882)", () => {
  const body = `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity: "low", angle: "correctness", round: 1 })}\n**low** (\`correctness\`): the "foo" bug bites`;
  const rationale = buildMeritRationale({ body, judgeReason: "r" });
  assert.match(rationale, /"the 'foo' bug bites"/);
  assert.doesNotMatch(rationale, /"foo"/);
});

test("buildMeritRationale reads the human-lead line when a later line starts with a parenthesized code span", () => {
  const body = `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity: "medium", angle: "correctness", round: 1 })}\n🟡 **Medium:** the lead summary\n\n**Note** (\`code\`): a later line`;
  const rationale = buildMeritRationale({ body, judgeReason: "r" });
  assert.match(rationale, /"the lead summary"/);
  assert.doesNotMatch(rationale, /a later line/);
});

test("buildMeritRationale keeps code spans in the summary and the judge reason", () => {
  const body = `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity: "low", angle: "correctness", round: 1 })}\n**low** (\`correctness\`): accepts \`approve release v1.2.3\``;
  const rationale = buildMeritRationale({ body, judgeReason: "see `approve release v1.2.3`" });
  assert.match(rationale, /accepts `approve release v1\.2\.3`/);
  assert.match(rationale, /; see `approve release v1\.2\.3`\.$/);
});

// A judge defer is authorized by ledger evidence only (the rendered suffix ends the untrusted summary line), so a deferred fixture carries a ledger finding and uses its real fingerprint.
function deferEvidence(summary, severity = "high") {
  const finding = { severity, angle: "perf", summary, judgeDisposition: "defer", followUpDraft: { title: "t", body: "b" } };
  return { finding, fp: fingerprintFinding(finding) };
}
const WFN = deferEvidence("stale cache not invalidated");
const VLOW = deferEvidence("wrong guidance a conductor executes");
const GOVREF = deferEvidence("mirror the guard fix for #1951 governing issue");
const MEDCFG = deferEvidence("missing schema validation");
const BAD = deferEvidence("malformed target");
const CASING = deferEvidence("casing nit");
const CASING_B = deferEvidence("casing nit B");
const QUOTE = deferEvidence("the fix must stamp disposition=deferred before resolving");
const STALE = deferEvidence("stale cache");
const STALE_A = deferEvidence("stale cache A");
const STALE_C = deferEvidence("stale cache C");
const SHORT = deferEvidence("short body");
const NPLUS1 = deferEvidence("n+1 query");
const LONG = deferEvidence(`${"x".repeat(220)}`);
const wfnBody = (fp = WFN.fp, round = 1, judgeDisposition = "defer", angle = "perf") => `${buildFindingMarker({ fp, severity: "worth-fixing-now", angle, round })}\n**worth-fixing-now** (\`${angle}\`): stale cache not invalidated${judgeDisposition ? ` — judge: ${judgeDisposition}` : ""}`;

function openWfnThread({ commentId, fp = WFN.fp, id = "THREAD_D", author = AUTHENTICATED_LOGIN, judgeDisposition = "defer", angle } = {}) {
  return threadNode({ id, isResolved: false, path: "src/cache.mjs", line: 9, commentId, body: wfnBody(fp, 1, judgeDisposition, angle), author });
}

// AC21: no deferral is stamped from severity or round alone. At round 4, past
// the default medium fix window, an unjudged medium stays open and a judge
// `act` medium stays an open act thread; only a judge `defer` is deferred.
for (const judgeDisposition of [null, "act"]) {
  test(`a round-4 medium thread with judgeDisposition ${judgeDisposition ?? "unjudged"} is never deferred`, async () => {
    const thread = openWfnThread({ commentId: 6002, judgeDisposition });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
      roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.round, 4);
        assert.equal(result.deferredResolved, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
      },
    ));
  });
}

test("a judge-defer thread is replied-to + resolved (round 4 here, though the round never decides)", async () => {
  const thread = openWfnThread({ commentId: 6002 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [WFN.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6002, wfnBody()),
      patchReviewCommentEntry(6002),
      postReplyEntry(6002, { id: 7001 }),
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// #1846: an OPERATOR-VISIBLE low (operatorVisible: true on the finding, ov=1
// on the marker) is unchanged from the pre-#1846 low behavior — it still
// files to the round's ONE batched deferral comment.
test("an unresolved OPERATOR-VISIBLE low thread is replied-to + resolved AND filed to the deferral comment", async () => {
  const visibleLowBody = `${buildFindingMarker({ fp: VLOW.fp, severity: "low", angle: "correctness", round: 1, operatorVisible: true })}\n**low** (\`correctness\`): wrong guidance a conductor executes — judge: defer`;
  const thread = threadNode({ id: "THREAD_VISIBLE_LOW", path: "src/x.mjs", line: 4, commentId: 6210, body: visibleLowBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [VLOW.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6210, visibleLowBody),
      patchReviewCommentEntry(6210),
      postReplyEntry(6210, { id: 7110 }),
      resolveThreadEntry("THREAD_VISIBLE_LOW"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 1);
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// #1882: a fileable target whose SECOND line is malformed (valid marker, so it
// is still selected, but no parseable finding summary) must NOT deadlock the
// batch. buildMeritRationale throws for it, so the disposition pass records it in
// dispositionFailures and skips it BEFORE any GitHub mutation (no follow-up-issue
// append, no marker stamp, no reply) — while the well-formed fileable target in
// the SAME batch is still stamped, replied, and resolved. The malformed target
// stays unresolved (unresolvedGateThreadCount stays non-zero), which keeps the
// gate blocked rather than leaving a stamped-but-unresolved thread that would
// re-throw on every retry. The stub deliberately provides NO get/patch/reply for
// the malformed comment id 9301: a regression that mutates it first would fail.
test("#1882: a malformed fileable target is isolated (no partial stamp) and does not abort the well-formed batch", async () => {
  const okBody = `${buildFindingMarker({ fp: VLOW.fp, severity: "low", angle: "correctness", round: 1, operatorVisible: true })}\n**low** (\`correctness\`): wrong guidance a conductor executes — judge: defer`;
  const badBody = `${buildFindingMarker({ fp: BAD.fp, severity: "low", angle: "correctness", round: 1, operatorVisible: true })}\n**low** · correctness · judge: defer\nthis line carries no parseable finding shape at all`;
  const okThread = threadNode({ id: "THREAD_OK", path: "src/x.mjs", line: 4, commentId: 9300, body: okBody });
  const badThread = threadNode({ id: "THREAD_BAD", path: "src/y.mjs", line: 4, commentId: 9301, body: badBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [VLOW.finding, BAD.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [okThread, badThread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(9300, okBody),
      patchReviewCommentEntry(9300),
      postReplyEntry(9300, { id: 7300 }),
      resolveThreadEntry("THREAD_OK"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1, "the well-formed target still resolves");
      assert.equal(result.unresolvedGateThreadCount, 1, "the malformed target stays unresolved, keeping the gate blocked");
      assert.equal(result.followUpIssueNumber, 9500);
      assert.ok(Array.isArray(result.dispositionFailures), "malformed target is surfaced");
      assert.equal(result.dispositionFailures.length, 1);
      assert.equal(result.dispositionFailures[0].commentId, 9301);
      assert.match(result.dispositionFailures[0].error, /finding summary/);
    },
  ));
});

// #1973: the disposition reply body embeds the finding's own summary
// (buildMeritRationale), so a finding that legitimately cites the PR's own
// governing issue as a bare `#N` trips the comment-id guard when the reply is
// posted. Without --allowed-refs, that bare ref stays fail-closed: the reply is
// refused, the target is recorded in dispositionFailures, and the thread stays
// unresolved (mirroring reply-resolve-review-thread's no-ids rule).
test("#1973: a bare governing-issue ref in a finding summary is fail-closed without --allowed-refs", async () => {
  const govRefBody = `${buildFindingMarker({ fp: GOVREF.fp, severity: "low", angle: "naming", round: 1, operatorVisible: true })}\n**low** (\`naming\`): mirror the guard fix for #1951 governing issue — judge: defer`;
  const thread = threadNode({ id: "THREAD_GOVREF", path: "src/x.mjs", line: 4, commentId: 6270, body: govRefBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [GOVREF.finding] }), (ledgerPath) => withGhStub(
    // No POST/resolve entries: the guard refuses the reply, so the thread stays unresolved.
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6270, govRefBody),
      patchReviewCommentEntry(6270),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures.length, 1);
      assert.equal(result.dispositionFailures[0].commentId, 6270);
      assert.match(result.dispositionFailures[0].error, /comment-id-guard refused/);
    },
  ));
});

// #1973: the FILEABLE reply site (operator-visible low -> follow-up issue) also
// threads --allowed-refs. Same governing-issue ref, but now the disposition
// reply that names the follow-up issue also embeds the finding summary's bare
// ref; --allowed-refs must open the guard for the filed path, so the
// unfiled one, so the stamp+file+reply+resolve completes.
test("#1973: --allowed-refs also opens the guard on the fileable (filed-to-follow-up) reply path", async () => {
  const visibleLowBody = `${buildFindingMarker({ fp: GOVREF.fp, severity: "low", angle: "correctness", round: 1, operatorVisible: true })}\n**low** (\`correctness\`): mirror the guard fix for #1951 governing issue — judge: defer`;
  const thread = threadNode({ id: "THREAD_GOVREF_FILE", path: "src/x.mjs", line: 4, commentId: 6290, body: visibleLowBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [GOVREF.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6290, visibleLowBody),
      patchReviewCommentEntry(6290),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6290/replies`, "--input", "-"],
        assertStdinIncludes: ["#1951"],
        stdout: `${JSON.stringify({ id: 7170, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7170` })}\n`,
      },
      resolveThreadEntry("THREAD_GOVREF_FILE"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath, allowedRefs: ["1951"] }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
      assert.equal(result.followUpIssueNumber, 9500);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

// A MIXED round: a judge-deferred medium and a judge-deferred low are filed in
// ONE deferral comment. An unjudged nit and an unjudged low are never deferred:
// they stay open and never reach the comment, whatever their severity.
test("a mixed round files ONLY the judge-deferred subset into ONE deferral comment", async () => {
  const mediumBody = `${buildFindingMarker({ fp: MEDCFG.fp, severity: "medium", angle: "config-drift", round: 1 })}\n**medium** (\`config-drift\`): missing schema validation — judge: defer`;
  const visibleLowBody = `${buildFindingMarker({ fp: VLOW.fp, severity: "low", angle: "correctness", round: 1, operatorVisible: true })}\n**low** (\`correctness\`): wrong guidance a conductor executes — judge: defer`;
  const nitBody = `${buildFindingMarker({ fp: "cccc0000cccc0000", severity: "nit", angle: "naming", round: 1 })}\n**nit** (\`naming\`): casing nit`;
  const invisibleLowBody = `${buildFindingMarker({ fp: "dddd0000dddd0000", severity: "low", angle: "naming", round: 1 })}\n**low** (\`naming\`): unused local variable`;
  const mediumThread = threadNode({ id: "THREAD_MIX_MED", path: "src/config.mjs", line: 4, commentId: 9101, body: mediumBody });
  const visibleLowThread = threadNode({ id: "THREAD_MIX_VLOW", path: "src/x.mjs", line: 4, commentId: 9102, body: visibleLowBody });
  const nitThread = threadNode({ id: "THREAD_MIX_NIT", path: "src/naming.mjs", line: 4, commentId: 9103, body: nitBody });
  const invisibleLowThread = threadNode({ id: "THREAD_MIX_ILOW", path: "src/naming.mjs", line: 9, commentId: 9104, body: invisibleLowBody });

  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [MEDCFG.finding, VLOW.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({
        issueComments: roundHistory("draft_gate", 4),
        threads: [mediumThread, visibleLowThread, nitThread, invisibleLowThread],
      }),
      ...deferralCommentEntries(9500, { contains: [MEDCFG.fp, VLOW.fp], notContains: ["cccc0000cccc0000", "dddd0000dddd0000"] }),
      getReviewCommentEntry(9101, mediumBody),
      patchReviewCommentEntry(9101),
      postReplyEntry(9101, { id: 9201 }),
      resolveThreadEntry("THREAD_MIX_MED"),
      getReviewCommentEntry(9102, visibleLowBody),
      patchReviewCommentEntry(9102),
      postReplyEntry(9102, { id: 9202 }),
      resolveThreadEntry("THREAD_MIX_VLOW"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 2);
      assert.equal(result.unresolvedGateThreadCount, 2);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// Issue 3723: a question never blocks. A judge-deferred question thread closes through the deferral close like a medium defer;
// a question with no ledger disposition stays open.
test("an unjudged question thread stays open", async () => {
  const questionBody = `${buildFindingMarker({ fp: "aaaaaaaaaaaaaaaa", severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({ id: "THREAD_QUESTION", path: "src/scope.mjs", line: 4, commentId: 6260, body: questionBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 1);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

test("issue 3723: a judge-deferred question thread is defer-closed like a medium defer", async () => {
  const { finding, fp } = deferEvidence("why this approach?", "question");
  const body = `${buildFindingMarker({ fp, severity: "question", angle: "perf", round: 1, operatorVisible: true })}\n**question** (\`perf\`): why this approach? — judge: defer`;
  const thread = threadNode({ id: "THREAD_QUESTION_DEFER", path: "src/scope.mjs", line: 4, commentId: 6261, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6261, body),
      patchReviewCommentEntry(6261),
      postReplyEntry(6261, { id: 7261 }),
      resolveThreadEntry("THREAD_QUESTION_DEFER"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

test("issue 3723: a question marker already stamped disposition=deferred with a ledger defer does not throw the scan", async () => {
  const { finding, fp } = deferEvidence("why this approach?", "question");
  const body = `${buildFindingMarker({ fp, severity: "question", angle: "perf", round: 1, disposition: "deferred", issue: 9500, operatorVisible: true })}\n**question** (\`perf\`): why this approach? — judge: defer`;
  const thread = threadNode({ id: "THREAD_QUESTION_STAMPED", path: "src/scope.mjs", line: 4, commentId: 6262, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6262, body),
      patchReviewCommentEntry(6262),
      postReplyEntry(6262, { id: 7262 }),
      resolveThreadEntry("THREAD_QUESTION_STAMPED"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      // The violation scan accepts a question stamp backed by a ledger defer.
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 1);
    },
  ));
});

// ---------------------------------------------------------------------------
// #2381: reject-close for an ANSWERED, judge-REJECTED question thread
// ---------------------------------------------------------------------------

test("a judge-rejected question thread is reject-closed, citing the judge's rationale (tier 1: current ledger)", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "This was already decided in the linked issue; no new information changes that." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_REJECTED",
    commentId: 6270,
    body: questionBody,
    replies: [{ body: "Here is my answer: see the linked issue's discussion.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6270/replies`, "--input", "-"],
        assertStdinIncludes: ["the judge rejected this question", "already decided in the linked issue"],
        stdout: `${JSON.stringify({ id: 7270, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7270` })}\n`,
      },
      resolveThreadEntry("THREAD_Q_REJECTED"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

test("the reject-close reply ends with exactly one period when the judge rationale already ends in one (issue 3471)", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Decided in the linked issue." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({ id: "THREAD_Q_ONE_PERIOD", commentId: 6271, body: questionBody, replies: [{ body: "Here is my answer.", author: "operator" }] });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6271/replies`, "--input", "-"],
        assertStdinIncludes: ["Decided in the linked issue.\""],
        assertStdinNotIncludes: ["issue.."],
        stdout: `${JSON.stringify({ id: 7271, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7271` })}\n`,
      },
      resolveThreadEntry("THREAD_Q_ONE_PERIOD"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
    },
  ));
});

// #2381: judgeRationale is untrusted free text, same trust boundary as a
// finding's summary/angle (formatDeferredFindingEntry) — a rationale citing a
// bare `#123` must not throw inside replyAndMaybeResolve's own
// guardCommentBodyNoIssuePrIds call (which would otherwise leave the thread
// unresolved and re-deadlock on every rerun). rejectCloseMessage
// neutralizes it (`#123` -> `123`) before sanitizeInline, same as the
// defer-pass reply builders already do.
test("a judge rationale citing a bare #123 is neutralized, not guard-rejected: the thread still reject-closes", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Already discussed and settled in #123; no new information changes that." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_REJECTED_BARE_REF",
    commentId: 6279,
    body: questionBody,
    replies: [{ body: "Here is my answer.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6279/replies`, "--input", "-"],
        assertStdinIncludes: ["Already discussed and settled in 123"],
        assertStdinNotIncludes: ["#123"],
        stdout: `${JSON.stringify({ id: 7279, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7279` })}\n`,
      },
      resolveThreadEntry("THREAD_Q_REJECTED_BARE_REF"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

test("a judge-rejected question with no parseable summary still gets its reply and resolve", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Already decided elsewhere." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\nwhy this approach?`;
  const thread = threadNode({ id: "THREAD_Q_NO_SUMMARY", commentId: 6275, body: questionBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      { ...postReplyEntry(6275, { id: 7275 }), assertStdinIncludes: ["the judge rejected this question"] },
      resolveThreadEntry("THREAD_Q_NO_SUMMARY"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a new-label thread summary is the label line, not a column-0 lead inside a suggestion block", () => {
  const body = "<!-- marker -->\n🟡 **Low:** the real summary\n\n```suggestion\nnit: x\n```";
  const rationale = buildMeritRationale({ body, judgeRationale: "r" });
  assert.match(rationale, /the real summary/);
  assert.doesNotMatch(rationale, /"x"/);
});

test("a judge-rejected human-lead thread is reply-closed with the lead-line summary", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Already decided elsewhere." };
  const body = renderInlineCommentBody(finding, { round: 1, humanLead: true });
  assert.match(body, /^🔵 \*\*Question:\*\* why this approach\?$/mu);
  assert.match(buildMeritRationale({ body, judgeRationale: "r" }), /why this approach/);
  const thread = threadNode({ id: "THREAD_Q_LEAD", commentId: 6272, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      { ...postReplyEntry(6272, { id: 7272 }), assertStdinIncludes: ["the judge rejected this question", "Already decided elsewhere"] },
      resolveThreadEntry("THREAD_Q_LEAD"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

test("a gate act thread the coordinator resolved with a rejected reply counts as resolved and gets no further mutation", async () => {
  const finding = { severity: "high", angle: "scope", summary: "must fix the cache", judgeDisposition: "act", judgeRationale: "Worth fixing." };
  const fp = fingerprintFinding(finding);
  const body = `${buildFindingMarker({ fp, severity: "high", angle: "scope", round: 1 })}\n**high** (\`scope\`): must fix the cache`;
  const thread = threadNode({
    id: "THREAD_ACT_DECLINED",
    isResolved: true,
    commentId: 6275,
    body,
    replies: [{ body: "Not changed: the fixer could not reproduce this.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.unresolvedGateThreadCount, 0);
      assert.equal(result.rejectClosed, 0);
    },
  ));
});

// The reject-close pass's per-candidate failure path (runRejectClosePass,
// mirrors runDispositionPass's own #1973/#1882 fail-closed handling): when
// the reply POST itself fails (a transient gh/API error, not a guard
// refusal), the candidate is recorded in dispositionFailures with severity
// "question" and the thread stays unresolved — not deadlocking the rest of
// the batch, and merged (combinedDispositionFailures) alongside any
// defer-pass failures from the same round.
test("a reject-close reply POST failure is recorded in dispositionFailures (severity question) and the thread stays open", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Already decided elsewhere." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const answeredThread = threadNode({
    id: "THREAD_Q_REPLY_FAILS",
    commentId: 6274,
    body: questionBody,
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [answeredThread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6274/replies`, "--input", "-"],
        stdout: "",
        stderr: "HTTP 500",
        exitCode: 1,
      },
      // No resolveThreadEntry: the POST failure must short-circuit before resolve.
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.ok(Array.isArray(result.dispositionFailures), "the failed candidate is surfaced");
      assert.equal(result.dispositionFailures.length, 1);
      assert.equal(result.dispositionFailures[0].commentId, 6274);
      assert.equal(result.dispositionFailures[0].severity, "question");
      assert.match(result.dispositionFailures[0].error, /gh command failed/);
    },
  ));
});

test("an answered question the judge did NOT reject (act) stays open (only a judge rerun at the current head changes its disposition)", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "act", judgeRationale: "Worth fixing." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 1 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_ACT",
    commentId: 6273,
    body: questionBody,
    replies: [{ body: "Here is my answer.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: judgeDisposition "act" must never reject-close.
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// Tier 3: the current ledger carries no matching finding at all (the judge
// rejected this finding several rounds ago and it is suppressed from
// re-appearing — collectSuppressedFingerprints) AND no local prior-round
// ledger file exists (a fresh worktree/clone) — the pass falls back to the
// ` — judge: reject` suffix already rendered on the thread's own posted
// comment, with a generic (non-ledger) rationale in the closing reply.
// The bodies are literals, so the earlier layout stays covered when the builder changes.
for (const [layout, questionBody] of [
  ["an earlier commit's comment", "<!-- dev-loops:finding d381d381d381d381 severity=question angle=scope round=1 -->\n**question** (`scope`): why this approach? — judge: reject"],
  ["the judge marker alone", "<!-- dev-loops:finding d381d381d381d381 severity=question angle=scope round=1 --><!-- dev-loops:judge reject -->\n**question** (`scope`): why this approach?"],
]) {
  test(`a judge-rejected question with NO ledger match anywhere is still reject-closed from ${layout} (tier 3)`, async () => {
    const thread = threadNode({
      id: "THREAD_Q_RENDERED",
      commentId: 6274,
      body: questionBody,
      replies: [{ body: "Answered: see the PR description.", author: "operator" }],
    });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
      [
        ...roundEntries({ threads: [thread] }),
        {
          assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6274/replies`, "--input", "-"],
          assertStdinIncludes: ["no rationale text is recorded"],
          stdout: `${JSON.stringify({ id: 7274, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7274` })}\n`,
        },
        resolveThreadEntry("THREAD_Q_RENDERED"),
      ],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.rejectClosed, 1);
        assert.equal(result.unresolvedGateThreadCount, 0);
      },
    ));
  });
}

// Tier 2: absent from the current ledger, but a PRIOR round's local
// findings-log ledger file (same repo/pr/gate) still carries the finding's
// judgeDisposition + judgeRationale — resolveJudgeRejection finds it there
// before ever falling back to the rendered-suffix tier.
test("a judge-rejected question found only in a PRIOR local ledger is reject-closed, citing that ledger's rationale (tier 2)", async () => {
  const finding = { severity: "question", angle: "scope", summary: "why did we pick approach X?", judgeDisposition: "reject", judgeRationale: "Approach X was already justified in the linked issue." };
  const fp = fingerprintFinding(finding);
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why did we pick approach X?`;
  const thread = threadNode({
    id: "THREAD_Q_PRIOR_LEDGER",
    commentId: 6275,
    body: questionBody,
    replies: [{ body: "Answered: approach X is faster.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6275/replies`, "--input", "-"],
        assertStdinIncludes: ["Approach X was already justified in the linked issue"],
        stdout: `${JSON.stringify({ id: 7275, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7275` })}\n`,
      },
      resolveThreadEntry("THREAD_Q_PRIOR_LEDGER"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-08-03T00:00:00.000Z", findings: [finding] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

// ADR 0088 tier ordering: the CURRENT ledger's own finding (tier 1) always
// wins over a PRIOR local ledger for the same fingerprint (tier 2) —
// resolveJudgeRejection never even calls findJudgeDispositionForFingerprint
// when a current match exists, so a stale local ledger can never override
// the round's own judge verdict.
test("tier 1 (current ledger) wins over a disagreeing tier 2 (prior local ledger): current act blocks reject-close", async () => {
  const currentFinding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "act", judgeRationale: "Worth fixing after all." };
  const priorFinding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Stale prior-round rejection." };
  const fp = fingerprintFinding(currentFinding);
  assert.equal(fp, fingerprintFinding(priorFinding)); // same summary → same fingerprint, by construction
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_TIER1_WINS",
    commentId: 6276,
    body: questionBody,
    replies: [{ body: "Answering now.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [currentFinding] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: tier 1's "act" must win and skip reject-close.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-08-03T00:00:00.000Z", findings: [priorFinding] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// #2381: two CURRENT-ledger findings sharing one fingerprint (fingerprintFinding
// hashes only files[0] + the normalized summary — the ledger itself is never
// deduped by fingerprint) with DISAGREEING judge dispositions must STOP tier 1,
// never pick whichever comes first in ledger array order (that would fail open
// on ng:0 and depend on array order). This mirrors tier 2's own `{ ambiguous:
// true }` stop for the identical shape of disagreement. No reply/resolve gh
// call is stubbed, so a regression that reject-closes here overflows the stub
// and fails the test.
test("#2381: two current-ledger findings sharing a fingerprint with disagreeing judge dispositions is ambiguous — tier 1 stops, the thread stays open", async () => {
  const rejectedFinding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Already decided elsewhere." };
  const actedFinding = { severity: "question", angle: "naming", summary: "why this approach?", judgeDisposition: "act", judgeRationale: "Worth fixing after all." };
  const fp = fingerprintFinding(rejectedFinding);
  assert.equal(fp, fingerprintFinding(actedFinding)); // same files[0] (none) + summary → same fingerprint, by construction
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_TIER1_CONFLICTING_FP",
    commentId: 6279,
    body: questionBody,
    replies: [{ body: "Answering now.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [rejectedFinding, actedFinding] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: a disagreeing tier 1 must never reject-close.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// Copilot review (PR 2402): a CURRENT-ledger finding matching this
// fingerprint but carrying a missing/empty judgeDisposition (not yet judged
// this round) is a fail-closed STOP at tier 1, never a tier-1 "cache miss"
// that falls through to a PRIOR round's ledger — even when that prior
// ledger carries a `reject` for the identical fingerprint. Falling through
// here would resolve the thread off stale evidence and violate both tier-1
// precedence and the no-resolution-without-a-recorded-disposition rule
// (ADR 0088). No reply/resolve gh call is stubbed, so a regression that
// reject-closes here overflows the stub and fails the test.
test("#2381: a current-ledger fingerprint match with a missing judgeDisposition fails closed — never falls through to a prior ledger's reject", async () => {
  const undisposedFinding = { severity: "question", angle: "scope", summary: "why this approach?" };
  const priorRejectedFinding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "Stale prior-round rejection." };
  const fp = fingerprintFinding(undisposedFinding);
  assert.equal(fp, fingerprintFinding(priorRejectedFinding)); // same summary → same fingerprint, by construction
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach?`;
  const thread = threadNode({
    id: "THREAD_Q_TIER1_MISSING_DISPOSITION",
    commentId: 6280,
    body: questionBody,
    replies: [{ body: "Answering now.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [undisposedFinding] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: the missing-disposition current match must
    // stop tier 1 and never reach tier 2's prior-ledger reject.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-08-03T00:00:00.000Z", findings: [priorRejectedFinding] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// #2381: tier 2's ambiguous result (a tied or undecidable disagreement across
// prior local ledgers) must STOP resolveJudgeRejection, never fall through to
// a stale tier-3 render-time suffix — even when that suffix says reject. Both
// fixtures below carry NO current-ledger finding (tier 1 misses) and a
// rendered " — judge: reject" suffix on the thread's own posted comment
// (tier 3 would otherwise fire); no reply/resolve gh call is stubbed, so a
// regression that reject-closes here overflows the stub and fails the test.
test("#2381: a TIED loggedAt disagreement across prior ledgers is ambiguous — the thread stays open despite a tier-3 reject suffix", async () => {
  const fp = fingerprintFinding({ summary: "why this approach?" });
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach? — judge: reject`;
  const thread = threadNode({
    id: "THREAD_Q_TIER2_TIED_AMBIGUOUS",
    commentId: 6277,
    body: questionBody,
    replies: [{ body: "Answering now.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: an ambiguous tier 2 must never reject-close.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "tied A" }] }),
        "utf8",
      );
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(2)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "act", judgeRationale: "tied B" }] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

test("#2381: a MISSING-loggedAt disagreement across prior ledgers is ambiguous — the thread stays open despite a tier-3 reject suffix", async () => {
  const fp = fingerprintFinding({ summary: "why this approach?" });
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach? — judge: reject`;
  const thread = threadNode({
    id: "THREAD_Q_TIER2_MISSING_LOGGEDAT_AMBIGUOUS",
    commentId: 6278,
    body: questionBody,
    replies: [{ body: "Answering now.", author: "operator" }],
  });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No reply/resolve entries: an ambiguous tier 2 must never reject-close.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        // No `loggedAt` at all: "greatest" is undecidable across the set.
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", findings: [{ severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "no timestamp" }] }),
        "utf8",
      );
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(2)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "act", judgeRationale: "timestamped" }] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// AC row 3 (first half): a body-filed (non-locatable) question never becomes
// a review thread at all (buildNonLocatableFindingMarker
// splices it into the verdict body's own text instead) — it produces no
// unresolved-thread count regardless of judge disposition, deferred by
// construction. countUnresolvedGateAuthoredThreads only ever counts THREADS.
test("a body-filed (non-locatable) question produces no blocking count regardless of judge disposition", async () => {
  const bodyFiledFinding = { severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "reject", judgeRationale: "n/a" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [bodyFiledFinding] }), (ledgerPath) => withGhStub(
    // No thread exists for it (body-filed) — an empty thread list.
    roundEntries({ threads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

// A pre-rename thread stamped severity=defer normalizes on read: the posted
// reply names the canonical tier, never the retired spelling. No ov=1 field
// on this hand-authored legacy marker, and the judge deferred its cluster.
test("a legacy severity=defer marker posts a reply in the canonical vocabulary", async () => {
  const legacyBody = `<!-- dev-loops:finding ${CASING.fp} severity=defer angle=naming round=1 -->\n**defer** (\`naming\`): casing nit — judge: defer`;
  const thread = threadNode({ id: "THREAD_LEGACY", path: "src/naming.mjs", line: 4, commentId: 6300, body: legacyBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [CASING.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6300, legacyBody),
      patchReviewCommentEntry(6300),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6300/replies`, "--input", "-"],
        assertStdinIncludes: ["severity low"],
        assertStdinNotIncludes: ["severity defer,", "defer-severity"],
        stdout: `${JSON.stringify({ id: 7200, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7200` })}\n`,
      },
      resolveThreadEntry("THREAD_LEGACY"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 1);
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// Gate-authored is decided by AUTHOR IDENTITY (the authenticated `gh` viewer's
// login), never by rendered marker text alone.
test("marker provenance: a FOREIGN-authored thread past the fix window, carrying a valid finding marker, is never selected for disposition", async () => {
  const foreign = openWfnThread({ commentId: 6900, fp: "abcdefabcdefabcd", id: "THREAD_FOREIGN", author: "someone-else" });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No GET/PATCH/reply/resolve entries: a regression that mutates this
    // foreign-authored thread would overflow the stub and fail the run.
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [foreign] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 0);
    },
  ));
});

// stampDeferredDisposition trims the REST payload body the same way
// parseReviewThreads' normalizeBody trims thread.body — a leading-whitespace
// padded body must still parse and get PATCHed, not silently skip the stamp
// while reply+resolve proceeds unstamped.
test("a deferral target whose REST-fetched body has LEADING WHITESPACE before the marker is still stamped", async () => {
  const thread = openWfnThread({ commentId: 6600, id: "THREAD_WS" });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [WFN.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6600, ` ${wfnBody()}`),
      patchReviewCommentEntry(6600),
      postReplyEntry(6600, { id: 7600 }),
      resolveThreadEntry("THREAD_WS"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).deferredResolved, 1);
    },
  ));
});

// The already-stamped guard parses the marker's OWN disposition field, never a
// free-text search: a finding quoting the literal token must still be stamped.
test("a finding whose own text quotes the literal 'disposition=deferred' token still gets stamped and resolved", async () => {
  const body = `${buildFindingMarker({ fp: QUOTE.fp, severity: "worth-fixing-now", angle: "perf", round: 1 })}\n**worth-fixing-now** (\`perf\`): the fix must stamp disposition=deferred before resolving — judge: defer`;
  const thread = threadNode({ id: "THREAD_D", path: "src/cache.mjs", line: 9, commentId: 6500, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [QUOTE.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6500, body),
      patchReviewCommentEntry(6500),
      postReplyEntry(6500, { id: 7500 }),
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).deferredResolved, 1);
    },
  ));
});

test("stampDeferredDisposition skips the PATCH when the marker's OWN disposition field is already deferred", async () => {
  // Already carries its deferral target link: a legitimately-stamped,
  // still-unresolved marker (e.g. an interrupted retry) always does.
  const alreadyStamped = `${buildFindingMarker({ fp: STALE.fp, severity: "worth-fixing-now", angle: "perf", round: 1, disposition: "deferred", issue: 9500 })}\n**worth-fixing-now** (\`perf\`): stale cache — judge: defer`;
  const thread = threadNode({ id: "THREAD_D", path: "src/cache.mjs", line: 9, commentId: 6501, body: alreadyStamped });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [STALE.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      // The target already lists this fingerprint, so no comment is posted.
      prViewEntry([9500]),
      targetCommentsEntry(9500, [{ body: deferralFromPr("- `" + STALE.fp + "` **medium** (`perf`): stale cache") }]),
      ...releaseEntries(9500, { listed: [{ body: deferralFromPr("- `" + STALE.fp + "` **medium** (`perf`): stale cache") }], posted: false }),
      getReviewCommentEntry(6501, alreadyStamped),
      // No patchReviewCommentEntry: a PATCH here would overflow the stub and
      // fail the test — the already-stamped guard must skip straight to
      // reply+resolve.
      postReplyEntry(6501, { id: 7501 }),
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// ADR 0092 Consequences: a legacy stamp (issue=<old follow-up issue>) whose
// target now resolves elsewhere fails closed: isolated into
// dispositionFailures, no PATCH, reply or resolve, the thread stays unresolved.
test("stampDeferredDisposition fails closed when an already-stamped issue= differs from the resolved target", async () => {
  const legacyStamped = `${buildFindingMarker({ fp: STALE.fp, severity: "worth-fixing-now", angle: "perf", round: 1, disposition: "deferred", issue: 9500 })}\n**worth-fixing-now** (\`perf\`): stale cache — judge: defer`;
  const thread = threadNode({ id: "THREAD_LEGACY", path: "src/cache.mjs", line: 9, commentId: 6502, body: legacyStamped });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [STALE.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      // No closing reference: the target resolves to the PR, not 9500.
      prViewEntry([]),
      getReviewCommentEntry(6502, legacyStamped),
      // No PATCH, reply or resolve entries: any of them overflows the stub.
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures.length, 1);
      assert.equal(result.dispositionFailures[0].commentId, 6502);
      assert.match(result.dispositionFailures[0].error, /refuse to overwrite the existing link/);
    },
  ));
});

// Idempotency: a re-run whose every fileable fingerprint the target already
// lists posts NO comment (and never creates an issue); it only finishes the
// reply+resolve.
test("a disposition pass whose every fingerprint the target already lists posts no comment (pure retry)", async () => {
  const first = `${buildFindingMarker({ fp: STALE_A.fp, severity: "worth-fixing-now", angle: "perf", round: 1, disposition: "deferred", issue: 9500 })}\n**worth-fixing-now** (\`perf\`): stale cache A — judge: defer`;
  // #1846: a stamped low must carry operatorVisible: true to be a legitimate
  // (fileable) already-stamped target — a plain low stamp would now itself be
  // the contract violation detectContractViolatingDeferredStamps rejects.
  const second = `${buildFindingMarker({ fp: CASING_B.fp, severity: "nice-to-have", angle: "naming", round: 1, operatorVisible: true, disposition: "deferred", issue: 9500 })}\n**nice-to-have** (\`naming\`): casing nit B — judge: defer`;
  const threadA = threadNode({ id: "THREAD_A", path: "src/cache.mjs", line: 9, commentId: 6801, body: first });
  const threadB = threadNode({ id: "THREAD_B", path: "src/naming.mjs", line: 4, commentId: 6802, body: second });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [STALE_A.finding, CASING_B.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [threadA, threadB] }),
      prViewEntry([9500]),
      targetCommentsEntry(9500, [{ body: deferralFromPr("- `" + STALE_A.fp + "` **medium** (`perf`): A\n- `" + CASING_B.fp + "` **low** (`naming`): B") }]),
      ...releaseEntries(9500, { listed: [{ body: deferralFromPr("- `" + STALE_A.fp + "` **medium** (`perf`): A\n- `" + CASING_B.fp + "` **low** (`naming`): B") }], posted: false }),
      getReviewCommentEntry(6801, first),
      postReplyEntry(6801, { id: 7801 }),
      resolveThreadEntry("THREAD_A"),
      getReviewCommentEntry(6802, second),
      postReplyEntry(6802, { id: 7802 }),
      resolveThreadEntry("THREAD_B"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 2);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// Idempotency: a MIXED batch — one fingerprint already listed on the target
// (a carried-over retry), one not — posts ONE comment carrying only the
// not-yet-listed entry.
test("a mixed disposition pass comments once, for only the not-yet-listed fingerprint", async () => {
  const stamped = `${buildFindingMarker({ fp: STALE_C.fp, severity: "worth-fixing-now", angle: "perf", round: 1, disposition: "deferred", issue: 9500 })}\n**worth-fixing-now** (\`perf\`): stale cache C — judge: defer`;
  const unstamped = wfnBody(WFN.fp);
  const threadStamped = threadNode({ id: "THREAD_STAMPED", path: "src/cache.mjs", line: 9, commentId: 6901, body: stamped });
  const threadUnstamped = threadNode({ id: "THREAD_UNSTAMPED", path: "src/cache.mjs", line: 11, commentId: 6902, body: unstamped });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [STALE_C.finding, WFN.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [threadStamped, threadUnstamped] }),
      ...deferralCommentEntries(9500, {
        listed: [{ body: deferralFromPr("- `" + STALE_C.fp + "` **medium** (`perf`): stale cache C") }],
        contains: [WFN.fp],
        notContains: [STALE_C.fp],
      }),
      getReviewCommentEntry(6901, stamped),
      postReplyEntry(6901, { id: 7901 }),
      resolveThreadEntry("THREAD_STAMPED"),
      getReviewCommentEntry(6902, unstamped),
      patchReviewCommentEntry(6902),
      { ...postReplyEntry(6902, { id: 7902 }), assertStdinIncludes: ["recorded in the deferral comment on", "/issues/9500"] },
      resolveThreadEntry("THREAD_UNSTAMPED"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 2);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// Comment target fallback: with no closing reference, or more than one, the PR itself is the
// target: no deferral comment is posted and the stamp records the PR number.
for (const [label, closing] of [["no closing reference", []], ["more than one closing reference", [9500, 9501]]]) {
  test(`deferral comment target: ${label} — posts no comment, followUpIssueNumber is the PR number`, async () => {
    const thread = openWfnThread({ commentId: 6700, id: "THREAD_PR_TARGET" });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [WFN.finding] }), (ledgerPath) => withGhStub(
      [
        ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
        prViewEntry(closing),
        getReviewCommentEntry(6700, wfnBody()),
        { ...patchReviewCommentEntry(6700), assertArgContains: [`disposition=deferred issue=${PR}`] },
        { ...postReplyEntry(6700, { id: 7700 }), assertStdinIncludes: ["recorded in this thread's marker", `issue=${PR}`] },
        resolveThreadEntry("THREAD_PR_TARGET"),
      ],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.deferredResolved, 1);
        assert.equal(result.followUpIssueNumber, PR);
      },
    ));
  });
}

// A tracker other than GitHub: the PR is the target and no comment is posted,
// with no closing reference lookup at all (a prViewEntry here would be the next stub entry and
// its args would not match the comments read, failing the run).
test("deferral comment target: tracker.provider other than github — no comment, no closing-reference lookup", async () => {
  const thread = openWfnThread({ commentId: 6710, id: "THREAD_NON_GITHUB" });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [WFN.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      getReviewCommentEntry(6710, wfnBody()),
      patchReviewCommentEntry(6710),
      postReplyEntry(6710, { id: 7710 }),
      resolveThreadEntry("THREAD_NON_GITHUB"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writeFile(path.join(repoRoot, ".devloops.json"), JSON.stringify({ version: 1, tracker: { provider: "jira" } }), "utf8");
      // The config must load cleanly: an invalid config also falls back to the PR,
      // which would make this test pass for the wrong reason.
      const { config, errors } = await loadDevLoopConfig({ repoRoot });
      assert.deepEqual(errors, []);
      assert.equal(resolveTrackerProvider(config), "jira");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.followUpIssueNumber, PR);
    },
  ));
});

// ADR 0089: a thread whose finding the current ledger disposes judge `act` is
// never selected, whatever its severity and round. A medium past the fix
// window and a low, both act-disposed, get no stamp, no reply, no resolve and
// no deferral comment: any such call would overflow the sequential stub.
function actExclusionFixtures(mediumDisposition, lowDisposition) {
  const mediumFinding = { severity: "medium", angle: "perf", summary: "stale cache not invalidated", files: ["src/cache.mjs"], judgeDisposition: mediumDisposition };
  const lowFinding = { severity: "low", angle: "naming", summary: "unused local variable", files: ["src/naming.mjs"], judgeDisposition: lowDisposition };
  const mediumFp = fingerprintFinding(mediumFinding);
  const lowFp = fingerprintFinding(lowFinding);
  const mediumBody = `${buildFindingMarker({ fp: mediumFp, severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): stale cache not invalidated`;
  const lowBody = `${buildFindingMarker({ fp: lowFp, severity: "low", angle: "naming", round: 1 })}\n**low** (\`naming\`): unused local variable`;
  return {
    findings: [mediumFinding, lowFinding],
    mediumFp,
    mediumBody,
    lowFp,
    lowBody,
    threads: [
      threadNode({ id: "THREAD_ACT_MED", path: "src/cache.mjs", line: 9, commentId: 6601, body: mediumBody }),
      threadNode({ id: "THREAD_ACT_LOW", path: "src/naming.mjs", line: 4, commentId: 6602, body: lowBody }),
    ],
  };
}

test("an act-disposed medium past the fix window and an act-disposed low are NOT selected (no stamp, reply, resolve, or comment)", async () => {
  const { findings, threads } = actExclusionFixtures("act", "act");
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 2, "both act threads stay open for the fixer");
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

// Fingerprints are not unique per ledger: two angles can share one. When the
// current ledger's matches disagree (here a missing disposition plus defer),
// the result is ambiguous and the thread stays open (fail closed).
test("a round-4 medium thread whose duplicate-fingerprint current-ledger entries disagree (missing + defer) is NOT selected", async () => {
  const { findings, threads } = actExclusionFixtures(undefined, "act");
  const duplicate = { ...findings[0], angle: "correctness", judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [...findings, duplicate] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 2);
    },
  ));
});

// An act thread from an earlier round is suppressed from later ledgers, so the
// current ledger has no match: the rendered ` — judge: act` suffix keeps it open.
test("a round-4 medium thread with an empty current ledger and a rendered 'judge: act' suffix is NOT selected", async () => {
  const body = `${buildFindingMarker({ fp: "a0a0a0a0a0a0a0a0", severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): stale cache not invalidated — judge: act`;
  const thread = threadNode({ id: "THREAD_PRIOR_ACT", path: "src/cache.mjs", line: 9, commentId: 6603, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// Tier 2 of resolveThreadDisposition: with an empty current ledger and NO rendered
// judge suffix, the prior local ledgers decide. A prior `act` keeps the thread
// open; a tied act-vs-defer disagreement is ambiguous and also keeps it open
// (fail closed). No stamp/reply/resolve/comment entry is stubbed, so selecting
// the thread overflows the sequential stub.
for (const [label, priorDispositions] of [
  ["a prior ledger disposing it act", ["act"]],
  ["a TIED act-vs-defer prior-ledger disagreement (ambiguous)", ["act", "defer"]],
]) {
  test(`a round-4 medium thread with an empty current ledger, no judge suffix and ${label} is NOT selected`, async () => {
    const finding = { severity: "medium", angle: "perf", summary: "stale cache not invalidated" };
    const fp = fingerprintFinding(finding);
    const body = `${buildFindingMarker({ fp, severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): stale cache not invalidated — judge: defer`;
    const thread = threadNode({ id: "THREAD_PRIOR_LEDGER_ACT", path: "src/cache.mjs", line: 9, commentId: 6604, body });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
      roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
        await mkdir(findingsDir, { recursive: true });
        for (const [i, judgeDisposition] of priorDispositions.entries()) {
          await writeFile(
            path.join(findingsDir, `draft_gate-${nthHeadSha(i + 1)}.json`),
            JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...finding, judgeDisposition, judgeRationale: `prior ${judgeDisposition}` }] }),
            "utf8",
          );
        }
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.round, 4);
        assert.equal(result.deferredResolved, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
        assert.equal(result.followUpIssueNumber, undefined);
      },
    ));
  });
}

// A judge-rejected medium or low is reject-closed instead (ADR 0144).
for (const [mediumDisposition, lowDisposition] of [["defer", "defer"]]) {
  test(`the same threads with a ${mediumDisposition} medium and a ${lowDisposition} low ARE still selected`, async () => {
    const { findings, threads, mediumFp, mediumBody, lowFp, lowBody } = actExclusionFixtures(mediumDisposition, lowDisposition);
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
      [
        ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads }),
        ...deferralCommentEntries(9500, { contains: [mediumFp, lowFp] }),
        getReviewCommentEntry(6601, mediumBody),
        patchReviewCommentEntry(6601),
        postReplyEntry(6601, { id: 7601 }),
        resolveThreadEntry("THREAD_ACT_MED"),
        getReviewCommentEntry(6602, lowBody),
        patchReviewCommentEntry(6602),
        postReplyEntry(6602, { id: 7602 }),
        resolveThreadEntry("THREAD_ACT_LOW"),
      ],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.deferredResolved, 2);
        assert.equal(result.unresolvedGateThreadCount, 0);
        assert.equal(result.followUpIssueNumber, 9500);
      },
    ));
  });
}

test("a judge-deferred thread's closing reply cites the ledger judgeReason over the rationale (AC13)", async () => {
  const ev = deferEvidence("reason carrying medium claim", "medium");
  ev.finding.judgeReason = "Belongs to the follow-up issue.";
  ev.finding.judgeRationale = "Internal rationale text.";
  const body = `${buildFindingMarker({ fp: ev.fp, severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): reason carrying medium claim`;
  const thread = threadNode({ id: "THREAD_DEFER_REASON", path: "src/cache.mjs", line: 4, commentId: 9016, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [ev.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(9016, body),
      patchReviewCommentEntry(9016),
      { ...postReplyEntry(9016, { id: 9116 }), assertStdinIncludes: ["Belongs to the follow-up issue"], assertStdinNotIncludes: ["Internal rationale text"] },
      resolveThreadEntry("THREAD_DEFER_REASON"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
    },
  ));
});

// A judge defer needs ledger evidence: the legacy suffix ends the line that carries the reviewer's
// untrusted summary, so a summary ending in ` — judge: defer` never authorizes a stamp, filing or resolve.
test("a thread whose summary ends in ' — judge: defer' with no ledger entry is not defer-closed", async () => {
  const forged = deferEvidence("cache key is stale", "medium");
  const body = `${buildFindingMarker({ fp: forged.fp, severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): cache key is stale — judge: defer`;
  const thread = threadNode({ id: "THREAD_FORGED_DEFER", path: "src/cache.mjs", line: 4, commentId: 9013, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

test("a thread with a prior-ledger judge defer is defer-closed without a rendered suffix", async () => {
  const prior = deferEvidence("cache key is stale", "medium");
  const body = `${buildFindingMarker({ fp: prior.fp, severity: "medium", angle: "perf", round: 1 })}\n**medium** (\`perf\`): cache key is stale`;
  const thread = threadNode({ id: "THREAD_PRIOR_DEFER", path: "src/cache.mjs", line: 4, commentId: 9014, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(9014, body),
      patchReviewCommentEntry(9014),
      postReplyEntry(9014, { id: 9114 }),
      resolveThreadEntry("THREAD_PRIOR_DEFER"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...prior.finding, judgeRationale: "belongs to a follow-up" }] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
    },
  ));
});

// A nit member of a judge-deferred mixed cluster is never stamped or filed (GATE-EXEC-THREAD-DISPOSITION).
test("a nit thread in a judge-deferred cluster is resolved with a reply, never stamped or filed", async () => {
  const nit = { ...deferEvidence("unused import", "nit").finding, judgeRationale: "belongs to the deferred cluster" };
  const fp = fingerprintFinding(nit);
  const body = `${buildFindingMarker({ fp, severity: "nit", angle: "perf", round: 1 })}\n**nit** (\`perf\`): unused import`;
  const thread = threadNode({ id: "THREAD_MIXED_NIT", path: "src/cache.mjs", line: 4, commentId: 9015, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [nit] }), (ledgerPath) => withGhStub(
    // No comment, GET or PATCH entries: a stamp or a filing would overflow the stub.
    [
      ...roundEntries({ threads: [thread] }),
      { ...postReplyEntry(9015, { id: 9115 }), assertStdinIncludes: ["A nit is never deferred or filed"] },
      resolveThreadEntry("THREAD_MIXED_NIT"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
      assert.equal(result.foldedFiled, 0);
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

// A high thread is never defer-closed, whatever the round: it stays
// unresolved (it forces per-gate continuation until the round cap escalates).
test("#1672 (d): a high thread is never defer-closed (even at round 4)", async () => {
  const highBody = `${buildFindingMarker({ fp: "dddddddddddddddd", severity: "high", angle: "security", round: 1 })}\n**high** (\`security\`): SQL injection`;
  const thread = threadNode({ id: "THREAD_HIGH", path: "src/db.mjs", line: 2, commentId: 9004, body: highBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No disposition entries: a regression that defer-closed this high thread
    // would overflow the stub and fail the run.
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 0);
    },
  ));
});

// #1672 guard: a contract-violating disposition=deferred stamp on a NIT
// thread (manually stamped by a subagent bypassing selectDispositionTargets)
// is detected and rejected BEFORE the disposition pass proceeds.
test("#1672 guard: a disposition=deferred stamp on a nit thread is rejected (throws, does not silently skip)", async () => {
  const stampedQuestion = `${buildFindingMarker({ fp: "eeeeeeeeeeeeeeee", severity: "nit", angle: "correctness", round: 2, disposition: "deferred" })}\n**nit** (\`correctness\`): why is overallVerdict not cross-checked?`;
  const thread = threadNode({ id: "THREAD_Q_STAMPED", path: "src/verdict.mjs", line: 4, commentId: 9005, body: stampedQuestion });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No GET/PATCH/reply/resolve entries: the scan runs before any of those,
    // and a regression that proceeded to stamp/resolve would overflow the stub.
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /GATE-EXEC-THREAD-DISPOSITION violation.*severity=nit.*reason=not-judge-deferred/s,
      );
    },
  ));
});

// #1672 guard: a contract-violating disposition=deferred stamp on a medium
// thread the judge did not dispose defer (manually stamped by a subagent)
// is detected and rejected BEFORE the disposition pass proceeds.
test("#1672 guard: a disposition=deferred stamp the judge did not dispose defer is rejected (throws, does not silently skip)", async () => {
  const mediumFinding = { severity: "medium", angle: "config-drift", summary: "missing schema validation", judgeDisposition: "reject" };
  const stampedMedium = `${buildFindingMarker({ fp: fingerprintFinding(mediumFinding), severity: "medium", angle: "config-drift", round: 1, disposition: "deferred", issue: 42 })}\n**medium** (\`config-drift\`): missing schema validation`;
  const thread = threadNode({ id: "THREAD_MED_STAMPED", path: "src/config.mjs", line: 4, commentId: 9006, body: stampedMedium });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [mediumFinding] }),(ledgerPath) => withGhStub(
    // No GET/PATCH/reply/resolve entries: the scan runs before any of those.
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /GATE-EXEC-THREAD-DISPOSITION violation.*severity=medium.*reason=not-judge-deferred/s,
      );
    },
  ));
});

// A current ledger that holds the fingerprint with disagreeing or missing dispositions never supports a deferred stamp.
test("a disposition=deferred stamp is rejected when the current ledger holds the fingerprint as act plus defer or unjudged", async () => {
  const base = { severity: "medium", angle: "config-drift", summary: "missing schema validation" };
  const stampedMedium = `${buildFindingMarker({ fp: fingerprintFinding(base), severity: "medium", angle: "config-drift", round: 1, disposition: "deferred", issue: 42 })}\n**medium** (\`config-drift\`): missing schema validation`;
  for (const findings of [
    [{ ...base, judgeDisposition: "act" }, { ...base, angle: "correctness", judgeDisposition: "defer" }],
    [{ ...base }],
  ]) {
    const thread = threadNode({ id: "THREAD_MED_AMBIG", path: "src/config.mjs", line: 4, commentId: 9006, body: stampedMedium });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
      roundEntries({ threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        await assert.rejects(
          () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
          /GATE-EXEC-THREAD-DISPOSITION violation.*severity=medium.*reason=not-judge-deferred/s,
        );
      },
    ));
  }
});

// #1807 AC6: GATE-EXEC-THREAD-DISPOSITION also refuses a disposition=deferred
// stamp that carries no linked follow-up issue number — an in-window
// deferral is otherwise legitimate (a nit at round 1), so only the missing
// issue link trips this guard.
// #1846: a nit is now NEVER fileable (any round), so a nit stamped
// disposition=deferred with no issue link would trip "out-of-window"
// (not-fileable) first, not "missing-issue-link" — that reason needs a
// genuinely FILEABLE severity/context (an operator-visible low) to isolate.
test("#1807 guard: a disposition=deferred stamp with no linked follow-up issue number is rejected (throws, does not silently skip)", async () => {
  const stampedNoIssue = `${buildFindingMarker({ fp: CASING.fp, severity: "low", angle: "naming", round: 1, operatorVisible: true, disposition: "deferred" })}\n**low** (\`naming\`): casing nit — judge: defer`;
  const thread = threadNode({ id: "THREAD_LOW_NO_ISSUE", path: "src/naming.mjs", line: 4, commentId: 9007, body: stampedNoIssue });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [CASING.finding] }), (ledgerPath) => withGhStub(
    // No issue-create/GET/PATCH/reply/resolve entries: the scan runs before
    // any of those, and a regression that proceeded would overflow the stub.
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /GATE-EXEC-THREAD-DISPOSITION violation.*severity=low.*reason=missing-issue-link/s,
      );
    },
  ));
});

test("severity floor: a deferred stamp on a nit is refused even when the ledger carries a judge defer", async () => {
  const nit = deferEvidence("floor nit", "nit");
  const stamped = `${buildFindingMarker({ fp: nit.fp, severity: "nit", angle: "perf", round: 1, disposition: "deferred", issue: 42 })}\n**nit** (\`perf\`): floor nit`;
  const thread = threadNode({ id: "THREAD_NIT_FLOOR", path: "src/floor.mjs", line: 4, commentId: 9009, body: stamped });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [nit.finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /GATE-EXEC-THREAD-DISPOSITION violation.*severity=nit.*reason=not-judge-deferred/s,
      );
    },
  ));
});

// A deferred stamp with no ledger evidence at all (tmp wiped, other host) is not a violation.
test("a deferred stamp with an issue link and an empty ledger directory does not abort the rerun", async () => {
  const lowFinding = { severity: "low", angle: "naming", summary: "casing nit" };
  const stampedLow = `${buildFindingMarker({ fp: fingerprintFinding(lowFinding), severity: "low", angle: "naming", round: 1, disposition: "deferred", issue: 42 })}\n**low** (\`naming\`): casing nit`;
  const thread = threadNode({ id: "THREAD_LOW_NO_EVIDENCE", path: "src/naming.mjs", line: 4, commentId: 9010, body: stampedLow });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.ok, true);
    },
  ));
});

// commentId is validated BEFORE it is ever interpolated into a
// `pulls/comments/{commentId}` API path.
test("a gate-authored thread selected for deferral with no resolvable comment id fails closed, named by threadId", async () => {
  const shortBody = `${buildFindingMarker({ fp: SHORT.fp, severity: "nice-to-have", angle: "naming", round: 1 })}\n**nice-to-have** (\`naming\`): short body — judge: defer`;
  const thread = threadNode({ id: "THREAD_NO_COMMENT_ID", path: "src/naming.mjs", line: 3, commentId: null, body: shortBody });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [SHORT.finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /THREAD_NO_COMMENT_ID carries a gate-authored finding marker.*no resolvable comment id/s,
      );
    },
  ));
});

// ---------------------------------------------------------------------------
// fetchThreadsWithFullBodies: the two independent GraphQL walks must join
// ---------------------------------------------------------------------------

test("fetchThreadsWithFullBodies fails closed when the full-body join misses a thread whose listing excerpt was truncated", async () => {
  const thread = threadNode({ id: "THREAD_MISS", path: "src/cache.mjs", line: 9, commentId: 7000, body: "x".repeat(220) });
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread], fullBodyThreads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /Could not resolve the full body/,
      );
    },
  ));
});

test("fetchThreadsWithFullBodies fails closed for a truncated thread that carries no comment id to join against", async () => {
  const thread = threadNode({ id: "THREAD_NO_ID", path: "src/cache.mjs", line: 9, commentId: null, body: "y".repeat(220) });
  await withLedgerFile(makeLedger({ findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread], fullBodyThreads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(
        () => closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }),
        /Could not resolve the full body for review thread THREAD_NO_ID/,
      );
    },
  ));
});

test("fetchThreadsWithFullBodies joins a mixed thread (untrusted root, long trusted reply) on the reply comment id", async () => {
  const thread = threadNode({ id: "THREAD_MIXED", path: "src/cache.mjs", line: 9, commentId: 7200, body: "untrusted root", replies: [{ commentId: 7201, body: "z".repeat(300) }] });
  thread.comments.nodes[0].authorAssociation = "NONE";
  thread.comments.nodes[0].author = { login: "stranger", __typename: "User" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).deferredResolved, 0);
    },
  ));
});

test("a join miss on a SHORT body that legitimately ends with its own ellipsis character does not fail closed", async () => {
  const body = `${buildFindingMarker({ fp: "3333333333333333", severity: "must-fix", angle: "security", round: 1 })}\n**must-fix** (\`security\`): trailing thought…`;
  const thread = threadNode({ id: "THREAD_ELLIPSIS", path: "src/naming.mjs", line: 3, commentId: 7101, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread], fullBodyThreads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).deferredResolved, 0);
    },
  ));
});

// A finding summary longer than list-review-threads.mjs's 200-char listing
// excerpt must survive the full-body join intact, or the disposition pass would
// read a body cut mid-marker.
test("a thread whose body exceeds the 200-char listing excerpt is disposed from its FULL joined body", async () => {
  const longBody = `${buildFindingMarker({ fp: LONG.fp, severity: "worth-fixing-now", angle: "perf", round: 2 })}\n**worth-fixing-now** (\`perf\`): ${"x".repeat(220)} — judge: defer`;
  const thread = threadNode({ id: "THREAD_LONG", path: "src/cache.mjs", line: 9, commentId: 6400, body: longBody });
  await withLedgerFile(makeLedger({ findings: [LONG.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("pre_approval_gate", 4), threads: [thread] }),
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(6400, longBody),
      patchReviewCommentEntry(6400),
      postReplyEntry(6400, { id: 7400 }),
      resolveThreadEntry("THREAD_LONG"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).deferredResolved, 1);
    },
  ));
});

// ---------------------------------------------------------------------------
// Paginated (--slurp page-array) reviews response
// ---------------------------------------------------------------------------

test("a paginated (--slurp page-array) reviews response is flattened, not just the flat-array shape", async () => {
  const pagedReview = { id: 900, state: "COMMENTED", submitted_at: "2026-08-03T10:00:00Z", body: `### Gate review: \`draft_gate\`\n<!-- dev-loops:gate-findings-review draft_gate ${HEAD_SHA} round=7 -->\n\n**Reviewed head SHA:** \`${HEAD_SHA}\``, user: { login: AUTHENTICATED_LOGIN } };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      userEntry(),
      // Two-page reviews response: the round=7 header only appears on page 2 —
      // a flattening regression would silently lose it.
      { ...reviewsEntry([]), stdout: `${JSON.stringify([[], [pagedReview]])}\n` },
      issueCommentsEntry([{ id: 1, body: verdictBody("draft_gate") }]),
      threadsEntry([]),
      threadsEntry([]),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      assert.equal((await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot })).round, 7);
    },
  ));
});

// ---------------------------------------------------------------------------
// --jq / --silent base guarantee (real subprocess, minimal round)
// ---------------------------------------------------------------------------

// Generic --help flag documentation, --silent success mapping, and
// invalid-filter refusal are owned by emitResult and the base-guarantee
// contract (test/loop/jq-output.test.mjs,
// test/contracts/jq-output-base-guarantee-contract.test.mjs). This command
// keeps one positive --jq wiring case below to prove it composes its result
// through the shared emit path end to end.

test("close-gate-findings.mjs: --jq filters the result and exits 0", async () => {
  const ledger = makeLedger({ gate: "draft_gate", findings: [] });
  await withLedgerFile(ledger, (ledgerPath) => withCliGhStub(roundEntries(), async ({ env, repoRoot }) => {
    const { code, stdout, stderr } = await runNode(SCRIPT_PATH, ["--ledger", ledgerPath, "--jq", ".round"], {
      env: { ...env, PATH: env.PATH },
      cwd: repoRoot,
      execPath: (Bun.which("node") ?? "node"),
    });
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), "1");
  }));
});


// ---------------------------------------------------------------------------
// #1581: per-gate worth-fixing-now fix window + must-fix-if-present default
// ---------------------------------------------------------------------------

// A must-fix thread fixture (must-fix never defers, so it forces per-gate
// continuation until the gate round cap escalates).
const mustFixBody = (fp, round = 1) => `${buildFindingMarker({ fp, severity: "must-fix", angle: "security", round })}\n**must-fix** (\`security\`): SQL injection`;

function openMustFixThread({ commentId, fp = "2222222222222222", id = "THREAD_MUST", author = AUTHENTICATED_LOGIN } = {}) {
  return threadNode({ id, isResolved: false, path: "src/db.mjs", line: 2, commentId, body: mustFixBody(fp), author });
}

// Write a .devloops.json override into the gh-stub repoRoot so loadDevLoopConfig
// resolves a per-gate worthFixingNowFixWindow for the disposition pass.
async function withGhStubAndConfig(entries, config, fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-cfg-"));
  try {
    await writeFile(path.join(tmpDir, ".devloops.json"), JSON.stringify(config), "utf8");
    const { env, ghPath } = await writeGhStub(tmpDir, entries);
    return await fn({ env, ghCommand: ghPath, repoRoot: tmpDir });
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test("a config load error refuses the disposition pass before any write", async () => {
  // The stub holds reads only, so a write would overflow it.
  const finding = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStubAndConfig(
    [...roundEntries({ threads: [] })],
    { version: 1, futureKnob: true, tracker: { provider: "linear" }, gates: { draft: { inlineSeverityFloor: "nit" } } },
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await assert.rejects(closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot }), { code: "config_load_failed" });
      await assert.rejects(closeGateFindings({ verifyPreApproval: true, repo: REPO, pr: PR, headSha: "b".repeat(40) }, { env, ghCommand, runChild, repoRoot }), { code: "config_load_failed" });
    },
  ));
});
// (c) must-fix-if-present continuation: an open must-fix finding forces another
// fix round — it is NEVER deferred, even past the worth-fixing-now window.
test("#1581 (c): an open must-fix finding forces continuation (never deferred past the WFN window)", async () => {
  const thread = openMustFixThread({ commentId: 7300 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    // No GET/PATCH/reply/resolve entries: a regression that deferred this
    // must-fix thread would overflow the stub and fail the run.
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.deferredResolved, 0);
    },
  ));
});

// ---------------------------------------------------------------------------
// #1585: close-gate-findings reports unresolvedGateThreadCount after the defer pass
// ---------------------------------------------------------------------------

test("#1585: unresolvedGateThreadCount reflects the subtraction (must-fix stays, nice-to-have resolved)", async () => {
  // A must-fix thread (never deferred) + a judge-deferred nice-to-have thread
  // => pre-defer count is 2, deferredResolved is 1, reported
  // unresolvedGateThreadCount is 1 (the must-fix the fixer has not yet closed).
  const mustFixBodyStr = `${buildFindingMarker({ fp: "2222222222222222", severity: "must-fix", angle: "security", round: 1 })}\n**must-fix** (\`security\`): SQL injection`;
  const niceToHaveBodyStr = `${buildFindingMarker({ fp: CASING.fp, severity: "nice-to-have", angle: "naming", round: 1 })}\n**nice-to-have** (\`naming\`): casing nit — judge: defer`;
  const mustFix = threadNode({ id: "THREAD_MUST", path: "src/db.mjs", line: 2, commentId: 8001, body: mustFixBodyStr });
  const niceToHave = threadNode({ id: "THREAD_NTH", path: "src/naming.mjs", line: 4, commentId: 8002, body: niceToHaveBodyStr });

  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [CASING.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [mustFix, niceToHave] }),
      // The disposition pass resolves ONLY the judge-deferred nice-to-have
      // (the must-fix is unjudged and never defers).
      ...deferralCommentEntries(9500),
      getReviewCommentEntry(8002, niceToHaveBodyStr),
      patchReviewCommentEntry(8002),
      postReplyEntry(8002, { id: 7800 }),
      resolveThreadEntry("THREAD_NTH"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      // 2 unresolved gate-authored threads pre-defer, 1 resolved => 1 remains.
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.followUpIssueNumber, 9500);
    },
  ));
});

// ---------------------------------------------------------------------------
// Folded filing. A finding below the inline floor
// (upsert-checkpoint-verdict.mjs's renderVerdictDetailsBlock) never gets a
// thread of its own; its operator-visible lows join the round's ONE batched
// deferral comment directly from the ledger (linked spec issue target only; a
// PR target posts no comment).
// ---------------------------------------------------------------------------

test("#2263: an operator-visible folded low is listed in ONE deferral comment, with no gate-authored thread of its own", async () => {
  const finding = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [] }),
      ...deferralCommentEntries(9600, { contains: [fingerprintFinding(finding)] }),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0, "a folded finding never had a thread to resolve");
      assert.equal(result.unresolvedGateThreadCount, 0, "a folded finding never enters the gate-authored thread count");
      assert.equal(result.foldedFiled, 1);
      assert.equal(result.followUpIssueNumber, 9600);
    },
  ));
});

test("a folded deferred nit stays out of the deferral comment while a folded deferred operator-visible low enters it", async () => {
  const low = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "defer" };
  const nit = { severity: "nit", angle: "style", summary: "trailing whitespace", judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [low, nit] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [] }),
      ...deferralCommentEntries(9600, { contains: [fingerprintFinding(low)], notContains: [fingerprintFinding(nit)] }),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.foldedFiled, 1);
    },
  ));
});

test("#2263: an unjudged nit and an unjudged low fold with no filing: no deferral-comment calls at all", async () => {
  const nitFinding = { severity: "nit", angle: "style", summary: "trailing whitespace" };
  const quietLowFinding = { severity: "low", angle: "naming", summary: "casing nit in a local constant" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [nitFinding, quietLowFinding] }), (ledgerPath) => withGhStub(
    // No deferralCommentEntries here: an all-unfileable folded batch must
    // never even look up the comment target.
    roundEntries({ threads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.foldedFiled, 0);
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

test("an operator-visible folded low the judge disposed act is not listed — no deferral-comment calls", async () => {
  const finding = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "act" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.foldedFiled, 0);
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

for (const [label, dispositions] of [["act + defer", ["act", "defer"]], ["missing + defer", [undefined, "defer"]]]) {
  test(`an operator-visible folded low whose duplicate-fingerprint ledger entries disagree (${label}) is not listed`, async () => {
    const base = { severity: "low", summary: "casing nit in a local constant", operatorVisible: true };
    const findings = [
      { ...base, angle: "naming", judgeDisposition: dispositions[0] },
      { ...base, angle: "scope", judgeDisposition: dispositions[1] },
    ];
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
      roundEntries({ threads: [] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.foldedFiled, 0);
        assert.equal(result.followUpIssueNumber, undefined);
      },
    ));
  });
}

test("#2263: re-running the folded filing does not re-append a fingerprint the target already lists (idempotency)", async () => {
  const finding = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "defer" };
  const fp = fingerprintFinding(finding);
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [] }),
      prViewEntry([9500]),
      targetCommentsEntry(9500, [{ body: deferralFromPr(`- \`${fp}\` **low** (\`naming\`): casing nit in a local constant`) }]),
      // No appendFollowUpIssueEntry: the fingerprint is already listed.
      ...releaseEntries(9500, { listed: [{ body: deferralFromPr(`- \`${fp}\` **low** (\`naming\`): casing nit in a local constant`) }], posted: false }),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.foldedFiled, 0);
      assert.equal(result.followUpIssueNumber, 9500, "still reports the comment target");
    },
  ));
});

// Folded and thread deferrals of one round share ONE batched comment.
test("#2263: folded and thread deferrals of one round go in ONE batched comment", async () => {
  const wfnBody2 = `${buildFindingMarker({ fp: NPLUS1.fp, severity: "worth-fixing-now", angle: "perf", round: 4 })}\n**medium** (\`perf\`): n+1 query — judge: defer`;
  const threadFinding = threadNode({ id: "THREAD_MEDIUM", path: "src/perf.mjs", line: 9, commentId: 6300, body: wfnBody2 });
  const foldedFinding = { severity: "low", angle: "naming", summary: "casing nit in a local constant", operatorVisible: true, judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [foldedFinding, NPLUS1.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [threadFinding] }),
      ...deferralCommentEntries(9700, { contains: [NPLUS1.fp, fingerprintFinding(foldedFinding)] }),
      getReviewCommentEntry(6300, wfnBody2),
      patchReviewCommentEntry(6300),
      postReplyEntry(6300, { id: 7400 }),
      resolveThreadEntry("THREAD_MEDIUM"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 1);
      assert.equal(result.foldedFiled, 1);
      assert.equal(result.followUpIssueNumber, 9700);
      // ADR 3892: the target came from the closing relationship, so the result reports the release.
      assert.deepEqual(result.closingRelationship, { issue: 9700, released: true, reason: null, recovery: null });
    },
  ));
});


// An act with remedyKind evidence_only never reaches the fixer, but it is still
// an act: the judge did not defer it, so the thread is never deferred.
test("a prior-ledger act with remedyKind evidence_only is replied to and resolved with no stamp", async () => {
  const finding = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated" };
  const fp = fingerprintFinding(finding);
  const thread = openWfnThread({ commentId: 6002, fp });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      { ...postReplyEntry(6002, { id: 7002 }), assertStdinIncludes: ["evidence-only remedy", "no file change"] },
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...finding, judgeDisposition: "act", remedyKind: "evidence_only", judgeRationale: "no file change" }] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.evidenceOnlyClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

// A full-phase fix pass resolves no thread, so a later round that judged the fix closes the prior-round code act thread.
// repoRoot becomes a git repo with commit A (the act round); `history` then builds the current head B ("fix" = a PR commit, "merge" = a
// base merge). M is the head after the first step. The prior act ledger sits at priorHead: A, B, R (a rewritten commit) or X (not in the repo).
const FIXED_ACT_FINDING = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated" };
const FRESH_PERF = { perAngle: [{ angle: "perf", reviewer: "review-a" }] };

// carried: { from: "A" | "M", verdict, midFindings } carries the angle from the act head A or from a middle head M whose
// clean ledger sits between the act ledger and the current head (the PR 3846 shape, ADR 3852).
async function fixedActCase({ priorHead = "A", priorExtra = {}, priorFinding = {}, verdict = "findings_present", provenance = FRESH_PERF, ledgerFindings = [], threads, ambiguousSibling = false, gate = "draft_gate", angle, carried, sameHeadAct = false, history = carried?.from === "M" ? ["fix", "fix"] : ["fix"] }, check) {
  const actFinding = angle ? { ...FIXED_ACT_FINDING, angle } : FIXED_ACT_FINDING;
  if (angle) provenance = { perAngle: [{ angle, reviewer: "review-a" }] };
  const thread = threads ?? [openWfnThread({ commentId: 6004, fp: fingerprintFinding(actFinding), angle })];
  const replyIncludes = ["did not raise it again", ...(check.replyIncludes ?? [])];
  await withLedgerFile(makeLedger({ gate }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory(gate, 4), threads: thread }),
      ...(check.closes ? [{ ...postReplyEntry(6004, { id: 7004 }), assertStdinIncludes: replyIncludes }, resolveThreadEntry("THREAD_D")] : []),
      // Another disposition pass (evidence-only or reject) closes the thread; the fixed-act pass must not.
      ...(check.otherPassCloses ? [postReplyEntry(6004, { id: 7004 }), resolveThreadEntry("THREAD_D")] : []),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      initGitFixture(repoRoot);
      const a = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      const heads = history.map((step) => {
        if (step === "merge") mergeBaseBranch(repoRoot);
        else runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", step]);
        return runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      });
      const b = heads.at(-1);
      const m = heads[0];
      if (check.repliesWithMidHead) replyIncludes.push(`head ${m}`);
      if (carried) {
        const entry = { angle: angle ?? "perf", carriedFromHead: carried.from === "A" ? a : m, carriedVerdict: carried.verdict ?? "clean" };
        const fresh = { angle: entry.angle, reviewer: "review-a" };
        provenance = { perAngle: [...(carried.afterFresh ? [fresh, entry] : carried.beforeFresh ? [entry, fresh] : [entry]), ...(carried.extra ?? [])] };
      }
      await writeFile(ledgerPath, JSON.stringify(makeLedger({ gate, headSha: b, verdict, provenance, findings: ledgerFindings })), "utf8");
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      const headOf = { A: a, B: b, R: rewrittenCommit(repoRoot), X: "c".repeat(40), none: undefined }[priorHead];
      await writeFile(
        path.join(findingsDir, `${gate}-${a}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate, headSha: headOf, verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...actFinding, judgeDisposition: "act", judgeRationale: "fix it", ...priorFinding }], ...priorExtra }),
        "utf8",
      );
      if (carried?.from === "M") {
        await writeFile(path.join(findingsDir, `${gate}-${m}.json`), JSON.stringify({ repo: REPO, pr: PR, gate, headSha: m, verdict: "clean", loggedAt: "2026-09-11T00:00:00.000Z", findings: carried.midFindings ?? [] }), "utf8");
      }
      if (sameHeadAct) {
        await writeFile(path.join(findingsDir, `${gate}-${b}.round-1.json`), JSON.stringify({ repo: REPO, pr: PR, gate, headSha: b, verdict: "findings_present", loggedAt: "2026-09-12T00:00:00.000Z", findings: [{ ...actFinding, judgeDisposition: "act", judgeRationale: "fix it" }] }), "utf8");
      }
      if (ambiguousSibling) {
        await writeFile(path.join(findingsDir, `${gate}-${a}.round-2.json`), JSON.stringify({ repo: REPO, pr: PR, gate, headSha: a, verdict: "findings_present", findings: [{ ...FIXED_ACT_FINDING, judgeDisposition: "reject", judgeRationale: "no" }] }), "utf8");
      }
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      await check.assert(result);
    },
  ));
}

const closesWith = (closed) => ({ closes: closed === 1, assert: (result) => { assert.equal(result.fixedActClosed, closed); assert.equal(result.unresolvedGateThreadCount, 1 - closed); } });

test("draft verification plans both member angles and closes only after fresh coverage", async () => {
  const checklist = { ...FIXED_ACT_FINDING, angle: "pr-checklist", files: ["cache.mjs"], line: 12, defectKey: "AC2", summary: "Missing cache metadata" };
  const markers = [FIXED_ACT_FINDING, checklist].map((finding) => ({ ...finding, fp: fingerprintFinding(finding) }));
  const headSha = "b".repeat(40);
  const olderHead = "a".repeat(40);
  const root = threadNode({ id: "THREAD_D", commentId: 6004, body: markers.map(({ fp, angle }) => wfnBody(fp, 1, "act", angle)).join("\n") });
  const second = { ...FIXED_ACT_FINDING, summary: "missing cache metadata" };
  const separate = threadNode({ id: "THREAD_E", commentId: 6005, body: wfnBody(fingerprintFinding(second), 1, "act", second.angle) });
  const unrelated = threadNode({ id: "THREAD_F", commentId: 6006, body: root.comments.nodes[0].body, author: "another-maintainer" });
  const review = { id: "REVIEW_A", body: `<!-- dev-loops:gate-findings-review pre_approval_gate ${olderHead} round=1 -->` };
  root.comments.nodes[0].pullRequestReview = review;
  separate.comments.nodes[0].pullRequestReview = review;
  const stateEntry = (head = headSha) => ({
    assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid,isDraft,state,body"],
    stdout: JSON.stringify({ headRefOid: head, isDraft: true, state: "OPEN", body: "Reviewed PR" }),
  });
  const expectedReasons = {
    "lost-marker": "thread_changed", "lost-sibling": "thread_changed",
    unkeyed: "finding_recurred", "one-key": "finding_recurred",
    reworded: "finding_recurred", pr_bod: "prior_act_unverified", pr_body: "prior_act_unverified", evidence_only: "prior_act_unverified",
    "missing-angle": "angle_not_reviewed", recurrence: "finding_recurred", "head-moved": "head_changed",
    "wrong-gate": "prior_act_unverified", "same-head": "prior_act_unverified", "missing-act": "prior_act_unverified",
    carried: "angle_not_reviewed", "unreadable-newer-log": "prior_act_unverified",
    "truncated-newer-log": "prior_act_unverified", "invalid-newer-log": "prior_act_unverified",
    "malformed-member": "prior_act_unverified", "edited-after-reply": "thread_changed",
    "short-member": "prior_act_unverified", "truncated-member": "prior_act_unverified", "edited-before-reply": "thread_changed",
    "no-summary": "close_failed",
  };
  // A dispatch plan of another PR, repository, head or round still refuses — "older-emission" above already covers the round case.
  const rejectedEvidence = ["standalone-review", "older-emission", "known-findings", "prior-dispositions", "wrong-repo-plan", "wrong-pr-plan", "wrong-head-plan"];
  for (const mode of ["plan", "close", "other-file", "resolved", "resolved-before-reply", "existing-reply", "duplicate", "string-pr", ...rejectedEvidence, ...Object.keys(expectedReasons)]) {
    const original = root.comments.nodes[0].body;
    const plannedRoot = mode === "no-summary" ? threadNode({
      id: "THREAD_D", commentId: 6004, body: original.split("\n").filter((line) => line.startsWith("<!--")).join("\n"),
    }) : mode === "lost-marker" ? threadNode({
      id: "THREAD_D", commentId: 6004, body: buildFindingMarker({ fp: markers[1].fp, severity: "medium", angle: "pr-checklist", round: 1 }),
    }) : mode.endsWith("-member") ? threadNode({
      id: "THREAD_D", commentId: 6004, body: mode === "malformed-member"
        ? original.replace("angle=pr-checklist round=1", "angle=pr-checklist round=broken")
        : original.replace(/\w{16}(?= severity=\S+ angle=pr-checklist)/, mode === "short-member" ? "abc123" : "0123456789abcde"),
    }) : root;
    plannedRoot.comments.nodes[0].pullRequestReview = review;
    const plannedNodes = [plannedRoot, separate, unrelated];
    if (mode === "duplicate") {
      for (const [i, body] of ["", review.body.replace("pre_approval_gate", "draft_gate")].entries()) {
        const duplicate = threadNode({ id: `OTHER_${i}`, commentId: 6010 + i, body: original });
        duplicate.comments.nodes[0].pullRequestReview = { id: `OTHER_REVIEW_${i}`, body };
        plannedNodes.push(duplicate);
      }
    }
    const listing = structuredClone(plannedNodes).map((node) => ({ ...node, isResolved: mode === "resolved" }));
    if (mode === "lost-marker") listing[0].comments.nodes[0].body = plannedRoot.comments.nodes[0].body.replace("round=1", "round=x");
    if (mode === "lost-sibling") listing[0].comments.nodes[0].body = original.split("\n").slice(0, 2).join("\n");
    const freshAngles = markers.slice(0, mode === "missing-angle" ? 1 : 2).map(({ angle }) => ({
      angle, dispatchId: angle,
      ...(mode === "carried" && angle === "pr-checklist" ? { carriedFromHead: olderHead, carriedVerdict: "clean" } : {}),
    }));
    const fresh = { ...checklist, summary: "Cache metadata absent", defectKey: undefined };
    const findings = ({
      recurrence: [checklist],
      reworded: [{ ...fresh, line: 13, defectKey: "AC2" }],
      close: [{ ...fresh, defectKey: "AC3" }],
      unkeyed: [fresh],
      "one-key": [fresh],
      "other-file": [{ ...fresh, files: ["other.mjs"], summary: "Other defect" }],
    })[mode] ?? [];
    const evidence = makeLedger({
      gate: "review", headSha, verdict: findings.length ? "findings_present" : "clean", executionMode: "fanout_fanin",
      roundIdentity: { completed: true, roundId: "verification-round" },
      prBodySha256: prBodySha256("Reviewed PR"), provenance: { perAngle: freshAngles, distinctReviewers: freshAngles.length },
      findings,
    });
    const closeBoth = ["close", "other-file", "resolved-before-reply", "existing-reply", "duplicate", "string-pr"].includes(mode);
    const closeSeparate = closeBoth || mode.startsWith("lost-") || mode.endsWith("-member") || expectedReasons[mode] === "finding_recurred" || ["missing-angle", "carried", "edited-after-reply", "edited-before-reply", "no-summary"].includes(mode);
    const edited = structuredClone(root);
    edited.comments.nodes[0].body += "\nchanged";
    const reply = `<!-- dev-loops:verified-pre-approval ${headSha} ${evidence.prBodySha256} ${markers[0].fp} -->\n`
      + `Verified at draft head ${headSha}. The scoped review did not raise these findings again:\n`
      + markers.map(({ fp, angle }) => `- ${fp} (${angle}), judged act in pre-approval at ${olderHead}.`).join("\n");
    const replied = threadNode({ id: "THREAD_D", commentId: 6004, body: original,
      replies: [{ body: reply, author: AUTHENTICATED_LOGIN, commentId: 6007 }] });
    replied.comments.nodes[0].pullRequestReview = review;
    await withLedgerFile(evidence, (ledgerPath) => withGhStub([
      stateEntry(), userEntry(), threadsEntry(plannedNodes), threadsEntry(plannedNodes),
      ...(mode === "plan" ? [] : [stateEntry(), userEntry(), threadsEntry(listing), threadsEntry(listing)]),
      ...(mode === "edited-before-reply" ? [stateEntry(), threadsEntry([edited, separate, unrelated])] : []),
      ...(mode === "resolved-before-reply" ? [stateEntry(), threadsEntry([{ ...root, isResolved: true }, separate, unrelated])] : []),
      ...(mode === "existing-reply" ? [stateEntry(), threadsEntry([replied, separate, unrelated]), resolveThreadEntry("THREAD_D")] : []),
      ...(["close", "other-file", "edited-after-reply", "duplicate", "string-pr"].includes(mode) ? [
        stateEntry(), threadsEntry(listing),
        { ...postReplyEntry(6004), assertStdinIncludes: [headSha, olderHead, "pr-checklist", markers[1].fp] },
        stateEntry(),
        ...(closeBoth ? [threadsEntry(listing), resolveThreadEntry("THREAD_D")] : [threadsEntry([
          edited,
          separate, unrelated,
        ])]),
      ] : []),
      ...(closeSeparate ? [stateEntry(), threadsEntry(listing), postReplyEntry(6005), stateEntry(), threadsEntry(listing), resolveThreadEntry("THREAD_E")] : []),
      ...(mode === "head-moved" ? [stateEntry("c".repeat(40)), stateEntry("c".repeat(40))] : []),
    ], async ({ env, ghCommand, runChild, repoRoot }) => {
      const tmpRoot = path.join(repoRoot, "tmp");
      const dir = path.join(tmpRoot, "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(dir, { recursive: true });
      const priorGate = mode === "wrong-gate" ? "draft_gate" : "pre_approval_gate";
      const actHead = mode === "same-head" ? headSha : olderHead;
      if (mode !== "missing-act") await writeSealed(path.join(dir, `${priorGate}-${actHead}.json`), JSON.stringify(makeLedger({
        gate: priorGate, headSha: actHead, findings: [...markers, second].map((finding) => ({
          ...finding, ...(mode === "unkeyed" || mode === "other-file" ? { defectKey: undefined } : {}),
          judgeDisposition: "act", ...(["pr_body", "pr_bod", "evidence_only"].includes(mode) ? { remedyKind: mode } : {}),
        })),
      })));
      await writeSealed(ledgerPath, JSON.stringify(evidence));
      const args = ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", headSha, "--tmp-root", tmpRoot];
      const runtime = { env, ghCommand, runChild, repoRoot };
      const planResult = await closeGateFindings(parseCloseGateFindingsCliArgs(args), runtime);
      if (mode === "plan") {
        assert.deepEqual(planResult.angles, ["perf", "pr-checklist"]);
        return;
      }
      const currentLog = path.join(dir, `pre_approval_gate-${headSha}.json`);
      if (mode === "unreadable-newer-log") await mkdir(currentLog);
      if (mode === "truncated-newer-log") await writeFile(currentLog, "{");
      if (mode === "invalid-newer-log") await writeFile(currentLog, "{}");
      const scope = { repo: REPO, pr: PR, headSha };
      const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(scope));
      const receipt = JSON.parse(await readSealed(receiptPath));
      await writeFile(path.resolve(repoRoot, buildGateEmitPlanPath({ ...scope, gate: "review" })), JSON.stringify({
        ...scope,
        // The plan's own repo/pr/headSha fields (not its file path, which stays at the real scope so the
        // reader finds it) carry another identity; a string pr at the same identity ("string-pr") still accepts.
        ...(mode === "wrong-repo-plan" ? { repo: "other/repo" } : {}),
        ...(mode === "wrong-pr-plan" ? { pr: PR + 1 } : {}),
        ...(mode === "string-pr" ? { pr: "042" } : {}),
        ...(mode === "wrong-head-plan" ? { headSha: "f".repeat(40) } : {}),
        gate: "review", roundId: mode === "older-emission" ? "newer-round" : evidence.roundIdentity.roundId,
        ...(mode === "standalone-review" ? {} : { preApprovalVerificationId: receipt.id }),
        units: freshAngles.map(({ angle, dispatchId }) => ({
          angles: [angle], executionIdentity: dispatchId, workOrder: { requiredReads: [
            { kind: "pr-body", sha256: evidence.prBodySha256 },
            ...(["known-findings", "prior-dispositions"].includes(mode) ? [{ kind: mode }] : []),
          ] },
        })),
      }));
      args.push("--ledger", ledgerPath);
      if (rejectedEvidence.includes(mode)) {
        await assert.rejects(() => closeGateFindings(parseCloseGateFindingsCliArgs(args), runtime), /verification round/);
        return;
      }
      const result = await closeGateFindings(parseCloseGateFindingsCliArgs(args), runtime);
      assert.equal(result.fixedActClosed, closeBoth ? 2 : closeSeparate ? 1 : 0, mode);
      // An unreadable marker (lost-marker) never counts as closed.
      const count = mode === "duplicate" ? 4 : 2;
      assert.equal(result.unresolvedGateThreadCount, mode === "resolved" ? 0 : count - result.fixedActClosed, mode);
      if (mode === "duplicate") assert.deepEqual(receipt.threads.map(({ id }) => id), ["THREAD_D", "THREAD_E"]);
      if (mode.startsWith("lost-")) {
        const expected = mode === "lost-marker" ? [markers[1]] : markers;
        assert.deepEqual(result.unverified.map(({ threadId, fingerprint, angle, reason, recovery }) =>
          [threadId, fingerprint, angle, reason, Boolean(recovery)]),
          expected.map(({ fp, angle }) => ["THREAD_D", fp, angle, "thread_changed", true]));
      }
      assert.ok(result.unverified.every(({ threadId }) => threadId !== "THREAD_F"), mode);
      if (expectedReasons[mode]) {
        const entry = result.unverified.find((item) => item.reason === expectedReasons[mode]);
        assert.ok(entry?.recovery, mode);
        assert.equal(entry.threadId, "THREAD_D");
        assert.ok(entry.angle && entry.fingerprint);
        if (mode.endsWith("-member")) assert.equal(entry.angle, "pr-checklist");
      }
    }));
  }
});

// verify-pre-approval-acts must accept the "review" gate dispatch plan the real
// emit-fanout-dispatch.mjs writes, not only a hand-written fixture.
test("verify-pre-approval-acts closes a fixed thread using the plan emit-fanout-dispatch.mjs itself wrote", async () => {
  const angle = "threat-model";
  const olderHead = "a".repeat(40);
  const finding = { severity: "worth-fixing-now", angle, summary: "stale cache not invalidated" };
  const fp = fingerprintFinding(finding);
  const review = { id: "REVIEW_A", body: `<!-- dev-loops:gate-findings-review pre_approval_gate ${olderHead} round=1 -->` };
  const root = threadNode({ id: "THREAD_D", commentId: 6004, body: wfnBody(fp, 1, "act", angle) });
  root.comments.nodes[0].pullRequestReview = review;
  const stateEntry = () => ({
    assertArgs: ["pr", "view", String(PR), "--repo", REPO, "--json", "headRefOid,isDraft,state,body"],
    stdout: JSON.stringify({ headRefOid: HEAD_SHA, isDraft: true, state: "OPEN", body: "Reviewed PR" }),
  });
  await withGhStub([
    stateEntry(), userEntry(), threadsEntry([root]), threadsEntry([root]),
    stateEntry(), userEntry(), threadsEntry([root]), threadsEntry([root]),
    stateEntry(), threadsEntry([root]),
    { ...postReplyEntry(6004), assertStdinIncludes: [HEAD_SHA, olderHead, angle, fp] },
    stateEntry(),
    threadsEntry([root]), resolveThreadEntry("THREAD_D"),
  ], async ({ env, ghCommand, runChild, repoRoot }) => {
    const tmpRoot = path.join(repoRoot, "tmp");
    const findingsDir = path.join(tmpRoot, "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
    await mkdir(findingsDir, { recursive: true });
    await writeSealed(path.join(findingsDir, `pre_approval_gate-${olderHead}.json`), JSON.stringify(makeLedger({
      gate: "pre_approval_gate", headSha: olderHead,
      findings: [{ ...finding, fp, judgeDisposition: "act" }],
    })));
    const runtime = { env, ghCommand, runChild, repoRoot };
    const planArgs = ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--tmp-root", tmpRoot];
    const planResult = await closeGateFindings(parseCloseGateFindingsCliArgs(planArgs), runtime);
    assert.deepEqual(planResult.angles, [angle]);
    const scope = { repo: REPO, pr: PR, headSha: HEAD_SHA };
    const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(scope));
    const receipt = JSON.parse(await readSealed(receiptPath));
    // The real writer (not a hand-written fixture): seed a minimal gate-context
    // input and let emit-fanout-dispatch.mjs itself produce the "review" round's
    // dispatch plan, including its own `pr` field, exactly as a real
    // verification round would.
    const contextPath = path.resolve(repoRoot, buildGateContextPath({ ...scope, gate: "review", tmpRoot }));
    await mkdir(path.dirname(contextPath), { recursive: true });
    await writeFile(buildGateBriefingPrefixPath({ ...scope, gate: "review", tmpRoot }), "## Invariant prefix\n", "utf8");
    await writeFile(buildGateBriefingVolatilePath({ ...scope, gate: "review", tmpRoot }), "# volatile tail\n", "utf8");
    await writeFile(contextPath, JSON.stringify({
      fanout: { groups: [{ name: angle, angles: [angle] }] },
      requiredReads: [{ kind: "pr-body", sha256: receipt.prBodySha256 }],
      preApprovalVerificationId: receipt.id,
    }), "utf8");
    const previousCwd = process.cwd();
    process.chdir(repoRoot);
    let emitStatus;
    try {
      emitStatus = await emitFanoutDispatchMain(
        ["--repo", REPO, "--pr", String(PR), "--gate", "review", "--head-sha", HEAD_SHA, "--tmp-root", tmpRoot],
        { roundId: "r1-deadbeef" },
      );
    } finally {
      process.chdir(previousCwd);
    }
    assert.equal(emitStatus, 0);
    const planPath = buildGateEmitPlanPath({ ...scope, gate: "review", tmpRoot });
    const dispatchPlan = JSON.parse(await readFile(planPath, "utf8"));
    // The real emitter's own plan carries a numeric pr, in the written file.
    assert.equal(typeof dispatchPlan.pr, "number", "the real emitter writes a numeric pr");
    const unit = dispatchPlan.units.find((u) => u.angles.includes(angle));
    assert.ok(unit, "the emitted plan carries a unit for the verified angle");
    const ledgerDoc = makeLedger({
      gate: "review", headSha: HEAD_SHA, verdict: "clean", executionMode: "fanout_fanin",
      roundIdentity: { completed: true, roundId: dispatchPlan.roundId },
      prBodySha256: receipt.prBodySha256,
      provenance: { perAngle: [{ angle, dispatchId: unit.executionIdentity }], distinctReviewers: 1 },
      findings: [],
    });
    const ledgerPath = path.join(tmpRoot, "verify-ledger.json");
    await writeSealed(ledgerPath, JSON.stringify(ledgerDoc));
    const closeArgs = ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--tmp-root", tmpRoot, "--ledger", ledgerPath];
    const result = await closeGateFindings(parseCloseGateFindingsCliArgs(closeArgs), runtime);
    assert.equal(result.fixedActClosed, 1);
    assert.equal(result.unresolvedGateThreadCount, 0);
  });
});

test("a prior-ledger code act at an ancestor head that the current ledger does not raise again is replied to and resolved", async () => {
  await fixedActCase({}, closesWith(1));
});

test("a prior-ledger code act of a pre_approval_gate round is replied to and resolved", async () => {
  await fixedActCase({ gate: "pre_approval_gate", angle: "threat-model" }, closesWith(1));
});

test("a prior-ledger code act at a head that is no ancestor of the current head (after a rebase) is replied to and resolved", async () => {
  await fixedActCase({ priorHead: "R" }, closesWith(1));
});

const leavesOpenWithoutFailure = { closes: false, assert: (result) => { closesWith(0).assert(result); assert.deepEqual(result.dispositionFailures ?? [], []); } };

test("the fixed-act close leaves a thread open when only a base merge follows the act head", async () => {
  await fixedActCase({ history: ["merge"] }, leavesOpenWithoutFailure);
});

test("the fixed-act close resolves a thread when a PR commit is followed by a base merge", async () => {
  await fixedActCase({ history: ["fix", "merge"] }, closesWith(1));
});

test("the fixed-act close resolves a thread when a base merge is followed by a PR commit", async () => {
  await fixedActCase({ history: ["merge", "fix"] }, closesWith(1));
});

test("the fixed-act close leaves a carried-clean thread open when only a base merge precedes the carried head", async () => {
  await fixedActCase({ verdict: "clean", carried: { from: "M" }, history: ["merge", "fix"] }, leavesOpenWithoutFailure);
});

test("the fixed-act close leaves a thread open and records the fetch recovery when git cannot read the range", async () => {
  await fixedActCase({ priorHead: "X" }, {
    closes: false,
    assert: (result) => {
      closesWith(0).assert(result);
      assert.match(result.dispositionFailures[0].error, /cannot read the range c{40}\.\.[0-9a-f]{40}.*git fetch origin c{40} [0-9a-f]{40}.*run the same close again/);
    },
  });
});

const FIXED_ACT_LEAVE_OPEN = [
  ["the act ledger sits at the current head", { priorHead: "B" }],
  ["the act ledger records no head", { priorHead: "none" }],
  ["the current round is blocked", { verdict: "blocked" }],
  ["the current round has no provenance for the angle", { provenance: null }],
  ["the angle is carried with no carriedVerdict", { provenance: { perAngle: [{ angle: "perf", carriedFromHead: "a".repeat(40) }] } }],
  ["the current ledger raises the finding again", { ledgerFindings: [{ ...FIXED_ACT_FINDING, judgeDisposition: "act" }] }],
  ["the prior act carries remedyKind evidence_only", { priorFinding: { remedyKind: "evidence_only" } }, true],
  ["the prior disposition is reject", { priorFinding: { judgeDisposition: "reject" } }, true],
  ["the thread is from another author", { threads: [openWfnThread({ commentId: 6004, fp: fingerprintFinding(FIXED_ACT_FINDING), author: "someone-else" })] }],
];
for (const [name, options, otherPassCloses = false] of FIXED_ACT_LEAVE_OPEN) {
  test(`the fixed-act close ${otherPassCloses ? "does not close the thread" : "leaves the thread open"} when ${name}`, async () => {
    await fixedActCase(options, { closes: false, otherPassCloses, assert: (result) => { assert.equal(result.fixedActClosed, 0); assert.deepEqual(result.dispositionFailures ?? [], []); if (!otherPassCloses) assert.equal(result.evidenceOnlyClosed, 0); } });
  });
}

// ADR 3852: an angle carried clean from a head after the act round counts as reviewed at that head.
test("the fixed-act close resolves a thread whose angle the clean round carried clean from a later head, and the reply names that head", async () => {
  await fixedActCase({ verdict: "clean", carried: { from: "M" } }, { ...closesWith(1), repliesWithMidHead: true });
});

// A carried entry after a fresh entry for the same angle never overwrites the fresh review head: the mid ledger acts on the fingerprint, so an overwrite would keep the thread open.
test("the fixed-act close keeps the fresh review head when a carried entry for the same angle follows it", async () => {
  await fixedActCase({ verdict: "clean", carried: { from: "M", afterFresh: true, midFindings: [{ ...FIXED_ACT_FINDING, judgeDisposition: "act", judgeRationale: "fix it" }] } }, closesWith(1));
});

// A fresh entry after a carried entry for the same angle overwrites the carried head (ADR 3852 decision 4): the mid ledger acts on the fingerprint, so keeping the carried head would leave the thread open.
test("the fixed-act close uses the fresh review head when a fresh entry for the same angle follows a carried entry", async () => {
  await fixedActCase({ verdict: "clean", carried: { from: "M", beforeFresh: true, midFindings: [{ ...FIXED_ACT_FINDING, judgeDisposition: "act", judgeRationale: "fix it" }] } }, closesWith(1));
});

const FIXED_ACT_CARRIED_LEAVE_OPEN = [
  ["the carried head is the act round's own head", { carried: { from: "A" } }],
  ["the carried verdict is not clean", { carried: { from: "M", verdict: "findings_present" } }],
  ["the carried head's ledger carries the fingerprint as act", { carried: { from: "M", midFindings: [{ ...FIXED_ACT_FINDING, judgeDisposition: "act", judgeRationale: "fix it" }] } }],
  ["a same-head act ledger written after the carried head's ledger exists", { carried: { from: "M" }, sameHeadAct: true }],
  ["the carried head is not a full hex SHA", { provenance: { perAngle: [{ angle: "perf", carriedFromHead: "HEAD~1", carriedVerdict: "clean" }] } }],
  ["the carried head is a short hex value", { provenance: { perAngle: [{ angle: "perf", carriedFromHead: "abc1234", carriedVerdict: "clean" }] } }],
];
for (const [name, options] of FIXED_ACT_CARRIED_LEAVE_OPEN) {
  test(`the fixed-act close leaves the thread open when ${name}`, async () => {
    await fixedActCase({ verdict: "clean", ...options }, { closes: false, assert: (result) => { assert.equal(result.fixedActClosed, 0); assert.equal(result.unresolvedGateThreadCount, 1); assert.deepEqual(result.dispositionFailures ?? [], []); } });
  });
}

// Issue 3723: the fixed-act close no longer skips a question act thread.
test("the fixed-act close closes a prior-act question thread like any other act thread", async () => {
  const fp = fingerprintFinding(FIXED_ACT_FINDING);
  const body = `${buildFindingMarker({ fp, severity: "question", angle: "perf", round: 1 })}\n**question** (\`perf\`): why is the cache stale?`;
  const thread = threadNode({ id: "THREAD_D", isResolved: false, path: "src/cache.mjs", line: 9, commentId: 6004, body, author: AUTHENTICATED_LOGIN });
  await fixedActCase({ threads: [thread] }, closesWith(1));
});

test("the fixed-act close leaves a merged thread open for a malformed checklist fingerprint", async () => {
  for (const fp of ["abc123", "0123456789abcde"]) {
    const body = wfnBody(fingerprintFinding(FIXED_ACT_FINDING), 1, "act", "perf")
      + `\n<!-- dev-loops:finding ${fp} severity=medium angle=pr-checklist round=1 -->`;
    await fixedActCase({ threads: [threadNode({ id: "THREAD_D", commentId: 6004, body })] }, {
      closes: false, assert(result) {
        closesWith(0).assert(result);
        assert.deepEqual(result.dispositionFailures.map((failure) => failure.commentId), [6004]);
      },
    });
  }
});

test("the fixed-act close leaves a merged thread open when one member is raised again", async () => {
  const other = { severity: "worth-fixing-now", angle: "perf", summary: "second member claim" };
  const thread = mergedThread({ fp: fingerprintFinding(FIXED_ACT_FINDING) }, { fp: fingerprintFinding(other) }, { id: "THREAD_MERGED_FIXED", commentId: 6004 });
  // The prior ledger acts on both members, so only the re-raise loop keeps the thread open.
  const priorActs = [FIXED_ACT_FINDING, other].map((f) => ({ ...f, judgeDisposition: "act", judgeRationale: "fix it" }));
  await fixedActCase({ threads: [thread], priorExtra: { findings: priorActs }, provenance: { perAngle: [{ angle: "perf", reviewer: "review-a" }, { angle: "correctness", reviewer: "review-b" }] }, ledgerFindings: [{ ...other, judgeDisposition: "act" }] }, { closes: false, assert: (result) => { assert.equal(result.fixedActClosed, 0); assert.deepEqual(result.dispositionFailures ?? [], []); } });
});

// Each member is checked against its own angle's review head: perf is carried clean from M, correctness (re-raised as act at M) is fresh at the current head.
test("the fixed-act close checks a merged thread's members against their own angle's review head", async () => {
  const other = { severity: "worth-fixing-now", angle: "correctness", summary: "second member claim" };
  const body = `${buildFindingMarker({ fp: fingerprintFinding(FIXED_ACT_FINDING), severity: "worth-fixing-now", angle: "perf", round: 1 })}\n${buildFindingMarker({ fp: fingerprintFinding(other), severity: "worth-fixing-now", angle: "correctness", round: 1 })}\n**Problem:** merged`;
  const thread = threadNode({ id: "THREAD_D", commentId: 6004, body });
  const priorActs = [FIXED_ACT_FINDING, other].map((f) => ({ ...f, judgeDisposition: "act", judgeRationale: "fix it" }));
  await fixedActCase({ threads: [thread], verdict: "clean", priorExtra: { findings: priorActs }, carried: { from: "M", midFindings: [{ ...other, judgeDisposition: "act", judgeRationale: "fix it" }], extra: [{ angle: "correctness", reviewer: "review-b" }] } }, closesWith(1));
});

test("the fixed-act close leaves a thread open when the prior ledger lookup is ambiguous", async () => {
  // Two prior ledgers with no loggedAt that disagree on the disposition are undecidable.
  await fixedActCase({ priorExtra: { loggedAt: undefined }, ambiguousSibling: true }, { closes: false, assert: (result) => assert.equal(result.fixedActClosed, 0) });
});

test("the fixed-act close records a dispositionFailure for a thread with no valid root commentId", async () => {
  const thread = openWfnThread({ commentId: -1, fp: fingerprintFinding(FIXED_ACT_FINDING) });
  await fixedActCase({ threads: [thread] }, { closes: false, assert: (result) => { assert.equal(result.fixedActClosed, 0); assert.match(result.dispositionFailures[0].error, /fixed act thread THREAD_D has no valid root commentId/); } });
});

// An inline round has no provenance: it closes an act thread only on its own `addressed` record (priorItems) for that thread.
const SECOND_ACT = { severity: "worth-fixing-now", angle: "correctness", summary: "missing lock on write" };
const INLINE_ACTS = [FIXED_ACT_FINDING, SECOND_ACT];
const ACT_THREADS = INLINE_ACTS.map((f, i) => ({ id: `THREAD_${i}`, commentId: 6004 + i, finding: f }));
const UNLEDGERED_THREAD = { ...ACT_THREADS[0], member: { ...SECOND_ACT, summary: "no earlier ledger holds this" } };
const addressed = (i, evidence = `checked thread ${i} at the head`) => ({ id: `THREAD_${i}`, status: "addressed", evidence });
const inlineVerdict = (head, { gate = "pre_approval_gate", mode = "inline_single_agent", verdict = "clean", at = "2026-09-20T00:00:00Z", association = "MEMBER", login = "maintainer" } = {}) => ({
  id: Date.parse(at), updated_at: at, author_association: association, user: { login, type: "User" },
  body: renderGateReviewCommentBody({ gate, headSha: head, verdict, findingsSummary: "checked", nextAction: "proceed", executionMode: mode }),
});

// `rounds` are the current-head inline ledgers written in order; each one is followed by the close calls of `closes`.
async function inlineCase({ threads = [ACT_THREADS[0]], rounds = [{ priorItems: [addressed(0)] }], prior = {}, priorPriorItems, history = ["fix"], gate = "pre_approval_gate", comments = (head) => [inlineVerdict(head, { gate })], devloops, repeats = 1, focusItems }) {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-inline-"));
  try {
    initGitFixture(repoRoot);
    if (devloops) await writeFile(path.join(repoRoot, ".devloops"), devloops, "utf8");
    const a = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
    for (const step of history) {
      if (step === "merge") mergeBaseBranch(repoRoot);
      else runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", step]);
    }
    const head = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
    const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
    await mkdir(findingsDir, { recursive: true });
    await writeFile(path.join(findingsDir, `${gate}-${a}.json`), JSON.stringify(makeLedger({
      gate, headSha: a, executionMode: "inline_single_agent", ...(priorPriorItems ? { priorItems: priorPriorItems } : {}),
      findings: INLINE_ACTS.map((f) => ({ ...f, judgeDisposition: "act", judgeRationale: "fix it", ...prior })),
    })), "utf8");
    const ledgerPath = path.join(findingsDir, `${gate}-${head}.json`);
    const resolved = new Set();
    const results = [];
    let operatorFocusFile;
    if (focusItems) {
      operatorFocusFile = path.join(repoRoot, "focus.json");
      await writeFile(operatorFocusFile, JSON.stringify({ items: focusItems }), "utf8");
    }
    for (const round of rounds) {
      await writeFile(ledgerPath, JSON.stringify(makeLedger({ gate, headSha: head, verdict: "clean", executionMode: "inline_single_agent", ...round })), "utf8");
      for (let n = 0; n < repeats; n += 1) {
        const marker = (f) => buildFindingMarker({ fp: fingerprintFinding(f), severity: f.severity, angle: f.angle, round: 1 });
        const nodes = threads.map((t) => threadNode({ id: t.id, commentId: t.commentId, isResolved: resolved.has(t.id), body: `${[t.finding, t.member].filter(Boolean).map(marker).join("\n")}\n**worth-fixing-now** (\`${t.finding.angle}\`): ${t.finding.summary}${t.extra ? `\n${t.extra}` : ""}` }));
        const entries = roundEntries({ issueComments: comments(head, a), threads: nodes });
        // Each thread may take one reply and one resolve; the claims mock leaves them unused when the thread stays open.
        for (const t of threads) entries.push({ ...postReplyEntry(t.commentId, { id: t.commentId + 1000 }), matchByClaims: true }, resolveThreadEntry(t.id));
        const { runChild, calls } = makeGhMock(entries, { matchMode: "claims" });
        const result = await closeGateFindings({ ledgerPath, operatorFocusFile }, { env: runIdFreeEnv(), ghCommand: "gh", runChild, repoRoot });
        const replies = calls.filter((c) => c.args.some((arg) => arg.endsWith("/replies"))).map((c) => c.stdinText);
        for (const t of threads) if (calls.some((c) => c.args.some((arg) => arg.includes(t.id)))) resolved.add(t.id);
        results.push({ ...result, replies });
      }
    }
    return results;
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

const assertOpen = (result, open = 1) => {
  assert.equal(result.fixedActClosed, 0);
  assert.equal(result.unresolvedGateThreadCount, open);
  assert.deepEqual(result.replies, []);
};
const errorsOf = (result) => (result.dispositionFailures ?? []).map((f) => f.error);

test("inline round: every recorded act thread closes and each reply holds its evidence", async () => {
  const [result] = await inlineCase({ threads: ACT_THREADS, rounds: [{ priorItems: [addressed(0), addressed(1)] }] });
  assert.equal(result.fixedActClosed, 2);
  assert.equal(result.unresolvedGateThreadCount, 0);
  assert.match(result.replies[0], /checked thread 0 at the head/);
  assert.match(result.replies[1], /checked thread 1 at the head/);
});

for (const [name, devloops] of [["default settings", undefined], ["requireFanoutEvidence false", "version: 1\ngates:\n  requireFanoutEvidence: false\n"]]) {
  test(`inline round, ${name}: only the recorded one of two act threads closes`, async () => {
    const [result] = await inlineCase({ threads: ACT_THREADS, devloops });
    assert.equal(result.fixedActClosed, 1);
    assert.equal(result.unresolvedGateThreadCount, 1);
    assert.equal(result.replies.length, 1);
    assert.match(result.replies[0], /checked thread 0/);
  });
}

for (const [name, round] of [
  ["a not_addressed record", { priorItems: [{ ...addressed(0), status: "not_addressed" }] }],
  ["no priorItems", {}],
  ["an empty priorItems list", { priorItems: [] }],
  ["a record without evidence", { priorItems: [{ id: "THREAD_0", status: "addressed" }] }],
]) {
  test(`inline round: ${name} closes no thread`, async () => {
    const [result] = await inlineCase({ rounds: [round] });
    assertOpen(result);
  });
}

for (const [name, options] of [
  ["the current ledger repeats its fingerprint", { rounds: [{ priorItems: [addressed(0)], findings: [FIXED_ACT_FINDING] }] }],
  ["the prior disposition is reject", { prior: { judgeDisposition: "reject" } }],
  ["the prior act has remedyKind evidence_only", { prior: { remedyKind: "evidence_only" } }],
  ["the prior act has remedyKind pr_body", { prior: { remedyKind: "pr_body" } }],
]) {
  test(`inline round: a recorded thread is not closed by the fixed-act close when ${name}`, async () => {
    const [result] = await inlineCase(options);
    assert.equal(result.fixedActClosed, 0);
  });
}

// No record in these rounds: only the earlier-ledger check keeps the thread out of the report. Another pass may close it.
const currentAct = (judgeDisposition) => [{ findings: [{ ...FIXED_ACT_FINDING, judgeDisposition, judgeRationale: "judged again" }] }];
for (const [name, options] of [
  ["the prior disposition is reject", { prior: { judgeDisposition: "reject" }, rounds: [{}] }],
  ["the prior act has remedyKind evidence_only", { prior: { remedyKind: "evidence_only" }, rounds: [{}] }],
  ["the prior act has remedyKind pr_body", { prior: { remedyKind: "pr_body" }, rounds: [{}] }],
  ["the ledgers disagree at the same loggedAt", { rounds: currentAct("reject") }],
  ["the act is also recorded at this head", { rounds: currentAct("act") }],
]) {
  test(`inline round: an unrecorded thread gets no fixed-act failure when ${name}`, async () => {
    const [result] = await inlineCase(options);
    assert.equal(result.fixedActClosed, 0);
    // The PR-body pass reports its own body_read_* failure for a pr_body act.
    assert.deepEqual(errorsOf(result).filter((error) => !error.startsWith("body_read_")), []);
  });
}

for (const [name, comments] of [
  ["no verdict comment", () => []],
  ["a comment of another head", () => [inlineVerdict("d".repeat(40))]],
  ["a comment of another gate", (head) => [inlineVerdict(head, { gate: "draft_gate" })]],
  ["a comment of an untrusted author", (head) => [inlineVerdict(head, { association: "NONE", login: "stranger" })]],
  ["a fan-out comment", (head) => [inlineVerdict(head, { mode: "fanout_fanin" })]],
  ["a clean inline comment with a newer blocked one", (head) => [inlineVerdict(head), inlineVerdict(head, { verdict: "blocked", at: "2026-09-21T00:00:00Z" })]],
]) {
  test(`inline round: ${name} closes no thread and reports nothing`, async () => {
    const [result] = await inlineCase({ comments });
    assertOpen(result);
    assert.deepEqual(errorsOf(result), []);
  });
}

for (const [name, options] of [
  ["only a base merge follows the act head", { history: ["merge"] }],
  ["the ledger verdict is not clean", { rounds: [{ verdict: "findings_present", priorItems: [{ ...addressed(0), status: "not_addressed" }] }] }],
  ["a finding marker of the thread is malformed", { threads: [{ ...ACT_THREADS[0], extra: "<!-- dev-loops:finding abc123 broken -->" }] }],
  ["no earlier ledger holds a second finding of the recorded thread", { threads: [UNLEDGERED_THREAD] }],
  // Without a record, only the earlier-ledger check keeps this thread out of the report.
  ["no earlier ledger holds a second finding of the unrecorded thread", { threads: [UNLEDGERED_THREAD], rounds: [{}] }],
]) {
  test(`inline round: a recorded or reported thread stays open with no failure when ${name}`, async () => {
    const [result] = await inlineCase(options);
    assertOpen(result);
    // The unreadable-marker scan reports a malformed marker itself; the fixed-act close adds no entry.
    assert.deepEqual(
      errorsOf(result).map((error) => error.includes("holds a finding marker that cannot be read")),
      name === "a finding marker of the thread is malformed" ? [true] : [],
    );
  });
}

test("inline draft_gate round: a recorded thread closes with a clean inline comment at the head", async () => {
  const [result] = await inlineCase({ gate: "draft_gate" });
  assert.equal(result.fixedActClosed, 1);
  assert.equal(result.unresolvedGateThreadCount, 0);
});

test("inline draft_gate round: a comment converged to this head from an earlier head closes nothing", async () => {
  const comments = (head, a) => [{
    ...inlineVerdict(a, { gate: "draft_gate" }),
    body: renderGateReviewCommentBody({ gate: "draft_gate", headSha: a, verdict: "clean", findingsSummary: "low", nextAction: "proceed", executionMode: "inline_single_agent", converged: { fixerCommit: head, deltaDigest: `sha256:${"c".repeat(64)}` } }),
  }];
  const [result] = await inlineCase({ gate: "draft_gate", comments });
  assertOpen(result);
});

test("inline round: the failure names the fixer order for a not_addressed record, a repeated finding and a reworded repeat", async () => {
  const reworded = { ...FIXED_ACT_FINDING, summary: "the cache is still stale" };
  const notAddressed = { ...addressed(0), status: "not_addressed" };
  for (const round of [{ priorItems: [notAddressed] }, { findings: [FIXED_ACT_FINDING] }, { priorItems: [notAddressed], findings: [reworded] }]) {
    const [result] = await inlineCase({ rounds: [round] });
    assertOpen(result);
    assert.equal(errorsOf(result).length, 1);
    assert.match(errorsOf(result)[0], /emit-fixer-work-order\.mjs --phase full --harness <claude\|pi\|codex> --repo \S+ --pr \d+ --head-sha [0-9a-f]{40} --threads-file.*push.*next gate round/);
    assert.doesNotMatch(errorsOf(result)[0], /round_cap_reached/);
  }
});

test("inline round: the failure for a thread without a record names a rerun at this head, else the fixer order", async () => {
  const [result] = await inlineCase({ rounds: [{}] });
  assert.equal(result.dispositionFailures[0].threadId, "THREAD_0");
  assert.match(errorsOf(result)[0], /run the gate round again at this head.*round_cap_reached.*emit-fixer-work-order\.mjs.*--harness .*--head-sha [0-9a-f]{40} --threads-file/);
});

test("inline round: a merged thread with one rejected and one fixed member closes on a record and reports without one", async () => {
  const [fixed, rejected] = ACT_THREADS;
  const options = { threads: [{ ...fixed, member: rejected.finding }], focusItems: [{ fingerprint: fingerprintFinding(rejected.finding), decision: "reject: not a defect" }] };
  const [closed] = await inlineCase(options);
  assert.equal(closed.fixedActClosed, 1);
  assert.equal(closed.unresolvedGateThreadCount, 0);
  const [open] = await inlineCase({ ...options, rounds: [{}] });
  assertOpen(open);
  assert.equal(errorsOf(open).length, 1);
});

test("inline round: a second ledger at the same head that records the thread closes it once", async () => {
  const [first, , closed, rerun] = await inlineCase({ rounds: [{}, { priorItems: [addressed(0)] }], repeats: 2 });
  assertOpen(first);
  assert.equal(closed.fixedActClosed, 1);
  assert.equal(closed.replies.length, 1);
  assert.deepEqual(rerun.replies, []);
  assert.equal(rerun.unresolvedGateThreadCount, 0);
});

test("inline round: a record of an earlier head closes nothing", async () => {
  const [result] = await inlineCase({ priorPriorItems: [addressed(0)], rounds: [{}] });
  assertOpen(result);
});

test("inline round: a thread that the operator focus file defers or rejects is skipped with no close and no failure", async () => {
  const [deferred, rejected] = INLINE_ACTS.map(fingerprintFinding);
  const [result] = await inlineCase({
    threads: ACT_THREADS,
    focusItems: [{ fingerprint: deferred, decision: "defer" }, { fingerprint: rejected, decision: "reject: not a defect" }],
  });
  assertOpen(result, 2);
  assert.deepEqual(errorsOf(result), []);
});

// The same holds for the CURRENT ledger.
test("a current-ledger act with remedyKind evidence_only is replied to and resolved with no stamp", async () => {
  const finding = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated" };
  const fp = fingerprintFinding(finding);
  const thread = openWfnThread({ commentId: 6003, fp });
  const ledger = makeLedger({ gate: "draft_gate", findings: [{ ...finding, judgeDisposition: "act", remedyKind: "evidence_only", judgeRationale: "no file change" }] });
  await withLedgerFile(ledger, (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      { ...postReplyEntry(6003, { id: 7003 }), assertStdinIncludes: ["evidence-only remedy", "no file change"] },
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.evidenceOnlyClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

// GATE-EXEC-THREAD-DISPOSITION: the evidence-only close is the exit for a high and for a judge-act question;
// copying the high/question skip into this pass would leave such a thread open (it never reaches the fixer).
for (const severity of ["must-fix", "question"]) {
  test(`a current-ledger evidence_only act on a ${severity} thread is closed with an evidence-only reply`, async () => {
    const finding = { severity, angle: "perf", summary: "stale cache not invalidated" };
    const fp = fingerprintFinding(finding);
    const body = `${buildFindingMarker({ fp, severity, angle: "perf", round: 1 })}\n**${severity}** (\`perf\`): stale cache not invalidated — judge: act`;
    const thread = threadNode({ id: "THREAD_D", isResolved: false, path: "src/cache.mjs", line: 9, commentId: 6004, body, author: AUTHENTICATED_LOGIN });
    const ledger = makeLedger({ gate: "draft_gate", findings: [{ ...finding, judgeDisposition: "act", remedyKind: "evidence_only", judgeRationale: "no file change" }] });
    await withLedgerFile(ledger, (ledgerPath) => withGhStub(
      [
        ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
        { ...postReplyEntry(6004, { id: 7004 }), assertStdinIncludes: ["evidence-only remedy", "no file change"] },
        resolveThreadEntry("THREAD_D"),
      ],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.evidenceOnlyClosed, 1);
        assert.equal(result.unresolvedGateThreadCount, 0);
      },
    ));
  });
}

// With no judgeRationale, the evidence-only reply states that none was recorded.
test("a current-ledger evidence_only act without judgeRationale replies with the no-rationale text", async () => {
  const finding = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated" };
  const fp = fingerprintFinding(finding);
  const thread = openWfnThread({ commentId: 6005, fp });
  const ledger = makeLedger({ gate: "draft_gate", findings: [{ ...finding, judgeDisposition: "act", remedyKind: "evidence_only" }] });
  await withLedgerFile(ledger, (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      { ...postReplyEntry(6005, { id: 7005 }), assertStdinIncludes: ["evidence-only remedy", "the judge recorded no rationale text for this evidence-only remedy"] },
      resolveThreadEntry("THREAD_D"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.evidenceOnlyClosed, 1);
    },
  ));
});

// Rejected forms: an open act, or a mixed pair of evidence-only and open act, keeps the thread open.
for (const [label, extra] of [["an open act", []], ["a mixed evidence-only and open act pair", [{ remedyKind: "evidence_only" }]]]) {
  test(`${label} in the current ledger leaves the thread open: no reply, stamp or resolve`, async () => {
    const finding = { severity: "worth-fixing-now", angle: "perf", summary: "stale cache not invalidated", judgeDisposition: "act", judgeRationale: "fix it" };
    const fp = fingerprintFinding(finding);
    const thread = openWfnThread({ commentId: 6004, fp });
    const findings = [finding, ...extra.map((e) => ({ ...finding, ...e }))];
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
      roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.evidenceOnlyClosed, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
      },
    ));
  });
}

// Tier 2: same disposition but a remedyKind disagreement is ambiguous, not a cache hit.
test("a tied prior-ledger remedyKind disagreement (same disposition) is ambiguous — the thread stays open", async () => {
  const fp = fingerprintFinding({ summary: "why this approach?" });
  const questionBody = `${buildFindingMarker({ fp, severity: "question", angle: "scope", round: 2 })}\n**question** (\`scope\`): why this approach? — judge: reject`;
  const thread = threadNode({ id: "THREAD_Q_REMEDY_AMBIGUOUS", commentId: 6278, body: questionBody, replies: [{ body: "Answering now.", author: "operator" }] });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 2), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      for (const [n, extra] of [[1, { remedyKind: "evidence_only" }], [2, {}]]) {
        await writeFile(
          path.join(findingsDir, `draft_gate-${nthHeadSha(n)}.json`),
          JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ severity: "question", angle: "scope", summary: "why this approach?", judgeDisposition: "act", judgeRationale: `tied ${n}`, ...extra }] }),
          "utf8",
        );
      }
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// ---------------------------------------------------------------------------
// ADR 0144: reject-close a judge-rejected medium or low defect thread
// ---------------------------------------------------------------------------

function defectThread({ severity, summary, judgeDisposition, judgeRationale, commentId, id, angle = "correctness" }) {
  const finding = { severity, angle, summary, judgeDisposition, ...(judgeRationale ? { judgeRationale } : {}) };
  const fp = fingerprintFinding(finding);
  const body = `${buildFindingMarker({ fp, severity, angle, round: 1 })}\n**Problem:** ${summary}`;
  return { finding, fp, thread: threadNode({ id, commentId, body }) };
}

for (const severity of ["medium", "low", "nit"]) {
  test(`a judge-rejected ${severity} defect thread is reply-resolved with the summary and judge rationale, never deferred or filed`, async () => {
    const { finding, thread } = defectThread({ severity, summary: `the ${severity} claim about parsing`, judgeDisposition: "reject", judgeRationale: "The claim contradicts the spec.", commentId: 6300, id: `THREAD_${severity}_REJECTED` });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
      [
        ...roundEntries({ threads: [thread] }),
        {
          assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6300/replies`, "--input", "-"],
          assertStdinIncludes: ["Examined on merits:", `the ${severity} claim about parsing`, "The claim contradicts the spec."],
          stdout: `${JSON.stringify({ id: 7300, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7300` })}\n`,
        },
        resolveThreadEntry(`THREAD_${severity}_REJECTED`),
      ],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.rejectClosed, 1);
        assert.equal(result.deferredResolved, 0);
        assert.equal(result.followUpIssueNumber, undefined);
        assert.equal(result.unresolvedGateThreadCount, 0);
      },
    ));
  });
}

test("a judge-rejected medium past the fix window is reject-closed, never stamped deferred or filed", async () => {
  const { finding, thread } = defectThread({ severity: "medium", summary: "a past-window medium claim", judgeDisposition: "reject", judgeRationale: "The claim contradicts the spec.", commentId: 6305, id: "THREAD_MEDIUM_PAST_WINDOW" });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6305/replies`, "--input", "-"],
        assertStdinIncludes: ["Examined on merits:", "The claim contradicts the spec."],
        stdout: `${JSON.stringify({ id: 7305, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7305` })}\n`,
      },
      resolveThreadEntry("THREAD_MEDIUM_PAST_WINDOW"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.round, 4);
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.followUpIssueNumber, undefined);
    },
  ));
});

// A high is never deferred, even when the ledger says defer.
for (const severity of ["high"]) {
  test(`a judge-deferred ${severity} thread is never deferred: it stays open`, async () => {
    const { finding, thread } = defectThread({ severity, summary: `a ${severity} the judge wrongly deferred`, judgeDisposition: "defer", judgeRationale: "Outside scope.", commentId: 6310, id: `THREAD_${severity}_DEFER` });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
      // No stamp, reply or resolve entries: a regression that defers it overflows the stub.
      roundEntries({ threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.deferredResolved, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
      },
    ));
  });
}

function mergedThread(primary, member, { id, commentId }) {
  const body = `${buildFindingMarker({ fp: primary.fp, severity: "medium", angle: "correctness", round: 1 })}\n${buildFindingMarker({ fp: member.fp, severity: "medium", angle: "correctness", round: 1 })}\n**Problem:** merged`;
  return threadNode({ id, commentId, body });
}

for (const memberDisposition of ["act", "defer"]) {
  test(`a merged medium thread with a reject primary and a ${memberDisposition} member is not reject-closed in the fix window`, async () => {
    const primary = defectThread({ severity: "medium", summary: "merged primary claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6350, id: "X" });
    const member = defectThread({ severity: "medium", summary: "merged member claim", judgeDisposition: memberDisposition, commentId: 6350, id: "X" });
    const thread = mergedThread(primary, member, { id: "THREAD_MERGED_MIXED", commentId: 6350 });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [primary.finding, member.finding] }), (ledgerPath) => withGhStub(
      roundEntries({ threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.rejectClosed, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
      },
    ));
  });
}

test("a merged medium thread with a reject primary and an act member is neither stamped nor resolved past the fix window", async () => {
  const primary = defectThread({ severity: "medium", summary: "merged primary claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6370, id: "X" });
  const member = defectThread({ severity: "medium", summary: "merged member claim", judgeDisposition: "act", commentId: 6370, id: "X" });
  const thread = mergedThread(primary, member, { id: "THREAD_MERGED_PAST_WINDOW", commentId: 6370 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [primary.finding, member.finding] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

// The rendered header suffix carries only the primary's disposition: a non-primary member with no
// ledger evidence must not inherit it, or an act member would be reject-closed.
test("a merged medium thread with no ledger entries and a rendered judge: reject header is not reject-closed", async () => {
  const primary = defectThread({ severity: "medium", summary: "merged primary claim", judgeDisposition: "reject", commentId: 6380, id: "X" });
  const member = defectThread({ severity: "medium", summary: "merged member claim", judgeDisposition: "act", commentId: 6380, id: "X" });
  const merged = mergedThread(primary, member, { id: "THREAD_MERGED_RENDERED", commentId: 6380 });
  const thread = threadNode({ id: "THREAD_MERGED_RENDERED", commentId: 6380, body: `${merged.comments.nodes[0].body}\n**medium** · correctness · judge: reject` });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a merged medium thread whose primary is ledger-rejected and member has no ledger entry is not reject-closed", async () => {
  const primary = defectThread({ severity: "medium", summary: "merged primary claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6381, id: "X" });
  const member = defectThread({ severity: "medium", summary: "merged member claim", judgeDisposition: "reject", commentId: 6381, id: "X" });
  const merged = mergedThread(primary, member, { id: "THREAD_MERGED_NOMEMBER", commentId: 6381 });
  const thread = threadNode({ id: "THREAD_MERGED_NOMEMBER", commentId: 6381, body: `${merged.comments.nodes[0].body}\n**medium** · correctness · judge: reject` });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [primary.finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a merged medium thread whose every member marker is judge-rejected is reject-closed", async () => {
  const primary = defectThread({ severity: "medium", summary: "merged primary claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6360, id: "X" });
  const member = defectThread({ severity: "medium", summary: "merged member claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6360, id: "X" });
  const thread = mergedThread(primary, member, { id: "THREAD_MERGED_REJECT", commentId: 6360 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [primary.finding, member.finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      {
        assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/6360/replies`, "--input", "-"],
        stdout: `${JSON.stringify({ id: 7360, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7360` })}\n`,
      },
      resolveThreadEntry("THREAD_MERGED_REJECT"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

test("a judge-rejected high thread is never reject-closed and still counts as unresolved", async () => {
  const { finding, thread } = defectThread({ severity: "high", summary: "a high claim", judgeDisposition: "reject", judgeRationale: "Out of scope.", commentId: 6310, id: "THREAD_HIGH_REJECTED" });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.deferredResolved, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});


test("disagreeing current-ledger dispositions for one fingerprint leave a medium thread open", async () => {
  const { finding, thread } = defectThread({ severity: "medium", summary: "an ambiguous medium claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6330, id: "THREAD_MEDIUM_AMBIGUOUS" });
  const twin = { ...finding, angle: "other", judgeDisposition: "defer" };
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding, twin] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a judge-rejected medium thread with an unparseable summary records a dispositionFailures entry and stays open", async () => {
  const { finding, fp } = defectThread({ severity: "medium", summary: "a claim", judgeDisposition: "reject", judgeRationale: "No.", commentId: 6340, id: "X" });
  const thread = threadNode({ id: "THREAD_MEDIUM_NO_SUMMARY", commentId: 6340, body: buildFindingMarker({ fp, severity: "medium", angle: "correctness", round: 1 }) });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
    roundEntries({ threads: [thread] }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures[0].severity, "medium");
      assert.match(result.dispositionFailures[0].error, /no parseable finding summary/);
    },
  ));
});

for (const [severity, commentId] of [["low", null], ["medium", 0], ["medium", 1.5]]) {
  test(`a judge-rejected ${severity} thread with commentId ${commentId} stays open and names the threadId in dispositionFailures`, async () => {
    const { finding, thread } = defectThread({ severity, summary: `a ${severity} claim with a bad id`, judgeDisposition: "reject", judgeRationale: "No.", commentId, id: `THREAD_BAD_ID_${severity}_${commentId}` });
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [finding] }), (ledgerPath) => withGhStub(
      roundEntries({ threads: [thread] }),
      async ({ env, ghCommand, runChild, repoRoot }) => {
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.rejectClosed, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
        assert.equal(result.dispositionFailures.length, 1);
        assert.equal(result.dispositionFailures[0].threadId, `THREAD_BAD_ID_${severity}_${commentId}`);
        assert.match(result.dispositionFailures[0].error, /no valid root commentId/);
      },
    ));
  });
}

test("a medium thread rejected only in a PRIOR round's ledger is reject-closed", async () => {
  const finding = { severity: "medium", angle: "perf", summary: "stale cache not invalidated" };
  const fp = fingerprintFinding(finding);
  const body = `${buildFindingMarker({ fp, severity: "medium", angle: "perf", round: 1 })}\n**Problem:** stale cache not invalidated`;
  const thread = threadNode({ id: "THREAD_PRIOR_REJECT", commentId: 6350, body });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ threads: [thread] }),
      postReplyEntry(6350, { id: 7350 }),
      resolveThreadEntry("THREAD_PRIOR_REJECT"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await mkdir(findingsDir, { recursive: true });
      await writeFile(
        path.join(findingsDir, `draft_gate-${nthHeadSha(1)}.json`),
        JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [{ ...finding, judgeDisposition: "reject", judgeRationale: "prior reject" }] }),
        "utf8",
      );
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.rejectClosed, 1);
      assert.equal(result.unresolvedGateThreadCount, 0);
    },
  ));
});

// ---------------------------------------------------------------------------
// PR-body act close (#3373): a judge-act pr_body thread closes once the live PR
// body digest differs from the pr-body digest recorded at the verdict head.
// ---------------------------------------------------------------------------
const BODY_OLD = "pr body at the round-1 verdict";
const BODY_NEW = "pr body after the edit";
const prBodyFinding = (summary, extra = {}) => ({ severity: "worth-fixing-now", angle: "perf", summary, judgeDisposition: "act", remedyKind: "pr_body", judgeRationale: "state it in the body", ...extra });

// Replays the PR 3368 shape: the cap-round ledger (the one passed in) carries none of the findings; the round-1 prior ledger holds them as pr_body acts; the round-1 context records the old pr-body digest.
async function writePrBodyActFixture(repoRoot, findings, { recordedBody = BODY_OLD, ledgerBody = null, ledgerDigest = ledgerBody ? prBodySha256(ledgerBody) : null } = {}) {
  const verdictHead = nthHeadSha(1);
  const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
  await mkdir(findingsDir, { recursive: true });
  await writeFile(path.join(findingsDir, `draft_gate-${verdictHead}.json`), JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", headSha: verdictHead, verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", ...(ledgerDigest ? { prBodySha256: ledgerDigest } : {}), findings }), "utf8");
  // write-gate-context retains each round's body at a digest-keyed path that a same-head rebuild leaves in place.
  for (const body of [recordedBody, ledgerBody]) {
    if (body === null) continue;
    const keyed = path.join(repoRoot, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: verdictHead, tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(body)) }));
    await mkdir(path.dirname(keyed), { recursive: true });
    await writeFile(keyed, `${body}\n`, "utf8");
  }
  if (recordedBody !== null) {
    const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: verdictHead, tmpRoot: "tmp" }));
    await mkdir(path.dirname(contextFile), { recursive: true });
    const bodyPath = path.join("tmp", `pr-body-${prBodySha256(recordedBody).slice(0, 12)}.md`);
    await writeFile(path.join(repoRoot, bodyPath), `${recordedBody}\n`, "utf8");
    await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", path: bodyPath, sha256: prBodySha256(recordedBody) }] }), "utf8");
  }
}

const prBodyThread = (finding, i) => threadNode({ id: `THREAD_B${i}`, path: "src/cache.mjs", line: 9, commentId: 6100 + i, body: wfnBody(fingerprintFinding(finding), 1, "act") });
const livePrBodyEntry = (body) => ({ assertArgs: ["pr", "view", "--json", "body"], stdout: `${JSON.stringify({ body })}\n` });

test("a cap-round PR with three prior-ledger pr_body act threads closes them all once the live body digest changed", async () => {
  const findings = ["first body edit", "second body edit", "third body edit"].map((s) => prBodyFinding(s));
  const threads = findings.map(prBodyThread);
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads }),
      livePrBodyEntry(BODY_NEW),
      ...threads.flatMap((_, i) => [
        { ...postReplyEntry(6100 + i, { id: 7100 + i }), assertStdinIncludes: [prBodySha256(BODY_OLD).slice(0, 12), prBodySha256(BODY_NEW).slice(0, 12)], assertStdinNotIncludes: [nthHeadSha(1), HEAD_SHA] },
        resolveThreadEntry(`THREAD_B${i}`),
      ]),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 3);
      assert.equal(result.unresolvedGateThreadCount, 0);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

const BODY_CLOSING = "pr body at the round-1 verdict\n\nCloses #77";
const releaseOf = (body) => releaseClosingRefs(body, { ownRepo: REPO, issue: 77, pr: PR });

const UNTICKED = "- [ ] item";
const TICKED = "- [x] item";

for (const [name, recordedBody, liveBody] of [
  ["tick", UNTICKED, TICKED],
  ["untick", TICKED, UNTICKED],
  ["tick on a label that contains [x]", "- [ ] mark [x] item", "- [x] mark [x] item"],
  ["tick that collapses double spaces around the box", "-  [ ]  item", TICKED],
  ["tick on a CRLF body with an empty checkbox row", `${UNTICKED}\n- [ ]\ntail`, `${TICKED}\r\n- [ ]\r\ntail`],
]) {
  test(`a pr_body act thread stays open when the live body differs from the recorded one only by a checkbox ${name}`, async () => {
    const findings = [prBodyFinding("first body edit")];
    await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
      [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(liveBody)],
      async ({ env, ghCommand, runChild, repoRoot }) => {
        await writePrBodyActFixture(repoRoot, findings, { recordedBody });
        const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
        assert.equal(result.prBodyActClosed, 0);
        assert.equal(result.unresolvedGateThreadCount, 1);
        assert.equal(result.dispositionFailures, undefined);
      },
    ));
  });
}

test("a pr_body act thread closes when the live body carries a checkbox tick and a real edit", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      livePrBodyEntry(`${TICKED}\n\nNon-goals: none`),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: UNTICKED });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open when the live body is the deferral release of the recorded body plus a checkbox tick", async () => {
  const findings = [prBodyFinding("first body edit")];
  const recordedBody = `${UNTICKED}\n\nCloses #77`;
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(releaseOf(recordedBody).replace(UNTICKED, TICKED))],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open while the live body is exactly the deferral release of the recorded body", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(releaseOf(BODY_CLOSING))],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_CLOSING });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open after a same-head context rebuild rewrote the pr-body read with the released body", async () => {
  const findings = [prBodyFinding("first body edit")];
  const released = releaseOf(BODY_CLOSING);
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(released)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_CLOSING, ledgerBody: BODY_CLOSING }); // The disposing ledger recorded the digest.
      const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp" }));
      await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(released) }] }), "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open with a body_read_unrecorded failure when the digest-keyed pr-body file is missing", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) })],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_CLOSING });
      await rm(path.join(repoRoot, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(BODY_CLOSING)) })));
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures[0].error, /^body_read_unrecorded/);
    },
  ));
});

test("a pr_body act thread stays open with a body_read_unrecorded failure when the digest-keyed pr-body file does not match its digest", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) })],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_OLD });
      await writeFile(path.join(repoRoot, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(BODY_OLD)) })), "corrupted\n", "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures[0].error, /^body_read_unrecorded/);
    },
  ));
});

test("a pr_body act thread closes when the live body carries another edit besides the deferral release", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      livePrBodyEntry(`${releaseOf(BODY_CLOSING)}\n\nNon-goals: none`),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_CLOSING });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open with no failure while the live body digest equals the recorded one", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(BODY_OLD)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread ignores a malformed ledger prBodySha256 and stays open when the context digest equals the live body", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(BODY_NEW)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_NEW, ledgerDigest: "not-a-digest" });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread drops a malformed current-ledger prBodySha256 and stays open with a body_read_unrecorded failure", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile({ ...makeLedger({ gate: "draft_gate", findings }), prBodySha256: "not-a-digest" }, (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) })],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_NEW });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures?.[0]?.error ?? "", /^body_read_unrecorded/);
    },
  ));
});

test("a pr_body act thread stays open with a body_read_unrecorded failure when no pr-body digest is recorded", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: null });
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures[0].error, /body_read_unrecorded/);
    },
  ));
});

test("a pr_body act thread stays open with a body_read_unrecorded failure when a same-head rebuild left a sticky baseline that differs from the pr-body read", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: BODY_NEW });
      const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp" }));
      await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(BODY_NEW) }], prBodyBaselineSha256: prBodySha256(BODY_OLD) }), "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures[0].error, /body_read_unrecorded: the context at .* was rebuilt at the same head/);
    },
  ));
});

// The same-head body-only rerun (GATE-EXEC-BODY-ONLY-RERUN) rebuilds the context at the verdict head after the body edit: the disposing ledger's own digest is the baseline.
async function rebuildContextAtVerdictHead(repoRoot) {
  const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp" }));
  await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(BODY_NEW) }], prBodyBaselineSha256: prBodySha256(BODY_OLD) }), "utf8");
}

test("a pr_body act thread closes after a same-head context rebuild when the disposing ledger recorded the old body digest and the live body changed", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      livePrBodyEntry(BODY_NEW),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { ledgerBody: BODY_OLD });
      await rebuildContextAtVerdictHead(repoRoot);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open with no failure after a same-head context rebuild while the live body equals the ledger-recorded digest", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }), livePrBodyEntry(BODY_OLD)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { ledgerBody: BODY_OLD });
      await rebuildContextAtVerdictHead(repoRoot);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act thread stays open with a body_read_unrecorded failure when the only digest sits in a non-reviewed checkout,and the hint names no rebuild", async () => {
  const findings = [prBodyFinding("first body edit")];
  const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-wt-"));
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      initGitFixture(repoRoot);
      const worktree = path.join(worktreeRoot, "wt");
      runGitFixture(repoRoot, ["worktree", "add", "-q", "-b", "wt", worktree]);
      await writePrBodyActFixture(repoRoot, findings); // A lone same-head context in the main checkout; the reviewed worktree holds none.
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot: worktree });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.match(result.dispositionFailures[0].error, /^body_read_unrecorded: the reviewed worktree holds no context/);
      assert.match(result.dispositionFailures[0].error, /rerun the same-head clean gate verdict post from the reviewed worktree, or escalate$/);
      assert.doesNotMatch(result.dispositionFailures[0].error, /(rerun|run) close-gate-findings/);
      assert.doesNotMatch(result.dispositionFailures[0].error, /[Rr]ebuild/);
    },
  )).finally(() => rm(worktreeRoot, { recursive: true, force: true }));
});

test("a merged thread with a pr_body act marker and a code act marker stays open", async () => {
  const bodyFinding = prBodyFinding("first body edit");
  const codeFinding = prBodyFinding("a code fix", { remedyKind: undefined });
  const thread = mergedThread({ fp: fingerprintFinding(bodyFinding) }, { fp: fingerprintFinding(codeFinding) }, { id: "THREAD_MERGED_BODY_CODE", commentId: 6400 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }), livePrBodyEntry(BODY_NEW)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, [bodyFinding, codeFinding]);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
    },
  ));
});

test("a merged thread whose pr_body markers sit at two verdict heads stays open when one recorded digest equals the live body", async () => {
  const first = prBodyFinding("first body edit");
  const second = prBodyFinding("second body edit");
  const thread = mergedThread({ fp: fingerprintFinding(first) }, { fp: fingerprintFinding(second) }, { id: "THREAD_MERGED_TWO_HEADS", commentId: 6401 });
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [thread] }), livePrBodyEntry(BODY_NEW)],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, [first]); // Round 1: recorded BODY_OLD.
      const head2 = nthHeadSha(2);
      const findingsDir = path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
      await writeFile(path.join(findingsDir, `draft_gate-${head2}.json`), JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head2, verdict: "findings_present", loggedAt: "2026-09-11T00:00:00.000Z", findings: [second] }), "utf8");
      const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head2, tmpRoot: "tmp" }));
      await mkdir(path.dirname(contextFile), { recursive: true });
      await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(BODY_NEW) }] }), "utf8"); // Round 2: body unchanged since.
      const keyed = path.join(repoRoot, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head2, tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(BODY_NEW)) }));
      await writeFile(keyed, `${BODY_NEW}\n`, "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body act finding in the current ledger closes once the live body digest changed", async () => {
  const finding = prBodyFinding("first body edit");
  await withLedgerFile(makeLedger({ gate: "draft_gate", headSha: nthHeadSha(1), findings: [finding] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: [prBodyThread(finding, 0)] }),
      livePrBodyEntry(BODY_NEW),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, []); // Only the round-1 context; the finding itself sits in the current ledger.
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("an act thread without a pr_body remedy is never selected by the PR-body act pass", async () => {
  const findings = [prBodyFinding("first body edit", { remedyKind: undefined })];
  // The current ledger raises it again, so the fixed-act pass leaves it open too.
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.unresolvedGateThreadCount, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  ));
});

test("a pr_body close reply carries only digest prefixes: no 40-hex run appears in any reply body", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      livePrBodyEntry(BODY_NEW),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      const replyBodies = [];
      const spy = async (cmd, args, ...rest) => {
        if (args.some((a) => String(a).endsWith("/replies"))) replyBodies.push(String(rest[1] ?? ""));
        return runChild(cmd, args, ...rest);
      };
      await writePrBodyActFixture(repoRoot, findings);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild: useGhBridge(spy), repoRoot });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(replyBodies.length, 1);
      assert.doesNotMatch(replyBodies[0], /[0-9a-f]{40}/);
    },
  ));
});

test("a pr_body act thread whose recorded digest is not 64 hex stays open as body_read_unrecorded", async () => {
  const findings = [prBodyFinding("first body edit")];
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: null });
      const contextFile = path.join(repoRoot, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp" }));
      await mkdir(path.dirname(contextFile), { recursive: true });
      await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: "not-a-digest" }] }), "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.match(result.dispositionFailures[0].error, /^body_read_unrecorded/);
    },
  ));
});

test("a failed live body read is cached once and recorded as body_read_failed for each candidate", async () => {
  const findings = ["first body edit", "second body edit"].map((s) => prBodyFinding(s));
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      { assertArgs: ["pr", "view", "--json", "body"], code: 1, stdout: "", stderr: "boom" },
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      await writePrBodyActFixture(repoRoot, findings);
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot });
      assert.equal(result.prBodyActClosed, 0);
      assert.equal(result.dispositionFailures.length, 2);
      for (const f of result.dispositionFailures) assert.match(f.error, /^body_read_failed: /);
    },
  ));
});

test("a pr_body act thread closes when run from the reviewed worktree that holds the context while the ledger sits under the main checkout", async () => {
  const findings = [prBodyFinding("first body edit")];
  const worktreeRoot = await mkdtemp(path.join(os.tmpdir(), "close-gate-findings-wt-"));
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [] }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: roundHistory("draft_gate", 4), threads: findings.map(prBodyThread) }),
      livePrBodyEntry(BODY_NEW),
      postReplyEntry(6100, { id: 7100 }),
      resolveThreadEntry("THREAD_B0"),
    ],
    async ({ env, ghCommand, runChild, repoRoot }) => {
      initGitFixture(repoRoot);
      const worktree = path.join(worktreeRoot, "wt");
      runGitFixture(repoRoot, ["worktree", "add", "-q", "-b", "wt", worktree]);
      await writePrBodyActFixture(repoRoot, findings, { recordedBody: null });
      const contextFile = path.join(worktree, buildGateContextPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp" }));
      await mkdir(path.dirname(contextFile), { recursive: true });
      await writeFile(contextFile, JSON.stringify({ requiredReads: [{ kind: "pr-body", sha256: prBodySha256(BODY_OLD) }] }), "utf8");
      // write-gate-context retains the body in the reviewed worktree's tmp, next to the context; the ledger sits under the main checkout.
      const keyed = path.join(worktree, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha: nthHeadSha(1), tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(BODY_OLD)) }));
      await mkdir(path.dirname(keyed), { recursive: true });
      await writeFile(keyed, `${BODY_OLD}\n`, "utf8");
      const result = await closeGateFindings({ ledgerPath }, { env, ghCommand, runChild, repoRoot: worktree });
      assert.equal(result.prBodyActClosed, 1);
      assert.equal(result.dispositionFailures, undefined);
    },
  )).finally(() => rm(worktreeRoot, { recursive: true, force: true }));
});

test("--verify-pre-approval refuses an amended review ledger, calls no gh and prints the recovery", async () => {
  const headSha = "b".repeat(40);
  const ledger = makeLedger({
    gate: "review", headSha, verdict: "clean", executionMode: "fanout_fanin", roundIdentity: { completed: true, roundId: "r1" },
    prBodySha256: prBodySha256("Reviewed PR"), provenance: { perAngle: [{ angle: "perf", dispatchId: "perf" }], distinctReviewers: 1 },
    amendments: [{ amendedBy: "operator x", amendedAt: "2026-12-24T00:00:00.000Z", originalPath: "x.original-000000000000", changes: [] }],
  });
  await withLedgerFile(ledger, async (ledgerPath) => {
    await writeSealed(ledgerPath, JSON.stringify(ledger));
    await withCliGhStub([], async ({ env, repoRoot }) => {
      const { code, stderr } = await runNode(SCRIPT_PATH, ["--verify-pre-approval", "--repo", REPO, "--pr", String(PR), "--head-sha", headSha, "--ledger", ledgerPath], { env, cwd: repoRoot });
      assert.equal(code, 1);
      const payload = JSON.parse(stderr);
      assert.match(payload.error, /Amended review ledger refused/);
      assert.match(payload.recovery, new RegExp(`gate write-findings-log --repo ${REPO} --pr ${PR} --gate review --head-sha ${headSha} --findings-file <the round's fan-in ledger\\.json>.*--ledger`));
    });
  });
});

// Low-only draft exit close: the converged draft_gate comment at the ledger head opens the close of accepted low code findings.
const convergedF = "f".repeat(40);
const lowCode = (n, extra = {}) => ({ severity: "low", angle: "perf", summary: `low ${n}`, files: ["src/cache.mjs"], line: n, judgeDisposition: "act", judgeRationale: "fix it", ...extra });
const lowMarker = (finding) => `${buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: finding.angle, round: 1 })}\n**low** (\`perf\`): ${finding.summary}`;

// `delivery` false is a round with no act-list fixer order (body-only); `candidate` says a thread reaches the handoff read (one gh compare).
async function convergedClose({ findings, threads, closes, converged = true, delivery = true, declined = [], deferred = [], candidate = closes.length > 0 }) {
  const body = renderGateReviewCommentBody({ gate: "draft_gate", headSha: HEAD_SHA, verdict: converged ? "clean" : "findings_present", findingsSummary: "low", nextAction: "proceed", ...(converged ? { converged: { fixerCommit: convergedF, deltaDigest: `sha256:${"c".repeat(64)}` } } : {}) });
  let result;
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings }), (ledgerPath) => withGhStub(
    [
      ...roundEntries({ issueComments: [{ id: 8100, body }], threads }),
      ...(candidate ? [{ stdout: '{"status":"ahead"}\n' }] : []),
      ...closes.flatMap(([commentId, threadId]) => [{ ...postReplyEntry(commentId), assertStdinIncludes: [`fix at head ${convergedF}`, "pre_approval_gate reviews the fixed head"] }, resolveThreadEntry(threadId)]),
    ],
    async (gh) => {
      if (delivery) await writeFixerDelivery(gh.repoRoot, { repo: REPO, pr: PR, reviewed: HEAD_SHA, fixed: convergedF, actList: findings, declined });
      let operatorFocusFile;
      if (deferred.length > 0) {
        operatorFocusFile = path.join(gh.repoRoot, "focus.json");
        await writeFile(operatorFocusFile, JSON.stringify({ items: deferred.map((fingerprint) => ({ fingerprint, decision: "defer" })) }), "utf8");
      }
      result = await closeGateFindings({ ledgerPath, operatorFocusFile }, gh);
    },
  ));
  return result;
}

test("parseCloseGateFindingsCliArgs: --operator-focus-file is read for the disposition pass and refused with --verify-pre-approval", () => {
  assert.equal(parseCloseGateFindingsCliArgs(["--ledger", "/tmp/x.json", "--operator-focus-file", "/tmp/f.json"]).operatorFocusFile, "/tmp/f.json");
  assert.throws(() => parseCloseGateFindingsCliArgs(["--verify-pre-approval", "--repo", REPO, "--pr", "1", "--head-sha", HEAD_SHA, "--operator-focus-file", "/tmp/f.json"]), /normal disposition pass/);
});

test("a missing --operator-focus-file is refused before any gh call", async () => {
  await withLedgerFile(makeLedger({ gate: "draft_gate", findings: [lowCode(1)] }), (ledgerPath) => withGhStub([], async (gh) => {
    await assert.rejects(closeGateFindings({ ledgerPath, operatorFocusFile: path.join(gh.repoRoot, "typo.json") }, gh), /operator focus file is missing or unreadable/);
  }));
});

test("converged close: a deferred, declined or malformed-marker thread and a round without a fixer delivery stay open", async () => {
  const finding = lowCode(1);
  const fp = fingerprintFinding(finding);
  for (const [label, extra, body] of [
    ["operator deferred", { deferred: [fp] }],
    ["handoff declined", { declined: [fp], candidate: true }],
    ["malformed marker", {}, `${lowMarker(finding)}\n<!-- dev-loops:finding ${"d".repeat(16)} severity=high angle=perf -->`],
    ["no fixer delivery (body-only)", { delivery: false, candidate: false }],
  ]) {
    const thread = threadNode({ id: "THREAD_D", commentId: 6004, body: body ?? lowMarker(finding) });
    const result = await convergedClose({ findings: [finding], threads: [thread], closes: [], ...extra });
    assert.equal(result.convergedActClosed, undefined, label);
    assert.equal(result.unresolvedGateThreadCount, 1, label);
  }
});

test("converged close: a thread with one accepted low and a merged thread with two close, and a rerun adds no reply", async () => {
  const findings = [lowCode(1), lowCode(2), lowCode(3)];
  const single = threadNode({ id: "THREAD_D", commentId: 6004, body: lowMarker(findings[0]) });
  const merged = threadNode({ id: "THREAD_E", commentId: 6005, body: `${lowMarker(findings[1])}\n${lowMarker(findings[2])}` });
  const first = await convergedClose({ findings, threads: [single, merged], closes: [[6004, "THREAD_D"], [6005, "THREAD_E"]] });
  assert.equal(first.convergedActClosed, 2);
  assert.equal(first.unresolvedGateThreadCount, 0);
  const rerun = await convergedClose({ findings, threads: [{ ...single, isResolved: true }, { ...merged, isResolved: true }], closes: [] });
  assert.equal(rerun.convergedActClosed, undefined);
  assert.equal(rerun.dispositionFailures, undefined);
});

test("converged close: an unaccepted, above-low or PR-body marker, and an unconverged comment, leave the thread open", async () => {
  const accepted = lowCode(1);
  const medium = lowCode(2, { severity: "medium" });
  const prBody = lowCode(2, { remedyKind: "pr_body" });
  for (const [label, other, findings, converged] of [
    ["no accepted finding", lowCode(9), [accepted], true],
    ["medium", medium, [accepted, medium], true],
    ["pr body", prBody, [accepted, prBody], true],
    ["not converged", accepted, [accepted], false],
  ]) {
    const thread = threadNode({ id: "THREAD_D", commentId: 6004, body: `${lowMarker(accepted)}\n${lowMarker(other)}` });
    const result = await convergedClose({ findings, threads: [thread], closes: [], converged });
    assert.equal(result.convergedActClosed, undefined, label);
    assert.equal(result.unresolvedGateThreadCount, 1, label);
  }
});

// The tables of the close kinds: a gh fake that records every write in order and keeps resolved threads resolved across runs.
function recordingGh({ threads, comments, liveBody, failures = [] }) {
  const writes = [];
  const resolved = new Set();
  const pending = new Set(failures);
  const ok = (value) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: "" });
  const write = (entry) => {
    const failed = pending.delete(`${entry[0]} ${entry[1]}`);
    writes.push(failed ? [...entry, "FAILED"] : entry);
    return failed ? { code: 1, stdout: "", stderr: "HTTP 500" } : null;
  };
  const runChild = async (_command, args, _env, stdin) => {
    const joined = args.join(" ");
    if (joined.includes("resolveReviewThread")) {
      const id = args.find((arg) => arg.startsWith("threadId=")).slice("threadId=".length);
      const failure = write(["resolve", id]);
      if (failure) return failure;
      resolved.add(id);
      return ok({ data: { resolveReviewThread: { thread: { id, isResolved: true } } } });
    }
    if (joined.includes("reviewThreads")) return { code: 0, stdout: threadsGraphqlResponse(threads.map((t) => ({ ...t, isResolved: resolved.has(t.id) }))), stderr: "" };
    if (joined === "api user") return ok({ login: AUTHENTICATED_LOGIN });
    if (joined.includes(`/pulls/${PR}/reviews`)) return ok([]);
    if (joined.includes(`/issues/${PR}/comments`)) return ok(comments.map((c) => ({ author_association: "MEMBER", user: { login: "maintainer", type: "User" }, ...c })));
    const reply = joined.match(/comments\/(\d+)\/replies/u);
    if (reply) return write(["reply", reply[1], JSON.parse(stdin).body]) ?? ok({ id: 7001, html_url: `https://github.com/${REPO}/pull/${PR}#discussion_r7001` });
    const root = joined.match(/pulls\/comments\/(\d+)/u);
    if (root) {
      const thread = threads.find((t) => t.comments.nodes[0].databaseId === Number(root[1]));
      if (!args.includes("PATCH")) return ok({ id: Number(root[1]), body: thread.comments.nodes[0].body });
      return write(["patch", root[1], args.at(-1)]) ?? ok({ id: Number(root[1]) });
    }
    if (joined.includes("closingIssuesReferences")) return ok({ body: "", closingIssuesReferences: [] });
    if (joined.startsWith("pr view")) return ok({ body: liveBody });
    if (joined.includes("compare")) return ok({ status: "ahead" });
    throw new Error(`recordingGh: unexpected gh call: ${joined}`);
  };
  return { writes, gh: { env: runIdFreeEnv(), ghCommand: "gh", runChild: useGhBridge(runChild) } };
}

const kindThread = (id, commentId, finding) => threadNode({ id, commentId, body: `${buildFindingMarker({ fp: fingerprintFinding(finding), severity: finding.severity, angle: finding.angle, round: 1 })}\n**${finding.severity}** (\`${finding.angle}\`): ${finding.summary}` });
const kindFinding = (severity, summary, judgeDisposition, extra = {}) => ({ severity, angle: "perf", summary, judgeDisposition, judgeRationale: `${summary} rationale`, ...extra });
const convergedComment = (head) => ({ id: 8100, body: renderGateReviewCommentBody({ gate: "draft_gate", headSha: head, verdict: "clean", findingsSummary: "low", nextAction: "proceed", converged: { fixerCommit: convergedF, deltaDigest: `sha256:${"c".repeat(64)}` } }) });
const findingsDirOf = (repoRoot) => path.join(repoRoot, "tmp", "gate-findings", REPO.replace("/", "-"), `pr-${PR}`);
const writePriorAct = async (repoRoot, head, finding) => {
  await mkdir(findingsDirOf(repoRoot), { recursive: true });
  await writeFile(path.join(findingsDirOf(repoRoot), `draft_gate-${head}.json`), JSON.stringify({ repo: REPO, pr: PR, gate: "draft_gate", headSha: head, verdict: "findings_present", loggedAt: "2026-09-10T00:00:00.000Z", findings: [finding] }), "utf8");
};
const writeRetainedBody = async (repoRoot, headSha, body) => {
  const keyed = path.join(repoRoot, buildGateArtifactPath({ repo: REPO, pr: PR, gate: "draft_gate", headSha, tmpRoot: "tmp", suffix: prBodyReadSuffix(prBodySha256(body)) }));
  await mkdir(path.dirname(keyed), { recursive: true });
  await writeFile(keyed, `${body}\n`, "utf8");
};
const closeInRepo = async (ledger, setup) => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "close-kinds-"));
  try {
    const ledgerPath = path.join(repoRoot, "ledger.json");
    const run = await setup(repoRoot);
    await writeFile(ledgerPath, JSON.stringify(typeof ledger === "function" ? ledger(run) : ledger), "utf8");
    return await run.close({ ledgerPath, repoRoot });
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
};

test("one draft_gate run over a thread of each of the six close kinds keeps the order of the writes, failures and result", async () => {
  const deferOne = kindFinding("medium", "defer one", "defer");
  const deferTwo = kindFinding("medium", "defer two", "defer");
  const rejectOne = kindFinding("low", "reject one", "reject");
  const rejectTwo = kindFinding("low", "reject two", "reject");
  const evidence = kindFinding("low", "evidence", "act", { remedyKind: "evidence_only" });
  const bodyEdit = kindFinding("medium", "body edit", "act", { remedyKind: "pr_body" });
  const fixed = kindFinding("medium", "fixed earlier", "act");
  const converged = kindFinding("low", "converged", "act", { files: ["src/cache.mjs"], line: 3 });
  const findings = [deferOne, deferTwo, rejectOne, rejectTwo, evidence, bodyEdit, converged];
  const threads = [deferOne, deferTwo, rejectOne, rejectTwo, evidence, bodyEdit, fixed, converged].map((finding, i) => kindThread(`T${i + 1}`, 6001 + i, finding));
  let heads;
  await closeInRepo(
    ({ head }) => makeLedger({ gate: "draft_gate", headSha: head, provenance: { perAngle: [{ angle: "perf", reviewer: "review-a" }] }, prBodySha256: prBodySha256(BODY_OLD), findings }),
    async (repoRoot) => {
      initGitFixture(repoRoot);
      const prior = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      runGitFixture(repoRoot, ["commit", "-q", "--allow-empty", "-m", "fix"]);
      const head = runGitFixture(repoRoot, ["rev-parse", "HEAD"]);
      heads = { prior, head };
      await writePriorAct(repoRoot, prior, fixed);
      await writeRetainedBody(repoRoot, head, BODY_OLD);
      await writeFixerDelivery(repoRoot, { repo: REPO, pr: PR, reviewed: head, fixed: convergedF, actList: [converged] });
      return {
        head,
        close: async ({ ledgerPath }) => {
          const { writes, gh } = recordingGh({ threads, comments: [convergedComment(head)], liveBody: BODY_NEW, failures: ["reply 6002", "reply 6004"] });
          const result = await closeGateFindings({ ledgerPath }, { ...gh, repoRoot });
          const stable = (value) => JSON.stringify(value).replaceAll(heads.head, "HEAD").replaceAll(heads.prior, "PRIOR");
          assert.deepEqual(JSON.parse(stable(writes)), [
            ["patch", "6001", "body=<!-- dev-loops:finding 0e01c6f1af9f4d1f severity=medium angle=perf round=1 disposition=deferred issue=42 -->\n**medium** (`perf`): defer one"],
            ["reply", "6001", "Deferred at gate close (round 1, fingerprint 0e01c6f1af9f4d1f, severity medium, angle perf): Examined on merits: \"defer one\" was reviewed against current scope and acceptance criteria; defer one rationale. the judge deferred this finding as outside this PR's scope; recorded in this thread's marker (issue=42)."],
            ["resolve", "T1"],
            ["patch", "6002", "body=<!-- dev-loops:finding e13e709b134fb26f severity=medium angle=perf round=1 disposition=deferred issue=42 -->\n**medium** (`perf`): defer two"],
            ["reply", "6002", "Deferred at gate close (round 1, fingerprint e13e709b134fb26f, severity medium, angle perf): Examined on merits: \"defer two\" was reviewed against current scope and acceptance criteria; defer two rationale. the judge deferred this finding as outside this PR's scope; recorded in this thread's marker (issue=42).", "FAILED"],
            ["reply", "6003", "Closed at gate close (round 1, fingerprint 5bfff61e1fdf3521, severity low, angle perf): Examined on merits: \"reject one\" was reviewed against current scope and acceptance criteria; the judge rejected the finding — reject one rationale."],
            ["resolve", "T3"],
            ["reply", "6004", "Closed at gate close (round 1, fingerprint 1d313de8ffaab776, severity low, angle perf): Examined on merits: \"reject two\" was reviewed against current scope and acceptance criteria; the judge rejected the finding — reject two rationale.", "FAILED"],
            ["reply", "6005", "Closed at gate close (round 1, fingerprint 7f69aa747e2e13a5, severity low, angle perf): Examined on merits: \"evidence\" was accepted by the judge with an evidence-only remedy, so no file change applies — evidence rationale."],
            ["resolve", "T5"],
            ["reply", "6006", "Closed at gate close (round 1, fingerprint af796fe202b04a27, severity medium, angle perf): Examined on merits: \"body edit\" was accepted by the judge with a PR-body remedy, and the PR body changed after the verdict (digest 93b413e877c1 to 5ac83f0dce8c), so no file change applies."],
            ["resolve", "T6"],
            ["reply", "6007", "Closed at gate close (round 1, fingerprint a42b5302fa65face, severity medium, angle perf): Examined on merits: \"fixed earlier\" was accepted by the judge in an earlier round, the head moved, and the round at head HEAD did not raise it again."],
            ["resolve", "T7"],
            ["reply", "6008", `Closed at gate close (round 1, fingerprint 5360d0ad78a53932, severity low, angle perf): Examined on merits: "converged" was accepted by the judge as a low or nit finding, and the fixer delivered a fix at head ${convergedF}. No reviewer checked this fix yet; pre_approval_gate reviews the fixed head.`],
            ["resolve", "T8"],
          ]);
          assert.equal(stable(result), JSON.stringify({
            ok: true, repo: REPO, pr: PR, gate: "draft_gate", headSha: "HEAD", round: 1, deferredResolved: 1, rejectClosed: 1, evidenceOnlyClosed: 1, prBodyActClosed: 1, fixedActClosed: 1, unresolvedGateThreadCount: 2, foldedFiled: 0, convergedActClosed: 1, followUpIssueNumber: 42,
            dispositionFailures: [
              { commentId: 6002, threadId: "T2", severity: "medium", angle: "perf", error: "gh command failed: HTTP 500" },
              { commentId: 6004, threadId: "T4", severity: "low", angle: "perf", error: "gh command failed: HTTP 500" },
            ],
          }));
        },
      };
    },
  );
});

test("converged close: a pr_body act of operator-focus is closed by the PR-body pass and again by the converged pass", async () => {
  const finding = kindFinding("low", "focus body edit", "act", { angle: "operator-focus", remedyKind: "pr_body", files: ["src/cache.mjs"], line: 3 });
  await closeInRepo(
    makeLedger({ gate: "draft_gate", prBodySha256: prBodySha256(BODY_OLD), findings: [finding] }),
    async (repoRoot) => {
      await writeRetainedBody(repoRoot, HEAD_SHA, BODY_OLD);
      await writeFixerDelivery(repoRoot, { repo: REPO, pr: PR, reviewed: HEAD_SHA, fixed: convergedF, actList: [finding] });
      return {
        close: async ({ ledgerPath }) => {
          const { writes, gh } = recordingGh({ threads: [kindThread("T1", 6001, finding)], comments: [convergedComment(HEAD_SHA)], liveBody: BODY_NEW });
          const result = await closeGateFindings({ ledgerPath }, { ...gh, repoRoot });
          assert.deepEqual(writes, [
            ["reply", "6001", "Closed at gate close (round 1, fingerprint d80f3298eb931f76, severity low, angle operator-focus): Examined on merits: \"focus body edit\" was accepted by the judge with a PR-body remedy, and the PR body changed after the verdict (digest 93b413e877c1 to 5ac83f0dce8c), so no file change applies."],
            ["resolve", "T1"],
            ["reply", "6001", `Closed at gate close (round 1, fingerprint d80f3298eb931f76, severity low, angle operator-focus): Examined on merits: "focus body edit" was accepted by the judge as a low or nit finding, and the fixer delivered a fix at head ${convergedF}. No reviewer checked this fix yet; pre_approval_gate reviews the fixed head.`],
            ["resolve", "T1"],
          ]);
          // The count goes below 0 because both passes count the one thread.
          assert.equal(JSON.stringify(result), JSON.stringify({ ok: true, repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD_SHA, round: 1, deferredResolved: 0, rejectClosed: 0, evidenceOnlyClosed: 0, prBodyActClosed: 1, fixedActClosed: 0, unresolvedGateThreadCount: -1, foldedFiled: 0, convergedActClosed: 1 }));
        },
      };
    },
  );
});

test("converged close: a thread the inline fixed pass recorded as not fixed is closed by the converged pass", async () => {
  const finding = kindFinding("low", "inline low", "act", { files: ["src/cache.mjs"], line: 3 });
  await closeInRepo(
    makeLedger({ gate: "draft_gate", verdict: "clean", executionMode: "inline_single_agent", findings: [finding] }),
    async (repoRoot) => {
      await writePriorAct(repoRoot, nthHeadSha(1), finding);
      await writeFixerDelivery(repoRoot, { repo: REPO, pr: PR, reviewed: HEAD_SHA, fixed: convergedF, actList: [finding] });
      return {
        close: async ({ ledgerPath }) => {
          const { writes, gh } = recordingGh({ threads: [kindThread("T1", 6001, finding)], comments: [convergedComment(HEAD_SHA)] });
          const result = await closeGateFindings({ ledgerPath }, { ...gh, repoRoot });
          assert.deepEqual(writes, [
            ["reply", "6001", `Closed at gate close (round 1, fingerprint 2a7f4c0bf824320c, severity low, angle perf): Examined on merits: "inline low" was accepted by the judge as a low or nit finding, and the fixer delivered a fix at head ${convergedF}. No reviewer checked this fix yet; pre_approval_gate reviews the fixed head.`],
            ["resolve", "T1"],
          ]);
          assert.equal(JSON.stringify(result), JSON.stringify({
            ok: true, repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD_SHA, round: 1, deferredResolved: 0, rejectClosed: 0, evidenceOnlyClosed: 0, prBodyActClosed: 0, fixedActClosed: 0, unresolvedGateThreadCount: 0, foldedFiled: 0, convergedActClosed: 1,
            dispositionFailures: [{ commentId: 6001, threadId: "T1", severity: "low", angle: "perf", error: `act thread T1 is not fixed at head ${HEAD_SHA}. Recovery: emit a full-phase fixer order with \`scripts/loop/emit-fixer-work-order.mjs --phase full --harness <claude|pi|codex> --repo ${REPO} --pr ${PR} --head-sha ${HEAD_SHA} --threads-file <capture>\` for this thread (capture it with \`scripts/github/capture-review-threads.mjs --repo ${REPO} --pr ${PR} --unresolved --bodies\`), push, and run the next gate round.` }],
          }));
        },
      };
    },
  );
});

test("a second run at the same head completes a close that failed between two threads and replies to the closed thread only once", async () => {
  const findings = [kindFinding("low", "first", "reject"), kindFinding("low", "second", "reject")];
  const threads = findings.map((finding, i) => kindThread(`T${i + 1}`, 6001 + i, finding));
  await closeInRepo(makeLedger({ gate: "draft_gate", findings }), async (repoRoot) => ({
    close: async ({ ledgerPath }) => {
      const { writes, gh } = recordingGh({ threads, comments: [], failures: ["resolve T2"] });
      const first = await closeGateFindings({ ledgerPath }, { ...gh, repoRoot });
      const firstWrites = writes.splice(0);
      const second = await closeGateFindings({ ledgerPath }, { ...gh, repoRoot });
      const reply = (commentId, fp, summary) => ["reply", commentId, `Closed at gate close (round 1, fingerprint ${fp}, severity low, angle perf): Examined on merits: "${summary}" was reviewed against current scope and acceptance criteria; the judge rejected the finding — ${summary} rationale.`];
      const secondReply = reply("6002", "e1196e6559fdfe4c", "second");
      assert.deepEqual(firstWrites, [reply("6001", "995db77a45b8d013", "first"), ["resolve", "T1"], secondReply, ["resolve", "T2", "FAILED"]]);
      assert.deepEqual(writes, [secondReply, ["resolve", "T2"]]);
      const result = (unresolvedGateThreadCount) => ({ ok: true, repo: REPO, pr: PR, gate: "draft_gate", headSha: HEAD_SHA, round: 1, deferredResolved: 0, rejectClosed: 1, evidenceOnlyClosed: 0, prBodyActClosed: 0, fixedActClosed: 0, unresolvedGateThreadCount, foldedFiled: 0 });
      assert.equal(JSON.stringify(first), JSON.stringify({ ...result(1), dispositionFailures: [{ commentId: 6002, threadId: "T2", severity: "low", angle: "perf", error: "gh command failed: HTTP 500" }] }));
      assert.equal(JSON.stringify(second), JSON.stringify(result(0)));
    },
  }));
});
