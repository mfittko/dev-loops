import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, test } from "bun:test";
import { sha256Hex } from "@dev-loops/core/loop/sha256";
import { parseReviewThreads } from "@dev-loops/core/github/review-threads";

import { initGitFixture, makeGhMock, runIdFreeEnv, runNode, useGhBridge } from "../_helpers.mjs";
import {
  parseVerifyFixerDispositionCliArgs,
  verifyFixerDisposition,
  assertDescendantThreadSites,
  publishReport,
  checkLowOnlyDraftExit,
} from "../../scripts/github/verify-fixer-disposition.mts";
import { writeFixerDelivery } from "../_fixer-delivery.mjs";
import { fingerprintFinding } from "../../scripts/github/_gate-finding-text.mts";
import { DELIVERY_WAIT_SECONDS, fixerReportPath, pullReceiptPath, pullWorkOrder, templateReceiptPath, verifyPulledResult, workOrderDigest } from "../../scripts/github/_work-order-protocol.mts";
import { emitFixerWorkOrder } from "../../scripts/loop/emit-fixer-work-order.mts";
import { gitEnvNoDirOverrides as gitEnvNoDirOverridesBase } from "../../scripts/loop/_repo-root-resolver.mts";
import { operatorFocusDigestEntry } from "../../scripts/loop/_operator-focus.mts";
import { resolveFixerDispositionInput } from "../../scripts/loop/detect-pr-gate-coordination-state.mts";
import { buildLogPath } from "../../scripts/github/write-gate-findings-log.mts";
import { readGateContext } from "../../scripts/github/_gate-context-reader.mts";
import { main as writeGateContextMain } from "../../scripts/github/write-gate-context.mts";

// Fixture git also ignores an ambient GIT_INDEX_FILE, which would redirect every add and commit.
// The variable is removed for the whole file.
const gitEnvNoDirOverrides = () => ({ ...gitEnvNoDirOverridesBase(), GIT_INDEX_FILE: undefined });
const ambientGitIndexFile = process.env.GIT_INDEX_FILE;
delete process.env.GIT_INDEX_FILE;
afterAll(() => {
  if (ambientGitIndexFile !== undefined) process.env.GIT_INDEX_FILE = ambientGitIndexFile;
});

const REPO = "owner/repo";
const PR = 1975;
const HEAD_SHA = "a".repeat(40);
const FIX_SHA = "b".repeat(40);
const initialHistories = new Map();
afterAll(async () => {
  for (const history of initialHistories.values()) {
    await history.ready?.catch(() => {});
    if (history.root) await rm(history.root, { recursive: true, force: true });
  }
});

async function initPristineGitFixture(root, site = false) {
  const text = site ? typeof site === "string" ? site : "one\ntwo\nthree\nfour\nfive\n" : null;
  const history = initialHistories.get(text) ?? {};
  initialHistories.set(text, history);
  history.ready ??= (async () => {
    history.root = await mkdtemp(path.join(os.tmpdir(), "fixer-initial-history-"));
    initGitFixture(history.root, { branch: "issue-1" });
    if (text) {
      await writeFile(path.join(history.root, "site.txt"), text);
      execFileSync("git", ["-C", history.root, "add", "site.txt"], { env: gitEnvNoDirOverrides() });
      execFileSync("git", ["-C", history.root, "commit", "-qm", "site"], { env: gitEnvNoDirOverrides() });
    }
    history.head = execFileSync("git", ["-C", history.root, "rev-parse", "HEAD"], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
  })();
  await history.ready;
  await cp(path.join(history.root, ".git"), path.join(root, ".git"), { recursive: true });
  if (text) await writeFile(path.join(root, "site.txt"), text);
  return history.head;
}

test("pristine fixture histories initialize simultaneously with independent Git copies", async () => {
  await withRepoRoot(async (left) => withRepoRoot(async (right) => {
    const [leftHead, rightHead] = await Promise.all([initPristineGitFixture(left), initPristineGitFixture(right)]);
    const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
    const head = git(right, "rev-parse", "HEAD");
    assert.equal(leftHead, rightHead);
    assert.notEqual((await stat(path.join(left, ".git", "config"))).ino, (await stat(path.join(right, ".git", "config"))).ino);
    git(left, "commit", "-q", "--allow-empty", "-m", "independent mutation");
    assert.equal(git(right, "rev-parse", "HEAD"), head);
    for (const history of [...initialHistories.values()].filter((entry) => entry.root)) {
      assert.equal(git(history.root, "rev-parse", "HEAD"), history.head);
      assert.equal(existsSync(path.join(history.root, ".git", "worktrees")), false);
      assert.equal(existsSync(path.join(history.root, "tmp")), false);
    }
  }));
});

// The refusal each historical-root scenario must name: the kind and the reason text of assertDescendantThreadSites.
const SITE_REFUSALS = {
  overlap: ["changed", "later commit overlaps the thread range"],
  revert: ["changed", "later commit overlaps the thread range"],
  "offset-touch": ["changed", "later commit overlaps the thread range"],
  "multi-hunk": ["changed", "later commit overlaps the thread range"],
  multiline: ["changed", "later commit overlaps the thread range"],
  rename: ["unverifiable", "site file replaced, deleted or binary"],
  delete: ["unverifiable", "site file replaced, deleted or binary"],
  binary: ["unverifiable", "site file replaced, deleted or binary"],
  mode: ["unverifiable", "site file replaced, deleted or binary"],
  merge: ["changed", "later commit overlaps the thread range"],
  left: ["unverifiable", "unsupported historical coordinates"],
  missing: ["unverifiable", "unsupported historical coordinates"],
  foreign: ["unverifiable", "historical root identity mismatch"],
  unknown: ["unverifiable", "history unavailable"],
};

for (const change of ["miss", "metadata-text", "mode", "offset", "offset-touch", "multi-hunk", "multiline", "overlap", "revert", "rename", "delete", "binary", "left", "missing", "foreign", "unknown", "merge"]) test(`C19 historical root proof: ${change}`, async () => {
  await withRepoRoot(async (root) => {
    await initPristineGitFixture(root);
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
    const file = path.join(root, "site.txt"), original = "one\ntwo\nthree\nfour\nfive\n";
    const commit = async (text) => { await writeFile(file, text); git("add", "-A"); git("commit", "-qm", "site change"); return git("rev-parse", "HEAD"); };
    const origin = await commit(original);
    const candidate = await commit(original.replace("three", "fixed"));
    if (["offset", "offset-touch"].includes(change)) { await commit(`before\n${original.replace("three", "fixed")}`); if (change === "offset-touch") await commit(`before\n${original.replace("three", "changed")}`); }
    else if (change === "multi-hunk") await commit(`before\n${original.replace("three", "changed")}`);
    else if (change === "multiline") await commit(original.replace("two", "changed").replace("three", "fixed"));
    else if (change === "rename") { git("mv", "site.txt", "renamed.txt"); git("commit", "-qm", "rename"); }
    else if (change === "delete") { git("rm", "site.txt"); git("commit", "-qm", "delete"); }
    else if (change === "binary") await commit("\0binary\n");
    else if (change === "metadata-text") {
      await commit(original.replace("three", "fixed") + "// use the new model\nBinary files a and b differ\nGIT binary patch\ndeleted file mode 100644\nnew file mode 100644\nold mode 100644\nnew mode 100755\n");
      await commit(original.replace("three", "fixed"));
    }
    else if (change === "mode") { git("update-index", "--chmod=+x", "site.txt"); git("commit", "-qm", "mode change"); }
    else if (change === "merge") { git("checkout", "-qb", "other"); await commit(original.replace("three", "changed")); git("checkout", "issue-1"); git("merge", "--no-ff", "other", "-m", "merge"); }
    else { await commit(original.replace("three", ["overlap", "revert"].includes(change) ? "changed" : "fixed").replace("five", "elsewhere")); }
    if (change === "revert") await commit(original.replace("three", "fixed"));
    const head = git("rev-parse", "HEAD");
    const comment = { id: 1, node_id: "root", pull_request_url: `https://api.github.com/repos/${REPO}/pulls/${PR}`, path: "site.txt", original_commit_id: origin,
      original_start_line: 2, original_line: 3, side: change === "left" ? "LEFT" : "RIGHT", start_side: "RIGHT" };
    if (change === "missing") comment.original_line = null;
    if (change === "foreign") comment.node_id = "foreign";
    if (change === "unknown") comment.original_commit_id = "d".repeat(40);
    const deps = { env: runIdFreeEnv(), ghCommand: "gh", runChild: useGhBridge(async (cmd, args) => {
      if (cmd === "gh") return { code: 0, stdout: JSON.stringify(comment), stderr: "" };
      const result = spawnSync(cmd, args, { cwd: root, env: gitEnvNoDirOverrides(), encoding: "utf8" });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    }) };
    const proof = () => assertDescendantThreadSites({ repo: REPO, pr: PR, candidateHead: candidate, headSha: head,
      handoff: { dispositions: [{ threadId: "t", disposition: "tackled" }] },
      parsed: { comments: [{ threadId: "t", id: "root", databaseId: "1" }] }, repoRoot: root }, deps);
    if (["miss", "offset", "metadata-text"].includes(change)) await proof();
    else {
      const [kind, reason] = SITE_REFUSALS[change];
      await assert.rejects(proof, (error) => error.message.startsWith(`thread_site_${kind}: t (${candidate} -> ${head}): ${reason};`));
    }
  });
});

// ADR 0330: a proven base-only merge between X and H passes the descendant site check.
for (const scenario of ["carried", "rejected", "touch-revert", "site-differs", "unresolvable-base-ref", "throws"]) test(`base-only merge thread site carry: ${scenario}`, async () => {
  await withRepoRoot(async (root) => {
    await initPristineGitFixture(root);
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
    const original = "one\ntwo\nthree\nfour\nfive\n";
    const commit = async (name, text, message = "change") => { await writeFile(path.join(root, name), text); git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
    const origin = await commit("site.txt", original);
    const candidate = await commit("site.txt", original.replace("three", "fixed"));
    if (scenario === "touch-revert") {
      await commit("site.txt", original.replace("three", "changed"));
      await commit("site.txt", original.replace("three", "fixed"));
    }
    git("checkout", "-qb", "base-line", candidate);
    await commit(scenario === "site-differs" ? "site.txt" : "other.txt", scenario === "site-differs" ? original.replace("three", "fixed").replace("five", "elsewhere") : "base change\n", "base change");
    git("checkout", "-q", "issue-1");
    git("merge", "--no-ff", "base-line", "-m", "merge base");
    const head = git("rev-parse", "HEAD");
    const comment = { id: 1, node_id: "root", pull_request_url: `https://api.github.com/repos/${REPO}/pulls/${PR}`, path: "site.txt", original_commit_id: origin,
      original_start_line: 2, original_line: 3, side: "RIGHT", start_side: "RIGHT" };
    const deps = { env: runIdFreeEnv(), ghCommand: "gh", runChild: useGhBridge(async (cmd, args) => {
      if (cmd === "gh") return { code: 0, stdout: JSON.stringify(comment), stderr: "" };
      const result = spawnSync(cmd, args, { cwd: root, env: gitEnvNoDirOverrides(), encoding: "utf8" });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    }) };
    const proof = () => assertDescendantThreadSites({ repo: REPO, pr: PR, candidateHead: candidate, headSha: head, baseRef: scenario === "unresolvable-base-ref" ? "refs/heads/missing" : "base-line",
      baseOnlyMergeCarries: async () => { if (scenario === "throws") throw new Error("predicate failed"); return scenario !== "rejected"; },
      handoff: { dispositions: [{ threadId: "t", disposition: "tackled" }] },
      parsed: { comments: [{ threadId: "t", id: "root", databaseId: "1" }] }, repoRoot: root }, deps);
    if (scenario === "carried") await proof();
    else await assert.rejects(proof, (error) => new RegExp(`${scenario === "touch-revert" ? "thread_site_changed" : "thread_site_unverifiable"}: t`).test(error.message)
      && /pre_approval_gate/.test(error.message) && /draft_gate/.test(error.message));
  });
});

function threadsPayload(threads) {
  return `${JSON.stringify({
    data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } },
  })}\n`;
}

function threadsCallEntry(threads, extra = {}) {
  return {
    assertArgs: ["api", "graphql", "--field", `owner=owner`, "--field", `name=repo`, "--field", `pr=${PR}`],
    stdout: threadsPayload(threads),
    ...extra,
  };
}

function compareEntry(sha, status, head = HEAD_SHA) {
  return {
    assertArgs: ["api", `repos/${REPO}/compare/${sha}...${head}`],
    stdout: `${JSON.stringify({ status })}\n`,
  };
}

async function withRepoRoot(fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "verify-fixer-disposition-"));
  try {
    return await fn(tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function liveHeadEntry(headRefOid = HEAD_SHA, statusCheckRollup = []) {
  // The checks are one read and the base branch another, which names the head again.
  return [
    { assertArgs: ["pr", "view", String(PR), "--json", "headRefOid,statusCheckRollup"], stdout: `${JSON.stringify({ headRefOid, statusCheckRollup })}\n` },
    { assertArgs: ["pr", "view", String(PR), "--json", "baseRefName,headRefOid"], stdout: `${JSON.stringify({ headRefOid, baseRefName: "main" })}\n` },
  ];
}

// Prepends the live-head read the verifier makes before any checkpoint write.
function runtime(entries, repoRoot, { live = true } = {}) {
  const { runChild, calls } = makeGhMock((live ? [liveHeadEntry(), ...entries] : entries).flat());
  return { deps: { env: runIdFreeEnv(), ghCommand: "gh", runChild, repoRoot }, calls };
}
const ghCount = (calls) => calls.filter((call) => call.command !== "git").length;

const REF = `fixer:${REPO}#${PR}:${HEAD_SHA}:f1-0000abcd`;

// ADR 0106 delivery evidence for a full-phase fixer: the emit plan, its pull
// receipt under <repoRoot>/tmp, and the disposition handoff at the plan's outputRef.
async function deliver(repoRoot, dispositions, {
  handoffHead = HEAD_SHA, orderHead = HEAD_SHA, phase = "full", receipt = {}, writeReceipt = true, writeHandoff = true, pulledAt = new Date(Date.now() - 1000).toISOString(),
  receiptMtime = null, handoffText = null, actList = null, editActListAfter = false, threads = null, review = null, operatorFocus = null, source = null, reviewShaPrefix = "", templateReceipt = {}, gate = null,
} = {}) {
  const dir = path.join(repoRoot, "tmp", "gate-fixer", "owner-repo", `pr-${PR}`);
  const outputRef = path.join(dir, "f1-0000abcd", "fixer-disposition.json");
  const actListPath = path.join(dir, "act-list.json");
  const workOrder = { role: "fixer", phase, target: { repo: REPO, pr: PR }, headSha: orderHead, mutationAuthority: { branch: "issue-1" }, outputRefs: [outputRef], ...(gate ? { gate } : {}), ...(source ? { source } : {}), ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}), ...(actList ? { requiredReads: [{ kind: "act-list", path: actListPath, sha256: createHash("sha256").update(JSON.stringify(actList)).digest("hex") }] } : {}) };
  const plan = { workOrderRef: REF, workOrderDigest: workOrderDigest(workOrder), executionIdentity: "f1-0000abcd", workOrder };
  if (threads) {
    const threadsSource = path.join(dir, "threads.json");
    workOrder.requiredReads = [{ kind: "threads", path: threadsSource, sha256: createHash("sha256").update(JSON.stringify(threads)).digest("hex") }];
    workOrder.authority = { sourceDigest: sha256Hex(threads).slice(7) };
    await mkdir(dir, { recursive: true });
    await writeFile(threadsSource, JSON.stringify(threads));
    plan.workOrderDigest = workOrderDigest(workOrder);
  }
  if (review) {
    // A review-body order pins the snapshot the emitter wrote (reviewId, bodySha256).
    const reviewSource = path.join(dir, "review-body.json");
    Object.assign(workOrder, { source: "review-body", authority: { sourceDigest: sha256Hex(review).slice(7) }, requiredReads: [{ kind: "review-body", path: reviewSource, sha256: `${reviewShaPrefix}${createHash("sha256").update(JSON.stringify(review)).digest("hex")}` }] });
    await mkdir(dir, { recursive: true });
    await writeFile(reviewSource, JSON.stringify(review));
    plan.workOrderDigest = workOrderDigest(workOrder);
  }
  const planPath = path.join(dir, "fixer-emit-plan.json");
  await mkdir(path.dirname(outputRef), { recursive: true });
  await writeFile(planPath, JSON.stringify(plan));
  if (actList) await writeFile(actListPath, JSON.stringify(editActListAfter ? [] : actList));
  if (writeReceipt) {
    const receiptPath = pullReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd");
    await mkdir(path.dirname(receiptPath), { recursive: true });
    await writeFile(receiptPath, JSON.stringify({
      role: "fixer", workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity, templateDigest: TEMPLATE_DIGEST, pulledAt, subject: { planPath }, ...receipt,
    }));
    // `templateReceipt: null` leaves the template pull undone; an object overrides the template receipt's fields.
    if (templateReceipt !== null) await writeTemplateReceipt(repoRoot, { workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity }, templateReceipt);
  }
  if (writeHandoff) await writeFile(outputRef, handoffText ?? JSON.stringify({ headSha: handoffHead, dispositions }));
  if (receiptMtime) {
    await utimes(pullReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd"), receiptMtime, receiptMtime);
    if (writeReceipt) await utimes(templateReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd"), receiptMtime, receiptMtime);
    if (writeHandoff) await utimes(outputRef, 1, 1);
  }
  return planPath;
}

// Acceptance needs the context receipt's pinned template digest and a matching template receipt (ADR 2482).
const TEMPLATE_DIGEST = `sha256:${"7".repeat(64)}`;
async function writeTemplateReceipt(root, { workOrderRef, workOrderDigest, executionIdentity }, override = {}) {
  const file = templateReceiptPath(path.join(root, "tmp"), workOrderRef, executionIdentity);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ role: "fixer", workOrderRef, workOrderDigest, executionIdentity, templateDigest: TEMPLATE_DIGEST, ...override }));
}

async function boundFixture(root, writeHandoff = false, setup = {}) {
  const planPath = await deliver(root, TACKLED, { writeHandoff, ...setup });
  const plan = JSON.parse(await readFile(planPath));
  const prompt = `Historical prose.\n## Work order\n\n\`\`\`json\n${JSON.stringify(plan.workOrder, null, 2)}\n\`\`\`\n`;
  plan.materializationHash = sha256Hex(prompt);
  await mkdir(path.join(path.dirname(planPath), "work-orders"), { recursive: true });
  await writeFile(path.join(path.dirname(planPath), "work-orders", `${plan.executionIdentity}.md`), prompt);
  await writeFile(planPath, JSON.stringify(plan));
  const receiptPath = pullReceiptPath(path.join(root, "tmp"), plan.workOrderRef, plan.executionIdentity);
  const subject = { repo: REPO, pr: PR, headSha: HEAD_SHA, branch: "issue-1", phase: "full", planPath };
  await writeFile(receiptPath, JSON.stringify({ ...plan, role: "fixer", subject, templateDigest: TEMPLATE_DIGEST }));
  await writeTemplateReceipt(root, plan);
  if (writeHandoff) {
    // The handoff must postdate the later of the two receipts, so both are dated before it.
    await utimes(receiptPath, 1, 1);
    await utimes(templateReceiptPath(path.join(root, "tmp"), plan.workOrderRef, plan.executionIdentity), 1, 1);
  }
  return { plan, planPath, receiptPath, subject };
}

// A review-body order (emit-fixer-work-order.mjs --review-id): one pinned review, answered by a marker comment, never a thread.
const REVIEW_BODY = "Rename foo to bar.";
const REVIEW = { repo: REPO, pr: PR, reviewId: "PRR_R1", state: "CHANGES_REQUESTED", commitId: HEAD_SHA, author: "alice", authorAssociation: "COLLABORATOR",
  submittedAt: "2026-11-01T10:00:00Z", body: REVIEW_BODY, bodySha256: createHash("sha256").update(REVIEW_BODY).digest("hex") };
const REVIEW_HANDOFF = [{ reviewId: "PRR_R1", fixingCommitSha: FIX_SHA, disposition: "tackled" }];
const claim = (entry) => ({ matchByClaims: true, ...entry });
const reviewsEntry = (reviews = [{ node_id: "PRR_R1", body: REVIEW_BODY }]) => claim({ assertArgs: [`repos/${REPO}/pulls/${PR}/reviews?per_page=100`], stdout: JSON.stringify([reviews]) });
const markerLine = (association = "OWNER") => JSON.stringify({ id: 5, user: { login: "op", type: "User" }, author_association: association,
  body: `<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->\nAddressed review PRR_R1 in commit ${FIX_SHA}.` });
const commentsEntry = (stdout = "") => claim({ assertArgs: [`repos/${REPO}/issues/${PR}/comments`, "--paginate"], stdout });
const markerPostEntry = claim({ assertArgs: ["issue", "comment", String(PR)], assertArgContains: [`<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->`], stdout: JSON.stringify({ html_url: "https://example.com/c" }) });
const reviewBodyEntries = (...comments) => [reviewsEntry(), ...liveHeadEntry().map(claim),claim(threadsCallEntry([])), ...ciEntries(HEAD_SHA).map(claim), claim(compareEntry(FIX_SHA, "ahead")), claim(compareEntry(HEAD_SHA, "ahead", FIX_SHA)), ...comments];
const posts = (calls) => calls.filter((call) => call.args[0] === "issue" && call.args[1] === "comment");
const posted = (comment) => claim({ ...markerPostEntry, stdout: JSON.stringify({ html_url: "https://example.com/c", ...comment }) });

test("review-body: the verifier posts one marker comment citing the fixing commit, and re-entry posts nothing", async () => {
  for (const reentry of [false, true]) await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const { deps, calls } = runtime(reviewBodyEntries(...(reentry ? [commentsEntry(markerLine())] : [commentsEntry(), commentsEntry(), reviewsEntry(), markerPostEntry, commentsEntry(markerLine())])), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.complete, true, JSON.stringify(result));
    assert.equal(posts(calls).length, reentry ? 0 : 1);
    if (!reentry) assert.ok(posts(calls)[0].args.some((arg) => arg.includes(`Addressed review PRR_R1 in commit ${FIX_SHA}.`)));
  });
});

test("review-body: a snapshot bound with a sha256:-prefixed hash and one bound with a bare hash both verify (issue 3471)", async () => {
  for (const reviewShaPrefix of ["", "sha256:"]) await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW, reviewShaPrefix });
    const { deps } = runtime(reviewBodyEntries(commentsEntry(markerLine())), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.complete, true, `${JSON.stringify(reviewShaPrefix)}: ${JSON.stringify(result)}`);
  });
});

test("review-body: a marker by an untrusted author, and --check without a marker, leave the entry reply_missing and post nothing", async () => {
  for (const comments of [[commentsEntry(markerLine("CONTRIBUTOR"))], [commentsEntry()]]) await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const { deps, calls } = runtime(reviewBodyEntries(...comments), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, deps);
    assert.equal(result.complete, false);
    assert.deepEqual(result.incomplete, [{ reviewId: "PRR_R1", expectedCommit: FIX_SHA, failedStep: "reply_missing" }]);
    assert.equal(posts(calls).length, 0);
  });
});

test("review-body: a foreign untrusted marker does not block the trusted verifier's own post", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const postedAs = posted({ user: { login: "op" }, author_association: "OWNER" });
    const userAs = claim({ assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "op" })}\n` });
    const foreign = JSON.stringify({ id: 4, user: { login: "mallory", type: "User" }, author_association: "CONTRIBUTOR", body: `<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->` });
    const { deps, calls } = runtime(reviewBodyEntries(commentsEntry(foreign), commentsEntry(foreign), userAs, reviewsEntry(), postedAs, commentsEntry(foreign + "\n" + markerLine("OWNER"))), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(posts(calls).length, 1);
    assert.equal(result.complete, true, JSON.stringify(result));
  });
});

test("review-body: the verifier's own untrusted marker after a foreign untrusted marker still posts nothing", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const foreign = JSON.stringify({ id: 4, user: { login: "mallory", type: "User" }, author_association: "CONTRIBUTOR", body: `<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->` });
    const both = foreign + "\n" + markerLine("CONTRIBUTOR");
    const { deps, calls } = runtime(reviewBodyEntries(commentsEntry(both), claim({ assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "op" })}\n` }), commentsEntry(both), commentsEntry(both)), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(posts(calls).length, 0);
    assert.equal(result.incomplete.some((entry) => entry.failedStep === "marker_author_untrusted"), true);
  });
});

test("review-body: an unreadable own login fails closed, so a foreign untrusted marker blocks the post", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const foreign = JSON.stringify({ id: 4, user: { login: "mallory", type: "User" }, author_association: "CONTRIBUTOR", body: `<!-- dev-loops:review-body-disposition review=PRR_R1 fix=${FIX_SHA} -->` });
    const userFails = claim({ assertArgs: ["api", "user"], code: 1, stderr: "boom", stdout: "" });
    const { deps, calls } = runtime(reviewBodyEntries(commentsEntry(foreign), userFails, commentsEntry(foreign), commentsEntry(foreign)), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(posts(calls).length, 0);
    assert.equal(result.complete, false);
    assert.equal(result.incomplete.some((entry) => entry.failedStep === "marker_author_untrusted"), true);
  });
});

test("review-body: a fixing commit that the reviewed commit already contains posts nothing and fails fix_not_after_review", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const entries = reviewBodyEntries(commentsEntry()).map((entry) => (entry.assertArgs?.[1] === `repos/${REPO}/compare/${HEAD_SHA}...${FIX_SHA}` ? claim(compareEntry(HEAD_SHA, "behind", FIX_SHA)) : entry));
    const { deps, calls } = runtime(entries, repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(posts(calls).length, 0);
    assert.equal(result.complete, false);
    assert.deepEqual(result.incomplete, [{ reviewId: "PRR_R1", expectedCommit: FIX_SHA, failedStep: "fix_not_after_review" }]);
  });
});

test("review-body: a changed body, a vanished review and a missing handoff entry refuse with a named remedy", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    for (const [reviews, pattern] of [[[{ node_id: "PRR_R1", body: "Rename foo to baz." }], /review PRR_R1 changed after the work order pinned its body; re-emit the work order: .*emit-fixer-work-order\.mjs --review-id PRR_R1/], [[], /review PRR_R1 is gone from the PR; re-emit/]]) {
      const { deps } = runtime([reviewsEntry(reviews)], repoRoot, { live: false });
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), pattern);
    }
  });
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { review: REVIEW });
    const { deps } = runtime([reviewsEntry()], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), /missing_from_handoff: .*source review PRR_R1/);
  });
});

test("review-body: a foreign reviewId entry, and a reviewId entry with no pinned review, refuse before any post", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [...REVIEW_HANDOFF, { reviewId: "PRR_OTHER", fixingCommitSha: FIX_SHA, disposition: "tackled" }], { review: REVIEW });
    const { deps, calls } = runtime([reviewsEntry()], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), /review\(s\) PRR_OTHER, not the pinned review PRR_R1/);
    assert.equal(posts(calls).length, 0);
  });
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, {});
    const { deps } = runtime([], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), /reviewId entry but the work order pins no review body/);
  });
});

test("review-body: a threadId entry beside the pinned reviewId entry, or alone, refuses before any reply, resolve or post", async () => {
  for (const extra of [[...REVIEW_HANDOFF, { threadId: "PRRT_x", fixingCommitSha: FIX_SHA, disposition: "tackled" }], [{ threadId: "PRRT_x", fixingCommitSha: FIX_SHA, disposition: "tackled" }]]) {
    await withRepoRoot(async (repoRoot) => {
      const fixerPlan = await deliver(repoRoot, extra, { review: REVIEW });
      const { deps, calls } = runtime([reviewsEntry()], repoRoot, { live: false });
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), /must hold exactly one entry for the pinned review/);
      assert.equal(posts(calls).length, 0);
      assert.equal(calls.some((call) => call.args.some((arg) => String(arg).includes("mutation"))), false);
    });
  }
});

test("review-body: a body edited after the load check is not marked addressed", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const edited = reviewsEntry([{ node_id: "PRR_R1", body: "Rename foo to baz." }]);
    const { deps, calls } = runtime(reviewBodyEntries(commentsEntry(), commentsEntry(), edited, commentsEntry()), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.complete, false);
    assert.equal(posts(calls).length, 0);
    assert.equal(result.actions.some((action) => action.ok === false && /changed after the work order pinned its body/.test(action.error)), true, JSON.stringify(result));
  });
});

test("review-body: a posted marker that the trusted-author filter ignores fails with the author and the remedy", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const postedAs = posted({ user: { login: "some-bot" } });
    const { deps } = runtime(reviewBodyEntries(commentsEntry(), commentsEntry(), reviewsEntry(), postedAs, commentsEntry(markerLine("CONTRIBUTOR"))), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.ok, false);
    assert.match(result.incomplete.find((entry) => entry.failedStep === "marker_author_untrusted").error, /marker comment by some-bot for review PRR_R1 is not by a trusted author.*OWNER, MEMBER or COLLABORATOR identity/);
  });
});

test("review-body: an untrusted marker that is already live is never posted again and reports marker_author_untrusted without a re-run remedy", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const { deps, calls } = runtime(reviewBodyEntries(commentsEntry(markerLine("CONTRIBUTOR")), claim({ assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "op" })}\n` }), commentsEntry(markerLine("CONTRIBUTOR")), commentsEntry(markerLine("CONTRIBUTOR"))), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(posts(calls).length, 0);
    assert.equal(result.ok, false);
    assert.match(result.incomplete.find((entry) => entry.failedStep === "marker_author_untrusted").error, /comment by op for review PRR_R1/);
    assert.match(result.reason, /review PRR_R1: marker_author_untrusted/);
    assert.doesNotMatch(`${result.reason} ${result.error}`, /re-run the verifier/);
  });
});

test("review-body: a trusted post that the immediate re-read misses is a re-run residual, not an untrusted author", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, REVIEW_HANDOFF, { review: REVIEW });
    const postedAs = posted({ user: { login: "op", type: "User" }, author_association: "OWNER" });
    const { deps } = runtime(reviewBodyEntries(commentsEntry(), commentsEntry(), reviewsEntry(), postedAs, commentsEntry()), repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.ok, false);
    assert.equal(result.incomplete.some((entry) => entry.failedStep === "marker_author_untrusted"), false);
    assert.match(result.incomplete.find((entry) => entry.error).error, /trusted marker comment by op.*not listed yet; re-run the verifier/);
  });
});

test("an already resolved thread completes with a full-SHA reply and gets one full-SHA reply, without a resolve, after a short-SHA reply", async () => {
  const reply = (databaseId, body) => ({ id: `c${databaseId}`, databaseId, body, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } });
  const thread = (...nodes) => threadsCallEntry([{ id: "PRRT_T1", isResolved: true, comments: { nodes } }]);
  const full = `Fixed in commit ${FIX_SHA}.`;
  for (const [body, posts] of [[full, []], [`Fixed in commit ${FIX_SHA.slice(0, 7)}.`, [full]]]) await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const { deps, calls } = runtime([
      thread(reply(1, body)), compareEntry(FIX_SHA, "ahead"),
      ...posts.length ? [
        { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/1/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
        thread(reply(1, body), reply(2, full)),
      ] : [],
    ], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.complete, true, JSON.stringify(result));
    assert.deepEqual(calls.filter((call) => call.args.includes("POST")).map((call) => JSON.parse(call.stdinText).body), posts);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).includes("resolveReviewThread"))), false);
    assert.deepEqual((result.actions ?? []).map((action) => action.step), posts.map(() => "replied"));
  });
});

test("only successful normal verification stamps a checkpoint complete for descendant carry", async () => {
  for (const complete of [false, true]) await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, complete ? [] : TACKLED);
    const { deps } = runtime([threadsCallEntry([]), ...complete ? [] : [compareEntry(FIX_SHA, "diverged")]], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.equal(result.complete, complete);
    const checkpoint = JSON.parse(await readFile(path.resolve(repoRoot, result.checkpointPath), "utf8"));
    assert.equal(checkpoint.complete === true, complete);
  });
});

test("bound active full missing output is typed subject evidence and resolver stays incomplete", async () => {
  await withRepoRoot(async (root) => {
    const f = await boundFixture(root);
    const expected = { workOrderRef: f.plan.workOrderRef, workOrderDigest: f.plan.workOrderDigest,
      executionIdentity: f.plan.executionIdentity, planPath: f.planPath, subject: f.subject, outputMissing: true };
    const { deps } = runtime([], root);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: f.planPath, check: true }, deps),
      (error) => error.code === "FIXER_RESULT_MISSING" && assert.deepEqual(error.activeFixer, expected) === undefined);
    const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps);
    assert.equal(result.complete, false);
    assert.deepEqual(result.activeFixer, expected);
  });
});

test("emitted and pulled THREAD full binds missing output without an execution directory", async () => {
  await withRepoRoot(async (root) => {
    root = await realpath(root);
    const head = await initPristineGitFixture(root);
    const tmpRoot = path.join(root, "tmp"), threadsFile = path.join(tmpRoot, "threads.json");
    await mkdir(tmpRoot, { recursive: true });
    await writeFile(threadsFile, JSON.stringify({ ok: true, source: { type: "github", repo: REPO, pr: PR }, threads: [{ threadId: "PRRT_T1", bodies: ["fix"] }] }));
    const plan = await emitFixerWorkOrder({ repo: REPO, pr: PR, headSha: head, phase: "full", threadsFile, cwd: root,
      fetchPr: async () => ({ headRefName: "issue-1", headRefOid: head }) });
    const pulled = await pullWorkOrder({ ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity,
      cwd: root, tmpRoots: [tmpRoot], receiptTmpRoot: tmpRoot });
    assert.equal(pulled.workOrderText, await readFile(plan.promptPath, "utf8"));
    await pullWorkOrder({ ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmpRoot], receiptTmpRoot: tmpRoot, templateRole: "fixer" });
    const executionDir = path.dirname(plan.workOrder.outputRefs[0]);
    assert.equal(existsSync(executionDir), false);
    const { deps, calls } = runtime([], root, { live: false });
    const expected = { workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity,
      planPath: plan.planPath, subject: pulled.receipt.subject, outputMissing: true };
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: head, fixerPlan: plan.planPath, check: true }, deps),
      (error) => error.code === "FIXER_RESULT_MISSING" && assert.deepEqual(error.activeFixer, expected) === undefined);
    const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: head }, deps);
    // A full-phase threads plan reads no act list or other input (ADR 0337), so the resolver treats it as head-only: no disposition is verifiable.
    assert.equal(result, null);
    assert.equal(existsSync(executionDir), false);
    assert.deepEqual(calls, []);
  });
});

// An emitted and pulled THREAD full plan whose pushed head is the baseline head (issue 2787 C3, C4).
// The fixer's handoff is written after the pull, the way the fixer writes it; `entry` overrides the one disposition.
async function threadFixture(root, { site = false, commitCandidate = false, operatorFocus = null, entry = {} } = {}) {
  root = await realpath(root);
  const head = await initPristineGitFixture(root, site);
  if (commitCandidate) execFileSync("git", ["-C", root, "commit", "-q", "--allow-empty", "-m", "fix"], { env: gitEnvNoDirOverrides() });
  const candidate = commitCandidate ? execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim() : head;
  const tmpRoot = path.join(root, "tmp"), threadsFile = path.join(tmpRoot, "threads.json");
  await mkdir(tmpRoot, { recursive: true });
  await writeFile(threadsFile, JSON.stringify({ ok: true, source: { type: "github", repo: REPO, pr: PR }, threads: [{ threadId: "PRRT_T1", bodies: ["fix"] }] }));
  const operatorFocusFile = operatorFocus ? path.join(tmpRoot, "focus.json") : undefined;
  if (operatorFocusFile) await writeFile(operatorFocusFile, JSON.stringify(operatorFocus));
  const plan = await emitFixerWorkOrder({ repo: REPO, pr: PR, headSha: head, phase: "full", threadsFile, operatorFocusFile, cwd: root,
    fetchPr: async () => ({ headRefName: "issue-1", headRefOid: head }) });
  await pullWorkOrder({ ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmpRoot], receiptTmpRoot: tmpRoot });
  await pullWorkOrder({ ref: plan.workOrderRef, digest: plan.workOrderDigest, execution: plan.executionIdentity, cwd: root, tmpRoots: [tmpRoot], receiptTmpRoot: tmpRoot, templateRole: "fixer" });
  const output = plan.workOrder.outputRefs[0];
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify({ headSha: candidate, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: candidate, disposition: "tackled", ...entry }] }));
  const options = { repo: REPO, pr: PR, headSha: head, fixerPlan: plan.planPath };
  return { plan, options, head, candidate, output, root, runtimeFor: (entries, rollup, extra = {}) => runtime([liveHeadEntry(head, rollup), ...entries], root, { live: false, ...extra }) };
}

test("--report-path is final-on-write: absent until the last step, atomic, complete on success, refused without --check and with the outputRef", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const finalMock = () => f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head), compareEntry(f.head, "identical", f.head)]);
    await assert.rejects(verifyFixerDisposition({ ...f.options, reportPath }, finalMock().deps), /valid only with --check; pass --check, or drop --report-path/);
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: f.output }, finalMock().deps), /equals the fixer plan or its outputRef.*joinRef/);
    const planAbsolute = path.resolve(root, f.options.fixerPlan);
    const aliasDir = path.join(root, "alias-dir");
    await mkdir(path.dirname(f.output), { recursive: true });
    await symlink(path.dirname(f.output), aliasDir);
    const planBefore = await readFile(planAbsolute, "utf8");
    for (const rejected of [path.join(aliasDir, path.basename(f.output)), planAbsolute]) {
      await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: rejected }, finalMock().deps), /equals the fixer plan or its outputRef.*joinRef/, rejected);
    }
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: "rel.report" }, finalMock().deps), /absolute path/);
    assert.equal(await readFile(planAbsolute, "utf8"), planBefore, "the plan is not overwritten");
    assert.equal(existsSync(reportPath), false, "no report from refused arguments");
    await verifyFixerDisposition({ ...f.options, check: true, reportPath }, finalMock().deps);
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(report.outcome, "complete");
    assert.equal(report.complete, true);
    assert.deepEqual(readdirSync(path.dirname(f.output)).filter((name) => name.includes(".tmp-")), [], "the temp file is renamed away");
    assert.equal(JSON.parse(await readFile(f.output, "utf8")).outcome, undefined, "the outputRef is left unchanged");
    await rm(reportPath);
    await verifyFixerDisposition({ ...f.options, check: true, reportPath }, finalMock().deps);
    assert.equal(JSON.parse(await readFile(reportPath, "utf8")).outcome, "complete");
  });
});

test("--report-path is first-write-wins: a second --check run refuses and leaves the first report unchanged", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const finalMock = () => f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head), compareEntry(f.head, "identical", f.head)]);
    await verifyFixerDisposition({ ...f.options, check: true, reportPath }, finalMock().deps);
    const first = await readFile(reportPath, "utf8");
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath }, finalMock().deps), /already holds the final report.*never replaced/);
    assert.equal(await readFile(reportPath, "utf8"), first);
    assert.deepEqual(readdirSync(path.dirname(f.output)).filter((name) => name.includes(".tmp-")), []);
  });
});

test("--report-path is refused when the plan yields no string outputRef, and no file is written", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const planAbsolute = path.resolve(root, f.options.fixerPlan);
    for (const content of ["not json", JSON.stringify({ workOrder: {} })]) {
      await writeFile(planAbsolute, content);
      await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath }, f.runtimeFor([]).deps), /string workOrder\.outputRefs\[0\].*emitted fixer plan/, content);
      assert.equal(existsSync(reportPath), false);
    }
    await rm(planAbsolute);
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath }, f.runtimeFor([]).deps), /emitted fixer plan/);
    assert.equal(existsSync(reportPath), false);
  });
});

test("--report-path publishes an incomplete outcome and a refused outcome with the error text", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath }, f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { failing: "lint" })]).deps), /ci_failed.*lint/);
    const refused = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(refused.ok, false);
    assert.equal(refused.outcome, "refused");
    assert.match(refused.error, /ci_failed.*lint/);
    await rm(reportPath);
    const incomplete = await verifyFixerDisposition({ ...f.options, check: true, reportPath }, f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head), compareEntry(f.head, "identical", f.head)]).deps);
    assert.equal(incomplete.complete, false);
    assert.equal(JSON.parse(await readFile(reportPath, "utf8")).outcome, "incomplete");
  });
});

// A THREAD full order whose pushed head is a descendant of the order head.
async function pushedHeadFixture(root) {
  const f = await threadFixture(root, { commitCandidate: true });
  const pushed = f.candidate;
  const options = { ...f.options, headSha: pushed };
  const mockFor = (entries) => runtime(entries, f.root, { live: false });
  const ahead = compareEntry(f.head, "ahead", pushed);
  const threads = (isResolved) => threadsCallEntry([{ id: "PRRT_T1", isResolved, comments: { nodes: [{ id: "c1", databaseId: 1, body: isResolved ? `Fixed in commit ${pushed}.` : "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }]);
  const empty = { runs: [] };
  return { f, pushed, options, mockFor, ahead, threads, empty, order: f.head };
}

test("THREAD full with a pushed candidate later than the order head names the candidate; normal and --check pass", async () => {
  await withRepoRoot(async (root) => {
    const { f, pushed, options, mockFor, ahead, threads } = await pushedHeadFixture(root);
    assert.deepEqual(JSON.parse(await readFile(f.output, "utf8")), { headSha: pushed, dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: pushed, disposition: "tackled" }] });
    for (const check of [false, true]) {
      const mock = mockFor([ahead, liveHeadEntry(pushed), threads(true), ...ciEntries(pushed), compareEntry(pushed, "identical", pushed)]);
      assert.equal((await verifyFixerDisposition({ ...options, check }, mock.deps)).complete, true);
    }
  });
});

test("a check-less pushed head refuses ci_pending when the order head ran CI, naming the recovery, and posts no reply", async () => {
  await withRepoRoot(async (root) => {
    const { pushed, options, mockFor, ahead, threads, empty, order } = await pushedHeadFixture(root);
    const mock = mockFor([ahead, liveHeadEntry(pushed), threads(false), ...ciEntries(pushed, empty), ...ciEntries(order)]);
    await assert.rejects(verifyFixerDisposition(options, mock.deps), (error) => {
      assert.match(error.message, /^ci_pending: /);
      assert.ok(error.message.includes(`wait-pr-checks.mjs --repo ${REPO} --pr ${PR}`));
      assert.match(error.message, /then rerun this verifier command unchanged/);
      assert.ok(error.message.includes(`--timeout ${DELIVERY_WAIT_SECONDS} --no-claim `));
      return true;
    });
    assert.equal(hasPost(mock.calls), false);
  });
});

test("a check-less pushed head refuses ci_unknown when the order head is unreadable", async () => {
  await withRepoRoot(async (root) => {
    const { f, options, mockFor, ahead, threads, empty, order, pushed } = await pushedHeadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const mock = mockFor([ahead, liveHeadEntry(pushed), threads(false), ...ciEntries(pushed, empty), ...ciEntries(order, { checkRunsExit: 1 })]);
    await assert.rejects(verifyFixerDisposition({ ...options, check: true, reportPath }, mock.deps), (error) => {
      assert.match(error.message, /^ci_unknown: /);
      assert.ok(error.message.includes(`the CI of order head ${order} could not be read`));
      return true;
    });
    assert.equal(hasPost(mock.calls), false);
    const report = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(report.outcome, "refused");
    assert.match(report.error, /^ci_unknown/);
  });
});

test("a check-less pushed head passes when the order head also ran no CI, and when the pushed head is the order head", async () => {
  await withRepoRoot(async (root) => {
    const { pushed, options, mockFor, ahead, threads, empty, order } = await pushedHeadFixture(root);
    const noCi = mockFor([ahead, liveHeadEntry(pushed), threads(true), ...ciEntries(pushed, empty), ...ciEntries(order, empty), compareEntry(pushed, "identical", pushed)]);
    assert.equal((await verifyFixerDisposition({ ...options, check: true }, noCi.deps)).complete, true);
  });
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const same = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs: [] }), compareEntry(f.head, "identical", f.head)]);
    assert.equal((await verifyFixerDisposition(f.options, same.deps)).complete, true);
  });
});

test("--report-path: a ci_pending refusal publishes no report, the rerun publishes the final one, a ci_failed report is never replaced", async () => {
  await withRepoRoot(async (root) => {
    const { f, pushed, options, mockFor, ahead, threads, empty, order } = await pushedHeadFixture(root);
    const reportPath = fixerReportPath(f.output);
    const check = { ...options, check: true, reportPath };
    await assert.rejects(verifyFixerDisposition(check, mockFor([ahead, liveHeadEntry(pushed), threads(false), ...ciEntries(pushed, empty), ...ciEntries(order)]).deps), /ci_pending: /);
    assert.equal(existsSync(reportPath), false);
    const pendingRuns = { runs: [{ name: "build", status: "in_progress" }] };
    await assert.rejects(verifyFixerDisposition(check, mockFor([ahead, liveHeadEntry(pushed), threads(false), ...ciEntries(pushed, pendingRuns)]).deps), /ci_pending: .*recovery: run /);
    assert.equal(existsSync(reportPath), false);
    const green = () => mockFor([ahead, liveHeadEntry(pushed), threads(true), ...ciEntries(pushed), compareEntry(pushed, "identical", pushed)]);
    assert.equal((await verifyFixerDisposition(check, green().deps)).complete, true);
    assert.equal(JSON.parse(await readFile(reportPath, "utf8")).outcome, "complete");
    await rm(reportPath);
    await assert.rejects(verifyFixerDisposition(check, mockFor([ahead, liveHeadEntry(pushed), threads(false), ...ciEntries(pushed, { failing: "lint" })]).deps), /ci_failed/);
    assert.equal(JSON.parse(await readFile(reportPath, "utf8")).outcome, "refused");
    await assert.rejects(verifyFixerDisposition(check, green().deps), /already holds the final report/);
  });
});

test("--report-path parses as an absolute path and is refused without --check, and --construct is an unknown argument", () => {
  const base = ["--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--fixer-plan", "plan.json"];
  assert.equal(parseVerifyFixerDispositionCliArgs([...base, "--check", "--report-path", "/a/b.report"]).reportPath, "/a/b.report");
  assert.throws(() => parseVerifyFixerDispositionCliArgs([...base, "--report-path", "rel.report"]), /--report-path must be an absolute path/);
  assert.throws(() => parseVerifyFixerDispositionCliArgs([...base, "--construct", "--report-path", "/a/b.report"]), /Unknown argument: --construct/);
  assert.throws(() => parseVerifyFixerDispositionCliArgs([...base, "--report-path", "/a/b.report"]), /--report-path is valid only with --check; pass --check, or drop --report-path/);
});

const repeatedDiffScenarios = ["myers", "histogram", "patience"].flatMap((algorithm) =>
  ["true", "false"].flatMap((heuristic) => ["miss", "touch"].map((change) => `${change}-repeated-${algorithm}-${heuristic}`)));
for (const scenario of ["miss", "miss-diff-opts", "miss-inter-hunk", "touch", "touch-diff-opts", "touch-inter-hunk", "touch-color-diff", "touch-color-ui", "left", "behind", "diverged", "red", "pending", "head-race", "missing-report", "forged-source", "base-merge", ...repeatedDiffScenarios]) test(`C19 THREAD descendant delivery: ${scenario}`, async () => {
  await withRepoRoot(async (root) => {
    root = await realpath(root);
    const repeated = scenario.includes("-repeated-");
    const site = repeated ? "start\na\nb\nc\na\nb\nc\nend\n" : true;
    const f = await threadFixture(root, { site });
    const candidate = f.head, fixerPlan = f.options.fixerPlan;
    const output = f.output, before = await readFile(output);
    const git = (...args) => execFileSync("git", ["-C", root, ...args], { env: gitEnvNoDirOverrides(), encoding: "utf8" }).trim();
    const interHunk = scenario.endsWith("inter-hunk");
    if (repeated) {
      const [, , algorithm, heuristic] = scenario.split("-");
      git("config", "diff.algorithm", algorithm);
      git("config", "diff.indentHeuristic", heuristic);
      await writeFile(path.join(root, "site.txt"), "start\na\nb\nc\nend\na\nb\nc\n");
      git("add", "site.txt"); git("commit", "-qm", "shift repeated block");
    }
    if (interHunk) git("config", "diff.interHunkContext", "100");
    const text = scenario.startsWith("touch") ? "one\ntwo\nchanged\nfour\nfive\n" : "one\ntwo\nthree\nfour\nelsewhere\n";
    // Myers maps the original line 6 to 7; touching line 6 must pass and line 7 must refuse.
    const repeatedText = scenario.startsWith("touch") ? "start\na\nb\nc\nend\na\nchanged\nc\n" : "start\na\nb\nc\nend\nelsewhere\nb\nc\n";
    if (scenario === "base-merge") {
      // Real fixerEmitCarryAccepts: H is a base-only merge on top of the candidate X; origin/base-line is the PR base.
      git("checkout", "-qb", "base-line", git("rev-list", "--max-parents=0", "HEAD")); await writeFile(path.join(root, "other.txt"), "base change\n");
      git("add", "other.txt"); git("commit", "-qm", "base change");
      git("update-ref", "refs/remotes/origin/base-line", "HEAD"); git("checkout", "-q", "-");
      git("merge", "--no-ff", "base-line", "-m", "merge base");
    } else {
      await writeFile(path.join(root, "site.txt"), repeated ? repeatedText : interHunk ? text.replace("one", "before").replace("five", "after") : text);
      git("add", "site.txt"); git("commit", "-qm", "developer");
    }
    if (scenario.startsWith("touch-color")) git("config", scenario === "touch-color-diff" ? "color.diff" : "color.ui", "always");
    let head = git("rev-parse", "HEAD");
    const ids = ["PRRT_T1"];
    const nodes = [{ id: ids[0], isResolved: false, comments: { nodes: [{ id: "root0", databaseId: 1, body: "open", authorAssociation: "OWNER", author: { login: "bot" } }] } }];
    if (scenario === "missing-report") await rm(output);
    if (scenario === "forged-source") await writeFile(f.plan.workOrder.requiredReads[0].path, "[]");
    let resolved = false; const posts = [];
    const deps = { env: runIdFreeEnv(scenario.endsWith("diff-opts") ? { GIT_DIFF_OPTS: "-u100" } : {}), ghCommand: "gh", repoRoot: root, runChild: useGhBridge(async (cmd, args, env, stdin) => {
      if (cmd === "git") { const r = spawnSync(cmd, args, { cwd: root, env, encoding: "utf8" }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; }
      // The head moves before the second head read, which names the head alone.
      if (args[0] === "pr") return { code: 0, stdout: JSON.stringify({ headRefOid: scenario === "head-race" && args.at(-1) === "headRefOid" ? candidate : head, statusCheckRollup: ["red", "pending"].includes(scenario) ? [{ name: "unit" }] : [], baseRefName: scenario === "base-merge" ? "base-line" : "main" }) };
      if (args[1] === "user") return { code: 0, stdout: JSON.stringify({ login: "gate" }) };
      if (args[1]?.includes("/compare/")) return { code: 0, stdout: JSON.stringify({ status: ["behind", "diverged"].includes(scenario) && args[1].endsWith(`${candidate}...${head}`) ? scenario : "ahead" }) };
      if (args[1]?.includes("/pulls/comments/")) {
        const index = Number(args[1].split("/").at(-1)) - 1;
        return { code: 0, stdout: JSON.stringify({ id: index + 1, node_id: `root${index}`, pull_request_url: `https://api.github.com/repos/${REPO}/pulls/${PR}`, path: "site.txt", original_commit_id: candidate, original_line: repeated ? 6 : 3, side: scenario === "left" ? "LEFT" : "RIGHT" }) };
      }
      if (args.includes("POST")) { posts.push(stdin); return { code: 0, stdout: JSON.stringify({ id: 9, html_url: "https://example.com/9" }) }; }
      if (args[1] === "graphql" && args.some((arg) => arg.includes("resolveReviewThread"))) { resolved = true; return { code: 0, stdout: JSON.stringify({ data: { resolveReviewThread: { thread: { id: args.find((arg) => arg.startsWith("threadId="))?.slice(9) ?? ids[0], isResolved: true } } } }) }; }
      if (args[1] === "graphql") {
        if (resolved) nodes.forEach((node) => { node.isResolved = true; node.comments.nodes.push({ id: "reply", databaseId: 99, body: `Fixed in commit ${candidate}.`, authorAssociation: "OWNER", author: { login: "bot" } }); });
        return { code: 0, stdout: threadsPayload(nodes) };
      }
      if (args.at(-1)?.includes("/actions/runs?")) return { code: 0, stdout: JSON.stringify({ workflow_runs: [] }) };
      if (args.at(-1)?.includes("/check-runs")) return { code: 0, stdout: JSON.stringify({ check_runs: ["red", "pending"].includes(scenario) ? [{ name: "unit", status: scenario === "red" ? "completed" : "in_progress", conclusion: scenario === "red" ? "failure" : null }] : [] }) };
      if (args.at(-1)?.includes("/status?")) return { code: 0, stdout: JSON.stringify({ state: "pending", statuses: [] }) };
      throw new Error(`unexpected call ${cmd} ${args.join(" ")}`);
    }) };
    const options = { repo: REPO, pr: PR, headSha: head, fixerPlan };
    if (scenario !== "miss" && scenario !== "base-merge" && !scenario.startsWith("miss-")) {
      const expected = repeated ? /thread_site_changed/ : { touch: /thread_site_changed/, "touch-diff-opts": /thread_site_changed/, "touch-inter-hunk": /thread_site_changed/, "touch-color-diff": /thread_site_changed/, "touch-color-ui": /thread_site_changed/, left: /thread_site_unverifiable/, behind: /not contained/, diverged: /not contained/, red: /ci_failed/, pending: /ci_pending/, "head-race": /live head changed/, "missing-report": /result_missing/, "forged-source": /the work order's threads .* differ from the sha256 the work order binds/ }[scenario];
      await assert.rejects(verifyFixerDisposition(options, deps), expected); assert.deepEqual(posts, []);
      assert.equal(resolved, false);
      assert.deepEqual(await checkpointFiles(root), []);
      if (!["touch", "left"].includes(scenario)) return;
      const capture = path.join(root, "tmp", "open-thread.json");
      await writeFile(capture, JSON.stringify(parseReviewThreads(JSON.parse(threadsPayload(nodes)))));
      await writeGateContextMain(["--repo", REPO, "--pr", String(PR), "--gate", "pre_approval_gate", "--head-sha", head, "--base", candidate,
        "--angles", '["correctness"]', "--known-findings", capture, "--silent"], { repoRoot: root,
        run: useGhBridge(async () => ({ code: 0, stdout: JSON.stringify({ body: "review recovery", closingIssuesReferences: [], baseRefName: "main", labels: [] }) })),
        checkBaseFreshness: async () => ({ ok: true, status: "base_current", base: "main" }),
        loadCoordination: async () => ({ prData: { isDraft: false }, gateEvidence: { draftGateSatisfied: true, draftGate: { visible: true, verdict: "clean", headSha: candidate } } }) });
      const context = await readGateContext({ repo: REPO, pr: PR, gate: "pre_approval_gate", headSha: head }, { repoRoot: root });
      const read = context.requiredReads.find((entry) => entry.kind === "known-findings"), bytes = await readFile(path.resolve(root, read.path));
      assert.equal(read.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.deepEqual(JSON.parse(bytes).map((thread) => thread.threadId), ids);
    }
    else {
      // The watch cycle counts the GitHub reads through `countCalls`, the two PR reads and the comment read included.
      let counted = 0;
      deps.runChild.countCalls = (n) => { counted += n; };
      const result = await verifyFixerDisposition(options, deps);
      assert.equal(result.complete, true, JSON.stringify(result));
      if (scenario === "miss") assert.equal(counted, 13);
      assert.ok(posts.length); assert.ok(posts.every((body) => body.includes(candidate)));
      const count = posts.length;
      assert.equal((await verifyFixerDisposition({ ...options, check: true }, deps)).complete, true);
      assert.equal(posts.length, count);
      // A PR-own commit after the merge is not base-only, so the re-entry below does not apply.
      if (scenario === "base-merge") return;
      await writeFile(path.join(root, "later.txt"), "another developer change\n");
      git("add", "later.txt"); git("commit", "-qm", "later developer");
      head = git("rev-parse", "HEAD");
      assert.equal((await verifyFixerDisposition({ ...options, headSha: head }, deps)).complete, true, "H -> H2 re-enters delivery with the original report");
      assert.equal(posts.length, count);
    }
    assert.deepEqual(await readFile(output), before);
  });
});

test("an ACT descendant delivery refuses thread_site_unverifiable before any reply, resolve or checkpoint", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { actList: ACT_LIST, source: "act-list", handoffHead: FIX_SHA });
    const { deps, calls } = runtime([compareEntry(HEAD_SHA, "ahead", FIX_SHA), liveHeadEntry(), threadsCallEntry([]), userEntry], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps), /thread_site_unverifiable: a descendant ACT delivery is not verifiable/);
    assert.equal(hasPost(calls), false);
    assert.deepEqual(await checkpointFiles(repoRoot), []);
  });
});

test("a head whose only check run is gate-evidence is settled check-less and accepted", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs: [{ name: "gate-evidence", status: "completed", conclusion: "success" }] }), compareEntry(f.head, "identical", f.head)]);
    assert.equal((await verifyFixerDisposition(f.options, mock.deps)).complete, true);
  });
});

for (const [neverCheckless, outcome] of [[true, "refuses ci_pending naming wait-pr-checks"], [false, "settles"]]) {
  test(`a check-less head with ci.headsNeverCheckless ${neverCheckless} ${outcome}`, async () => {
    await withRepoRoot(async (root) => {
      await writeFile(path.join(root, ".devloops"), `version: 1\nci:\n  headsNeverCheckless: ${neverCheckless}\n`);
      const f = await threadFixture(root);
      const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
      const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs: [] }), compareEntry(f.head, "identical", f.head)]);
      if (neverCheckless) {
        await assert.rejects(verifyFixerDisposition(f.options, mock.deps), (error) => {
          assert.match(error.message, /^ci_pending: /);
          assert.ok(error.message.includes(`wait-pr-checks.mjs --repo ${REPO} --pr ${PR}`));
          return true;
        });
      } else {
        assert.equal((await verifyFixerDisposition(f.options, mock.deps)).complete, true);
      }
    });
  });
}

test("a check-less head with ci.headsNeverCheckless true refuses ci_pending when the verifier runs from a checkout subdirectory", async () => {
  await withRepoRoot(async (root) => {
    await writeFile(path.join(root, ".devloops"), "version: 1\nci:\n  headsNeverCheckless: true\n");
    const f = await threadFixture(root);
    const sub = path.join(f.root, "scripts");
    await mkdir(sub, { recursive: true });
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs: [] }), compareEntry(f.head, "identical", f.head)]);
    await assert.rejects(verifyFixerDisposition(f.options, { ...mock.deps, repoRoot: sub }), /ci_pending: /);
  });
});

for (const [label, runs] of [["check-less", []], ["green", [{ name: "build", status: "completed", conclusion: "success" }]]]) {
  test(`a ${label} head with a malformed .devloops rejects and settles nothing`, async () => {
    await withRepoRoot(async (root) => {
      const f = await threadFixture(root);
      await writeFile(path.join(root, ".devloops"), "version: 1\nci: [\n");
      const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
      const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs }), compareEntry(f.head, "identical", f.head)]);
      await assert.rejects(verifyFixerDisposition(f.options, mock.deps), (error) => error.code === "config_load_failed");
      assert.equal(hasPost(mock.calls), false);
      assert.deepEqual(await checkpointFiles(root), []);
    });
  });
}

test("normal mode refuses while the head's checks are red and posts no reply", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const mock = f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { failing: "lint" })]);
    await assert.rejects(verifyFixerDisposition(f.options, mock.deps), /ci_failed.*lint/);
    assert.equal(hasPost(mock.calls), false);
    assert.deepEqual(await checkpointFiles(root), []);
  });
});

for (const [label, ci, expected] of [
  ["pending", { runs: [{ name: "build", status: "in_progress" }] }, /ci_pending.*pending/],
  ["unreadable", { checkRunsExit: 1 }, /ci_unknown.*unreadable/],
  ["cancelled-only", { runs: [{ name: "build", status: "completed", conclusion: "cancelled" }], statuses: [] }, /ci_unknown/],
  ["stale-only", { runs: [{ name: "build", status: "completed", conclusion: "stale" }], statuses: [] }, /ci_unknown/],
  ["status-context failure", { statuses: [{ context: "circle", state: "failure" }] }, /ci_failed.*circle/],
  ["rate-limited", { checkRunsExit: 1, checkRunsStderr: "gh: API rate limit exceeded (HTTP 403)" }, { code: "RATE_LIMITED", message: /^ci_unknown: GitHub rate limit exceeded.*reset.*hand back ci_unknown/ }],
]) {
  test(`normal mode refuses with a ${label} head and posts no reply`, async () => {
    await withRepoRoot(async (root) => {
      const f = await threadFixture(root);
      const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
      const mock = f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, ci)]);
      await assert.rejects(verifyFixerDisposition(f.options, mock.deps), expected);
      assert.equal(hasPost(mock.calls), false);
    });
  });
}

test("a failing check run outside the PR rollup is ignored like wait-pr-checks does", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const runs = [{ name: "build", status: "completed", conclusion: "success" }, { name: "codeql", status: "completed", conclusion: "failure" }];
    const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs }), compareEntry(f.head, "identical", f.head)], [{ name: "build" }]);
    assert.equal((await verifyFixerDisposition(f.options, mock.deps)).complete, true);
  });
});

test("a hidden cancelled or stale run beside a visible green build does not downgrade to ci_unknown", async () => {
  for (const conclusion of ["cancelled", "stale"]) {
    await withRepoRoot(async (root) => {
      const f = await threadFixture(root);
      const resolved = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
      const runs = [{ name: "build", status: "completed", conclusion: "success" }, { name: "hidden", status: "completed", conclusion }];
      const mock = f.runtimeFor([threadsCallEntry(resolved), ...ciEntries(f.head, { runs }), compareEntry(f.head, "identical", f.head)], [{ name: "build" }]);
      assert.equal((await verifyFixerDisposition(f.options, mock.deps)).complete, true);
    });
  }
});

test("a failing check run inside the PR rollup still refuses ci_failed and posts no reply", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const runs = [{ name: "build", status: "completed", conclusion: "success" }, { name: "codeql", status: "completed", conclusion: "failure" }];
    const mock = f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { runs })], [{ name: "build" }, { name: "codeql" }]);
    await assert.rejects(verifyFixerDisposition(f.options, mock.deps), /ci_failed.*codeql/);
    assert.equal(hasPost(mock.calls), false);
  });
});

test("a rollup that lists a real check is not check-less when both commit APIs return zero", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const mock = f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { runs: [] })], [{ name: "build" }]);
    await assert.rejects(verifyFixerDisposition(f.options, mock.deps), /ci_unknown/);
    assert.equal(hasPost(mock.calls), false);
  });
});

test("a hidden pending run beside a visible green run does not block replies on an open thread", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const done = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }, { id: "c2", databaseId: 2, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const runs = [{ name: "build", status: "completed", conclusion: "success" }, { name: "codeql", status: "in_progress" }];
    const mock = f.runtimeFor([
      threadsCallEntry(open), ...ciEntries(f.head, { runs }), compareEntry(f.head, "identical", f.head),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/1/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      threadsCallEntry(done),
    ], [{ name: "build" }]);
    assert.equal((await verifyFixerDisposition(f.options, mock.deps)).complete, true);
    assert.equal(hasPost(mock.calls), true);
  });
});

test("a settled head with no check runs and no statuses is accepted", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    for (const check of [false, true]) {
      const mock = f.runtimeFor([threadsCallEntry([{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: `Fixed in commit ${f.head}.`, authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }]), ...ciEntries(f.head, { runs: [] }), compareEntry(f.head, "identical", f.head)]);
      assert.equal((await verifyFixerDisposition({ ...f.options, check }, mock.deps)).complete, true);
    }
  });
});

for (const defect of ["partialSubject", "subjectHead", "receipt", "prompt", "digest", "ref", "role", "target", "output", "directory", "danglingReport", "redirectedDirectory", "danglingDirectory", "notDirectory", "malformed", "prePull"]) {
  test(`active full binding withholds metadata for ${defect}`, async () => {
    await withRepoRoot(async (root) => {
      const f = await boundFixture(root);
      const output = f.plan.workOrder.outputRefs[0], dir = path.dirname(output);
      const receipt = JSON.parse(await readFile(f.receiptPath));
      if (defect === "partialSubject") receipt.subject = { planPath: f.planPath };
      if (defect === "subjectHead") receipt.subject.headSha = FIX_SHA;
      if (defect === "receipt") receipt.workOrderDigest = `sha256:${"0".repeat(64)}`;
      await writeFile(f.receiptPath, JSON.stringify(receipt));
      if (defect === "prompt") await writeFile(path.join(path.dirname(f.planPath), "work-orders", `${f.plan.executionIdentity}.md`), "changed");
      if (defect === "digest") f.plan.workOrderDigest = `sha256:${"0".repeat(64)}`;
      if (defect === "ref") f.plan.workOrderRef += ":copied";
      if (defect === "role") f.plan.workOrder.role = "review";
      if (defect === "target") f.plan.workOrder.target.pr++;
      if (defect === "output") f.plan.workOrder.outputRefs[0] = path.join(root, "copied.json");
      await writeFile(f.planPath, JSON.stringify(f.plan));
      if (defect === "directory") await mkdir(output);
      if (defect === "danglingReport") await symlink(path.join(root, "absent"), output);
      if (["redirectedDirectory", "danglingDirectory", "notDirectory"].includes(defect)) {
        await rm(dir, { recursive: true });
        const target = path.join(root, "redirected");
        if (defect === "redirectedDirectory") await mkdir(target);
        if (defect === "notDirectory") await writeFile(dir, "file");
        else await symlink(target, dir);
      }
      if (["malformed", "prePull"].includes(defect)) {
        await writeFile(output, defect === "malformed" ? "{" : JSON.stringify({ headSha: HEAD_SHA, dispositions: TACKLED }));
        if (defect === "prePull") await utimes(output, 1, 1);
      }
      const { deps } = runtime([], root);
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: f.planPath, check: true }, deps),
        (error) => error.code !== "FIXER_RESULT_MISSING" && error.activeFixer === undefined);
      assert.equal((await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps)).activeFixer, undefined);
    });
  });
}

test("checked incomplete binds false only after live checks and canonical byte recheck", async () => {
  await withRepoRoot(async (root) => {
    const f = await boundFixture(root, true);
    for (const supersede of [false, true]) {
      const { deps } = runtime([threadsCallEntry([]), compareEntry(FIX_SHA, "diverged")], root);
      const run = deps.runChild;
      deps.runChild = async (...args) => {
        const result = await run(...args);
        if (supersede && args[1].some((arg) => String(arg).includes("/compare/"))) await writeFile(f.planPath, `${JSON.stringify(f.plan)}\n`);
        return result;
      };
      useGhBridge(deps.runChild);
      const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps);
      assert.equal(result.complete, false);
      assert.equal(result.incomplete[0].failedStep, "commit_not_contained");
      assert.deepEqual(result.activeFixer, supersede ? undefined : { workOrderRef: f.plan.workOrderRef, workOrderDigest: f.plan.workOrderDigest,
        executionIdentity: f.plan.executionIdentity, planPath: f.planPath, subject: f.subject, outputMissing: false });
    }
  });
});

test("missing binding preserves original A subject at observed B and refuses resolver supersession", async () => {
  await withRepoRoot(async (root) => {
    const f = await boundFixture(root);
    for (const supersede of [false, true]) {
      const { deps } = runtime([compareEntry(HEAD_SHA, "ahead", FIX_SHA)], root, { live: false });
      const run = deps.runChild;
      deps.runChild = async (...args) => {
        const result = await run(...args);
        if (supersede) await writeFile(f.planPath, `${JSON.stringify(f.plan)}\n`);
        return result;
      };
      useGhBridge(deps.runChild);
      const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: FIX_SHA }, deps);
      assert.equal(result.complete, false);
      assert.equal(result.activeFixer?.subject.headSha, supersede ? undefined : HEAD_SHA);
      assert.equal(result.activeFixer?.outputMissing, supersede ? undefined : true);
    }
  });
});

test("missing subject evidence does not authenticate the ACT source or authorize completion", async () => {
  await withRepoRoot(async (root) => {
    const f = await boundFixture(root, false, { actList: [{ fingerprint: "fp1" }] });
    await writeFile(f.plan.workOrder.requiredReads[0].path, "[]");
    const options = { repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: f.planPath, check: true };
    await assert.rejects(verifyFixerDisposition(options, runtime([], root).deps), { code: "FIXER_RESULT_MISSING" });
    await writeFile(f.plan.workOrder.outputRefs[0], JSON.stringify({ headSha: HEAD_SHA, dispositions: TACKLED }));
    await assert.rejects(verifyFixerDisposition(options, runtime([], root).deps), /act list.*sha256/);
  });
});

for (const code of ["EACCES", "EIO", "ENOTDIR", "ELOOP"]) for (const target of ["report", "directory"]) test(`actual missing branch keeps ${target} ${code} unbound`, async () => {
  await withRepoRoot(async (root) => {
    const f = await boundFixture(root);
    let injected = 0;
    const source = await readFile(new URL("../../scripts/github/verify-fixer-disposition.mts", import.meta.url), "utf8");
    const failingPath = target === "report" ? f.plan.workOrder.outputRefs[0] : await realpath(path.dirname(f.plan.workOrder.outputRefs[0]));
    const context = Object.assign({ Buffer, JSON, path, readFile, realpath,
      lstat: async (file) => { if (file === failingPath) { injected++; throw Object.assign(new Error(code), { code }); } return lstat(file); },
    }, await import("../../scripts/github/_work-order-protocol.mts"), await import("../../scripts/github/_fixer-emission-evidence.mts"),
    await import("../../scripts/github/_gate-artifact-paths.mts"), await import("../../scripts/lib/head-sha.mts"));
    const typed = source.slice(source.indexOf("async function loadDeliveredHandoff"), source.indexOf("// Builds the { threadId"));
    // The VM takes JavaScript, so the type annotations of the function are removed first.
    const load = runInNewContext(`${new Bun.Transpiler({ loader: "ts" }).transformSync(typed)}\nloadDeliveredHandoff`, context);
    await assert.rejects(load({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: f.planPath },
      { repoRoot: root, receiptTmpRoot: path.join(root, "tmp"), runtime: {} }), (error) => !error.code && !error.activeFixer && /result_missing/.test(error.message));
    assert.equal(injected, 1, "the authenticated missing branch must reach the lstat failure");
  });
});

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

test("parseVerifyFixerDispositionCliArgs requires repo/pr/head-sha/fixer-plan", () => {
  assert.throws(() => parseVerifyFixerDispositionCliArgs(["--repo", REPO]), /Missing required arguments/);
  assert.throws(
    () => parseVerifyFixerDispositionCliArgs(["--repo", REPO, "--pr", "1", "--head-sha", HEAD_SHA]),
    /Missing required arguments: fixerPlan/,
  );
});

test("parseVerifyFixerDispositionCliArgs rejects a short head SHA", () => {
  assert.throws(
    () => parseVerifyFixerDispositionCliArgs(["--repo", REPO, "--pr", "1", "--head-sha", "abc1234"]),
    /FULL head commit SHA/,
  );
});

test("F6: a caller-supplied --dispositions or --dispositions-file is rejected", () => {
  for (const flag of ["--dispositions", "--dispositions-file"]) {
    assert.throws(
      () => parseVerifyFixerDispositionCliArgs(["--repo", REPO, "--pr", "1", "--head-sha", HEAD_SHA, "--fixer-plan", "p.json", flag, "[]"]),
      /Unknown argument/,
    );
  }
});

// ---------------------------------------------------------------------------
// F6 — delivery evidence: receipt + handoff + observed head, or no advance
// ---------------------------------------------------------------------------

const TACKLED = [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" }];

for (const check of [false, true]) for (const [name, setup, expected] of [
  ["a missing receipt", { writeReceipt: false }, /receipt_missing/],
  ["a malformed receipt", { receipt: { workOrderRef: 7 } }, /unit_mismatch/],
  ["a receipt for another role", { receipt: { role: "review" } }, /role_mismatch/],
  ["a receipt for another execution", { receipt: { executionIdentity: "f2-0000abcd" } }, /execution_mismatch/],
  ["a receipt for another digest", { receipt: { workOrderDigest: "e".repeat(64) } }, /digest_mismatch/],
  ["a context receipt without a template receipt (A7)", { templateReceipt: null }, /template_receipt_missing/],
  ["a template receipt of another digest (A7)", { templateReceipt: { templateDigest: `sha256:${"0".repeat(64)}` } }, /template_receipt_mismatch/],
  ["a receipt without a handoff (receipt-only)", { writeHandoff: false }, /result_missing/],
  ["a prose-only handoff", { handoffText: "Fixed all threads." }, /is not valid JSON/],
  ["a handoff with a malformed dispositions list", { handoffText: JSON.stringify({ headSha: HEAD_SHA, dispositions: "x" }) }, /dispositions must be an array/],
  ["a handoff written before the pull (stale or replayed)", { receiptMtime: new Date("2000-01-01T00:00:00Z") }, /result_predates_pull/],
  ["a handoff whose head is not the observed head", { handoffHead: FIX_SHA }, /not the observed head/],
  ["a plan of another phase", { phase: "unpushed" }, /not a full-phase fixer work order/],
  ["an act list edited after emission", { editActListAfter: true, actList: [{ fingerprint: "fp1", severity: "high", summary: "s", file: "src/a.mjs", judgeDisposition: "act", siteQuery: "git grep -n x" }] }, /differs from the sha256 the work order binds/],
  ["a handoff leaving a returned site neither fixed nor skipped", { handoffText: JSON.stringify({ headSha: HEAD_SHA, dispositions: [{ threadId: "PRRT_kwDOabc", fixingCommitSha: FIX_SHA, disposition: "tackled", returnedSites: ["src/a.mjs:guard", "src/b.mjs:guard"], sites: [{ site: "src/a.mjs:guard", status: "fixed" }] }] }) }, /leaves returned site src\/b\.mjs:guard neither fixed nor skipped/],
  ["a handoff skipping a returned site without a reason", { handoffText: JSON.stringify({ headSha: HEAD_SHA, dispositions: [{ threadId: "PRRT_kwDOabc", fixingCommitSha: FIX_SHA, disposition: "tackled", returnedSites: ["src/a.mjs:guard"], sites: [{ site: "src/a.mjs:guard", status: "skipped" }] }] }) }, /records no skip reason/],
]) {
  test(`F6 (${check ? "check" : "default"}): ${name} refuses and writes no checkpoint`, async () => {
    await withRepoRoot(async (repoRoot) => {
      const fixerPlan = await deliver(repoRoot, TACKLED, setup);
      const { deps, calls } = runtime([], repoRoot);
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps), expected);
      assert.equal(calls.length, 0);
      assert.equal(existsSync(path.join(repoRoot, "tmp", "gate-findings")), false);
    });
  });
}

test("F6: a handoff written in the same clock tick as the pull (equal mtimes) passes verifyPulledResult", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    const receiptTmpRoot = path.join(repoRoot, "tmp");
    const tick = new Date(Date.now() - 5000);
    await utimes(pullReceiptPath(receiptTmpRoot, REF, "f1-0000abcd"), tick, tick);
    await utimes(templateReceiptPath(receiptTmpRoot, REF, "f1-0000abcd"), tick, tick);
    await utimes(plan.workOrder.outputRefs[0], tick, tick);
    const check = await verifyPulledResult({
      resultPath: plan.workOrder.outputRefs[0], receiptTmpRoot, role: "fixer", workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity,
    });
    assert.equal(check.ok, true, check.reason);
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): a plan for another target, or a missing plan, refuses`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const { deps } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR + 1, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps), /not a full-phase fixer work order for owner\/repo#1976/);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: "nope.json", tmpRoot: "tmp", check }, deps), /Cannot read --fixer-plan/);
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): a work order head not contained by the observed head refuses; a contained one passes and the checkpoint records delivery`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const orderHead = "c".repeat(40);
    const fixerPlan = await deliver(repoRoot, [], { orderHead });
    const diverged = runtime([compareEntry(orderHead, "diverged")], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, diverged.deps), /not contained by the observed head/);
    const ahead = runtime([compareEntry(orderHead, "ahead"), liveHeadEntry(), threadsCallEntry([])], repoRoot, { live: false });
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, ahead.deps);
    assert.equal(result.complete, true);
    if (check) { assert.equal(result.checkpointPath, null); assert.deepEqual(await checkpointFiles(repoRoot), []); return; }
    const checkpoint = JSON.parse(await readFile(path.join(repoRoot, result.checkpointPath), "utf8"));
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    assert.deepEqual(
      { workOrderRef: checkpoint.workOrderRef, workOrderDigest: checkpoint.workOrderDigest, executionIdentity: checkpoint.executionIdentity },
      { workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: "f1-0000abcd" },
    );
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): a plan whose work order was edited in place after emission refuses before any read`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    for (const workOrder of [{ ...plan.workOrder, mutationAuthority: { branch: "main" } }, { ...plan.workOrder, headSha: FIX_SHA }]) {
      await writeFile(fixerPlan, JSON.stringify({ ...plan, workOrder }));
      const { deps, calls } = runtime([], repoRoot);
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps), /does not match its workOrderDigest/);
      assert.equal(calls.length, 0);
    }
  });
});

test("F6: a focus round edited to another absolute-path string (outside workOrderDigest) refuses against operatorFocusDigest", async () => {
  await withRepoRoot(async (repoRoot) => {
    const focus = (round) => ({ round });
    const fixerPlan = await deliver(repoRoot, TACKLED, { operatorFocus: focus("/src/a: follow up") });
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    plan.workOrder.operatorFocus = focus("/src/b: skip the change");
    assert.equal(workOrderDigest(plan.workOrder), plan.workOrderDigest);
    await writeFile(fixerPlan, JSON.stringify(plan));
    const { deps } = runtimeWithGit([t1Thread(false, null)], repoRoot, git);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check: false }, deps), /does not match its operatorFocusDigest/);
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): an outputRef edited in place (outside the digest) refuses; the handoff is never read from it`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    const forged = path.join(repoRoot, "forged.json");
    await writeFile(forged, JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
    await writeFile(fixerPlan, JSON.stringify({ ...plan, workOrder: { ...plan.workOrder, outputRefs: [forged] } }));
    const { deps, calls } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps), /is not the emitted handoff path/);
    assert.equal(calls.length, 0);
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): a plan copied to another directory with a matching outputRef refuses; the pulled plan location is bound`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    const copyDir = path.join(repoRoot, "x");
    const forged = path.join(copyDir, plan.executionIdentity, "fixer-disposition.json");
    await mkdir(path.dirname(forged), { recursive: true });
    await writeFile(forged, JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
    const copied = path.join(copyDir, "fixer-emit-plan.json");
    await writeFile(copied, JSON.stringify({ ...plan, workOrder: { ...plan.workOrder, outputRefs: [forged] } }));
    const { deps, calls } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan: copied, tmpRoot: "tmp", check }, deps),
      (error) => error.message === `--fixer-plan "${copied}" is not the plan the fixer pull read (${fixerPlan}); pass the emitted plan`);
    assert.equal(calls.length, 0);
  });
});

for (const check of [false, true]) test(`F6 (${check ? "check" : "default"}): a --head-sha other than the live PR head refuses before any checkpoint write`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, TACKLED);
    const { deps } = runtime([liveHeadEntry(FIX_SHA)], repoRoot, { live: false });
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps), /is not the live PR head b{40}/);
    assert.equal(existsSync(path.join(repoRoot, "tmp", "gate-findings")), false);
  });
});

// ---------------------------------------------------------------------------
// AC row 3 — ordering integration: commit -> containment -> reply -> resolve -> reread
// ---------------------------------------------------------------------------

test("records a checkpoint, replies+resolves a tackled thread with missing evidence, and reports complete", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
    ]);
    const { deps, calls } = runtime([
      // 1. initial live-thread capture
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
      ]),
      // 2. containment compare for FIX_SHA
      compareEntry(FIX_SHA, "ahead"),
      // 3. reply POST
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      // 4. resolve GraphQL mutation
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      // 5. re-read live threads
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }, { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
    ], repoRoot);

    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);

    assert.equal(result.ok, true);
    assert.equal(result.complete, true);
    assert.deepEqual(result.incomplete, []);
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].step, "replied_and_resolved");
    assert.equal(calls.length, 7);

    const checkpointRaw = await readFile(path.join(repoRoot, result.checkpointPath), "utf8");
    const checkpoint = JSON.parse(checkpointRaw);
    assert.equal(checkpoint.headSha, HEAD_SHA);
    assert.equal(checkpoint.dispositions[0].threadId, "PRRT_T1");
  });
});

test("a thread resolved before the reply gets the evidenced reply and no resolve call", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
    ]);
    const root = { id: "c1", databaseId: 101, body: "please fix", authorAssociation: "NONE", author: { login: "copilot-pull-request-reviewer", __typename: "Bot" } };
    const reply = { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } };
    // An unrelated resolved thread without a REST comment id must not abort the run.
    const unrelated = { id: "PRRT_OLD", isResolved: true, comments: { nodes: [{ id: "c9", body: "old", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } };
    const { deps, calls } = runtime([
      threadsCallEntry([{ id: "PRRT_T1", isResolved: true, comments: { nodes: [root] } }, unrelated]),
      compareEntry(FIX_SHA, "ahead"),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      threadsCallEntry([{ id: "PRRT_T1", isResolved: true, comments: { nodes: [root, reply] } }, unrelated]),
    ], repoRoot);

    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);

    assert.equal(result.complete, true);
    assert.deepEqual(result.incomplete, []);
    assert.deepEqual(result.actions, [{ threadId: "PRRT_T1", ok: true, step: "replied" }]);
    const bodies = calls.filter((call) => call.args.includes("POST")).map((call) => JSON.parse(call.stdinText).body);
    assert.equal(bodies.length, 1);
    assert.match(bodies[0], new RegExp(FIX_SHA));
    // Two live reads + threads + compare + reply POST + re-read: no resolve mutation.
    assert.equal(calls.length, 6);
  });
});

// ---------------------------------------------------------------------------
// AC row 2 — uncontained commit blocks; no mutation is ever attempted
// ---------------------------------------------------------------------------

for (const check of [false, true]) for (const isResolved of [false, true]) test(`uncontained commit stays incomplete and never triggers a reply/resolve mutation (check=${check}, resolved=${isResolved})`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
    ]);
    const { deps, calls } = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "diverged"),
    ], repoRoot);

    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check }, deps);

    assert.equal(result.complete, false);
    assert.equal(result.incomplete.length, 1);
    assert.equal(result.incomplete[0].failedStep, "commit_not_contained");
    assert.equal(result.actions.length, 0);
    // Exactly the 4 read-only calls (two live reads + threads capture + compare) — no reply/resolve/re-read.
    assert.equal(calls.length, 4);
    assert.ok(result.forbiddenActions.includes("request_copilot_review"));
    assert.ok(result.forbiddenActions.includes("rerequest_copilot_review"));
  });
});

// ---------------------------------------------------------------------------
// AC row 5/7 — idempotent re-entry: no duplicate evidence reply
// ---------------------------------------------------------------------------

test("re-entry after reply-succeeded/resolve-failed only resolves, never posts a second reply", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
    ]);
    // First run: reply succeeds, then the mock's resolveReviewThread call
    // reports the thread as NOT resolved (simulating a resolve failure).
    const first = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "ahead"),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: false } } } })}\n` },
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }, { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
    ], repoRoot);

    const firstResult = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, first.deps);
    assert.equal(firstResult.complete, false);
    assert.equal(firstResult.incomplete[0].failedStep, "not_resolved");
    assert.equal(firstResult.actions[0].ok, false);

    // Second run (re-entry with the same plan): re-verifies the receipt, sees
    // the reply already carries the commit evidence live, and must ONLY call
    // resolveThread — never postReply again.
    const second = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }, { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "ahead"),
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }, { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
    ], repoRoot);

    const secondResult = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, second.deps);
    assert.equal(secondResult.complete, true);
    assert.equal(secondResult.actions[0].step, "resolved");
    // No POST .../replies call anywhere in this run's gh call log.
    assert.ok(second.calls.every((call) => !call.args.some((arg) => String(arg).includes("/replies"))));
  });
});

// ---------------------------------------------------------------------------
// AC row 5 — resolve success / re-read failure: the resolve mutation LIES
// (reports isResolved:true) but the post-mutation live re-read still shows
// the thread unresolved; the CLI must trust the re-read, not the mutation.
// ---------------------------------------------------------------------------

test("resolve mutation reports isResolved:true but the live re-read still shows unresolved, so it stays incomplete", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
    ]);
    const { deps, calls } = runtime([
      // 1. initial live-thread capture
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
      ]),
      // 2. containment compare for FIX_SHA
      compareEntry(FIX_SHA, "ahead"),
      // 3. reply POST
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      // 4. resolve GraphQL mutation LIES: reports isResolved:true.
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      // 5. re-read live threads: still unresolved despite the mutation's claim.
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }, { id: "c2", databaseId: 102, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
    ], repoRoot);

    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);

    assert.equal(result.complete, false);
    assert.equal(result.incomplete.length, 1);
    assert.equal(result.incomplete[0].failedStep, "not_resolved");
    // The mutation itself didn't throw (it claimed success) ...
    assert.equal(result.actions[0].ok, true);
    // ... but the CLI re-fetched live rather than trusting that claim, so
    // overall completion still reflects the true unresolved state.
    assert.equal(calls.length, 7);
  });
});

// ---------------------------------------------------------------------------
// AC row 6 — unrelated threads are never touched
// ---------------------------------------------------------------------------

test("deferred/foreign/newly-arrived threads are never replied to or resolved", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled" },
      { threadId: "PRRT_T2", fixingCommitSha: FIX_SHA, disposition: "deferred" },
    ]);
    const { deps, calls } = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 101, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
        { id: "PRRT_T2", isResolved: false, comments: { nodes: [{ id: "c2", databaseId: 201, body: "unrelated nit", authorAssociation: "OWNER", author: { login: "someone-else", __typename: "User" } }] } },
        { id: "PRRT_T3", isResolved: false, comments: { nodes: [{ id: "c3", databaseId: 301, body: "brand new finding", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "identical"),
    ], repoRoot);

    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true);
    // Only the read-only calls (two live reads + threads capture + one compare) — T2/T3 never touched.
    assert.equal(calls.length, 4);
  });
});

test("a stated-surface coverage gap refuses with a recovery that names the next gate round", async () => {
  await withRepoRoot(async (repoRoot) => {
    const actList = [{ fingerprint: "fp1", severity: "high", summary: "s", file: "skills/docs/x.md", judgeDisposition: "act", remedyKind: "doc_lag", siteQuery: "git grep -n x", statedSurfaces: ["skills/docs/x.md Resumed units bullet"] }];
    const dispositions = [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled", fingerprint: "fp1", returnedSites: ["skills/docs/x.md:132"], sites: [{ site: "skills/docs/x.md:132", status: "fixed" }] }];
    const fixerPlan = await deliver(repoRoot, dispositions, { actList, gate: "draft_gate" });
    const { deps, calls } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check: true }, deps), (error) => {
      assert.match(error.message, /GATE-EXEC-REMEDIATION-SITE-QUERY/);
      assert.match(error.message, /recovery: .*loop gate-coordination --repo owner\/repo --pr 1975/);
      assert.match(error.message, /draft_gate/);
      assert.match(error.message, /do not re-dispatch/);
      return true;
    });
    assert.equal(calls.length, 0);
    assert.equal(existsSync(path.join(repoRoot, "tmp", "gate-findings")), false);
  });
});

test("site coverage riding a fingerprinted thread entry satisfies the act item's siteQuery", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [
      { threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled", fingerprint: "fp1", returnedSites: ["s"], sites: [{ site: "s", status: "fixed" }] },
    ], { actList: [{ fingerprint: "fp1", severity: "high", summary: "s", file: "src/a.mjs", judgeDisposition: "act", siteQuery: "git grep -n x" }] });
    const { deps } = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 101, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "identical"),
    ], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true);
  });
});

test("a carried record for a PR-body act item in a mixed act list is not checked for site coverage", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { actList: [
      { ref: "body-1", severity: "medium", summary: "b", judgeDisposition: "act", remedyKind: "pr_body", siteQuery: "git grep -n y", statedSurfaces: ["PR body scope"] },
      { fingerprint: "fp1", severity: "high", summary: "s", file: "src/a.mjs", judgeDisposition: "act", siteQuery: "git grep -n x" },
    ], handoffText: JSON.stringify({
      headSha: HEAD_SHA,
      dispositions: [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled", fingerprint: "fp1", returnedSites: ["s"], sites: [{ site: "s", status: "fixed" }] }],
      siteCoverage: [{ fingerprint: "body-1", returnedSites: [], sites: [], noSitesReason: "no matches" }],
    }) });
    const { deps } = runtime([
      threadsCallEntry([
        { id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 101, body: `Fixed in commit ${FIX_SHA}.`, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] } },
      ]),
      compareEntry(FIX_SHA, "identical"),
    ], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true);
  });
});

// ---------------------------------------------------------------------------
// main-anchored checkpoint and receipt root
// ---------------------------------------------------------------------------

test("the checkpoint and receipt root default to the main worktree's tmp/ and a --tmp-root in a linked worktree is refused", async () => {
  await withRepoRoot(async (dir) => {
    const main = path.join(await realpath(dir), "main");
    await mkdir(main);
    initGitFixture(main);
    const linked = path.join(main, "tmp/worktrees/dev-loops/issue-1");
    execFileSync("git", ["worktree", "add", "-q", "-b", "issue-1", linked], { cwd: main, stdio: "ignore", env: gitEnvNoDirOverrides() });
    const fixerPlan = await deliver(main, []);
    const { deps } = runtime([threadsCallEntry([])], linked);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan }, deps);
    assert.ok(result.checkpointPath.startsWith(path.join(main, "tmp", "gate-findings")), result.checkpointPath);
    await assert.rejects(
      verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, runtime([], linked).deps),
      /inside the linked worktree/,
    );
  });
});

// Wraps the gh mock with a scripted git: `git(args)` returns { code, stdout } for rev-parse / merge-base.
function runtimeWithGit(entries, repoRoot, git) {
  const { deps, calls } = runtime(entries, repoRoot);
  const inner = deps.runChild;
  deps.runChild = async (cmd, args = [], ...rest) => {
    if (cmd === "git" && (args[0] === "rev-parse" || args[0] === "merge-base")) {
      calls.push({ command: cmd, args: [...args], stdinText: "" });
      return { stderr: "", stdout: "", ...git(args) };
    }
    return inner(cmd, args, ...rest);
  };
  return { deps, calls };
}

const unresolvedT1 = () => threadsCallEntry([
  { id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } }] } },
]);
const hasPost = (calls) => calls.some((call) => call.args.includes("POST"));

test("check mode refuses a tackled thread absent live and THREAD ignores unrelated live threads", async () => {
  await withRepoRoot(async (repoRoot) => {
    let fixerPlan = await deliver(repoRoot, TACKLED);
    let mock = runtime([threadsCallEntry([]), compareEntry(FIX_SHA, "ahead")], repoRoot);
    const missing = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, mock.deps);
    assert.equal(missing.complete, false);
    assert.equal(missing.incomplete[0].failedStep, "reply_missing");
    fixerPlan = await deliver(repoRoot, [{ threadId: "PRRT_SOURCE", fixingCommitSha: FIX_SHA, disposition: "deferred" }], { threads: { threads: [{ threadId: "PRRT_SOURCE" }] } });
    mock = runtime([threadsCallEntry([actThread("PRRT_UNRELATED", [gateComment("c1", 101)])])], repoRoot);
    const narrow = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, mock.deps);
    assert.equal(narrow.complete, true);
    assert.equal(mock.calls.length, 3, "only the live reads and threads, no ACT/login/history reads");
  });
});

for (const [isResolved, reply, expected] of [[true, true, null], [false, false, "reply_missing"], [false, true, "not_resolved"]]) {
  test(`check mode preserves report/checkpoint bytes and times with ${expected ?? "complete"} live evidence`, async () => {
    await withRepoRoot(async (repoRoot) => {
      const fixerPlan = await deliver(repoRoot, TACKLED);
      const output = JSON.parse(await readFile(fixerPlan, "utf8")).workOrder.outputRefs[0];
      const checkpoint = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
      for (const existing of [false, true]) {
        if (existing) { await mkdir(path.dirname(checkpoint), { recursive: true }); await writeFile(checkpoint, "existing checkpoint\n"); }
        const paths = [fixerPlan, output, pullReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd"), ...(existing ? [checkpoint] : [])];
        const snapshot = async () => Promise.all(paths.map(async (file) => [await readFile(file, "utf8"), (await stat(file)).mtimeMs]));
        const before = await snapshot();
        const { deps, calls } = runtime([threadsCallEntry([actThread("PRRT_T1", [gateComment("c1", 101, reply ? `Fixed in commit ${FIX_SHA}.` : "fix")], isResolved)]), compareEntry(FIX_SHA, "ahead")], repoRoot);
        const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, deps);
        assert.equal(result.complete, !expected);
        assert.deepEqual(result.incomplete.map((entry) => entry.failedStep), expected ? [expected] : []);
        assert.deepEqual(result.actions, []);
        assert.equal(result.checkpointPath, null);
        assert.deepEqual(await snapshot(), before);
        assert.equal(existsSync(path.dirname(checkpoint)), existing, "check creates no checkpoint directory");
        assert.equal(calls.some((call) => call.args.includes("POST") || call.args.some((arg) => String(arg).includes("mutation"))), false);
      }
    });
  });
}

test("check CLI flag is explicit", () => {
  assert.equal(parseVerifyFixerDispositionCliArgs(["--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--fixer-plan", "p", "--check"]).check, true);
  assert.equal(parseVerifyFixerDispositionCliArgs(["--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--fixer-plan", "p"]).check, false);
});

for (const check of [false, true]) for (const missing of [false, true]) {
  test(`THREAD source hash and membership are enforced (${check}, missing=${missing})`, async () => {
    await withRepoRoot(async (repoRoot) => {
      const fixerPlan = await deliver(repoRoot, [], { threads: { threads: [{ threadId: "PRRT_SOURCE" }] } });
      const read = JSON.parse(await readFile(fixerPlan, "utf8")).workOrder.requiredReads[0];
      if (!missing) await writeFile(read.path, '{"threads":[]}');
      const { deps, calls } = runtime([], repoRoot);
      await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check }, deps), missing ? /no disposition entry.*PRRT_SOURCE/ : /sha256/);
      assert.equal(calls.length, 0, "THREAD never queries ACT, login or history");
    });
  });
}

for (const check of [false, true]) test(`THREAD canonical source digest is enforced (${check})`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { threads: { threads: [] } });
    const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
    plan.workOrder.authority.sourceDigest = "0".repeat(64);
    plan.workOrderDigest = workOrderDigest(plan.workOrder);
    await writeFile(fixerPlan, JSON.stringify(plan));
    const receiptPath = pullReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd");
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    await writeFile(receiptPath, JSON.stringify({ ...receipt, workOrderDigest: plan.workOrderDigest }));
    await writeTemplateReceipt(repoRoot, { workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity });
    await writeFile(plan.workOrder.outputRefs[0], JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
    const { deps, calls } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check }, deps), /threads.*sourceDigest/);
    assert.equal(calls.length, 0);
    assert.deepEqual(await checkpointFiles(repoRoot), []);
  });
});

test("a top-level siteCoverage record that omits a stated surface refuses in check mode", async () => {
  await withRepoRoot(async (repoRoot) => {
    const actList = [{ ...ACT_LIST[0], siteQuery: "git grep x", statedSurfaces: ["docs/x.md bullet"] }];
    const fixerPlan = await deliver(repoRoot, [], { actList, handoffText: JSON.stringify({ headSha: HEAD_SHA, dispositions: [], siteCoverage: [{ fingerprint: ACT_FP, returnedSites: [], sites: [], noSitesReason: "no matches" }] }) });
    const { deps } = runtime([], repoRoot);
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, deps), /GATE-EXEC-REMEDIATION-SITE-QUERY.*stated surface "docs\/x\.md bullet"/);
  });
});

test("authentically threadless ACT with complete existing coverage remains valid in check mode", async () => {
  await withRepoRoot(async (repoRoot) => {
    const actList = [{ ...ACT_LIST[0], siteQuery: "git grep x" }];
    const fixerPlan = await deliver(repoRoot, [], { actList, handoffText: JSON.stringify({ headSha: HEAD_SHA, dispositions: [], siteCoverage: [{ fingerprint: ACT_FP, returnedSites: [], sites: [], noSitesReason: "no matches" }] }) });
    const { deps } = runtime([threadsCallEntry([])], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, deps);
    assert.equal(result.complete, true);
    assert.deepEqual(await checkpointFiles(repoRoot), []);
  });
});

for (const checkpoint of [false, true]) test(`successful active check preserves existing ${checkpoint ? "malformed checkpoint" : "not_verified fallback"}`, async () => {
  await withRepoRoot(async (repoRoot) => {
    await deliver(repoRoot, TACKLED);
    if (checkpoint) {
      const file = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{");
    }
    const { deps } = runtime([threadsCallEntry([actThread("PRRT_T1", [gateComment("c1", 1, `Fixed in commit ${FIX_SHA}.`)], true)]), compareEntry(FIX_SHA, "ahead")], repoRoot);
    const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps);
    assert.equal(result.complete, false);
    assert.match(result.incomplete[0].failedStep, checkpoint ? /unreadable_checkpoint/ : /not_verified/);
  });
});

test("a failing lazy thread loader makes a checkpoint disposition incomplete instead of throwing", async () => {
  await withRepoRoot(async (repoRoot) => {
    const checkpoint = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
    await mkdir(path.dirname(checkpoint), { recursive: true });
    await writeFile(checkpoint, JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
    const { deps } = runtime([], repoRoot);
    const parsedThreads = async () => { throw new Error("HTTP 502"); };
    const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA, parsedThreads }, deps);
    assert.equal(result.complete, false);
    assert.match(result.incomplete[0].failedStep, /unverified_threads: HTTP 502/);
    assert.equal(result.nextAction, null);
  });
});

for (const hasCheckpoint of [false, true]) for (const [name, setup, expected] of [
  ["missing output", { writeHandoff: false }, /result_missing/],
  ["empty THREAD output", { threads: { threads: [{ threadId: "PRRT_SOURCE" }] } }, /PRRT_SOURCE/],
  ["malformed output", { handoffText: "{" }, /not valid JSON/],
  ["stale head", { handoffHead: FIX_SHA }, /not the observed head/],
  ["predates pull", { receiptMtime: new Date("2000-01-01T00:00:00Z") }, /result_predates_pull/],
]) {
  test(`active full obligation vetoes ${hasCheckpoint ? "empty" : "absent"} checkpoint: ${name}`, async () => {
    await withRepoRoot(async (repoRoot) => {
      await deliver(repoRoot, [], setup);
      const checkpoint = buildLogPath({ repo: REPO, pr: PR, gate: "fixer-disposition", headSha: HEAD_SHA, tmpRoot: path.join(repoRoot, "tmp") });
      if (hasCheckpoint) {
        await mkdir(path.dirname(checkpoint), { recursive: true });
        await writeFile(checkpoint, JSON.stringify({ headSha: HEAD_SHA, dispositions: [] }));
      }
      const { deps, calls } = runtime([], repoRoot);
      const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps);
      assert.equal(result.complete, false);
      assert.match(result.incomplete[0].failedStep, expected);
      assert.equal(hasPost(calls), false);
    });
  });
}

for (const [name, change, compare, expected] of [
  ["foreign target", (order) => { order.target.pr++; }, null, null],
  ["another phase", (order) => { order.phase = "unpushed"; }, null, /unverified_active_fixer: active fixer plan is not a full-phase/],
  ["unrelated head", (order) => { order.headSha = FIX_SHA; }, "diverged", null],
  ["uncertain containment", (order) => { order.headSha = FIX_SHA; }, "unknown", /unexpected compare status/],
  ["contained order head", (order) => { order.headSha = FIX_SHA; }, "ahead", /result_missing/],
  ["invalid digest", (order) => { order.phase = "unpushed"; }, null, /workOrderDigest/],
]) {
  test(`active plan applicability: ${name}`, async () => {
    await withRepoRoot(async (repoRoot) => {
      const fixerPlan = await deliver(repoRoot, [], { writeHandoff: false });
      const plan = JSON.parse(await readFile(fixerPlan, "utf8"));
      change(plan.workOrder);
      if (name !== "invalid digest") plan.workOrderDigest = workOrderDigest(plan.workOrder);
      await writeFile(fixerPlan, JSON.stringify(plan));
      const receiptPath = pullReceiptPath(path.join(repoRoot, "tmp"), REF, "f1-0000abcd");
      const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
      await writeFile(receiptPath, JSON.stringify({ ...receipt, workOrderDigest: plan.workOrderDigest }));
      await writeTemplateReceipt(repoRoot, { workOrderRef: REF, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity });
      const { deps } = runtime(compare ? [compareEntry(FIX_SHA, compare)] : [], repoRoot, { live: false });
      const result = await resolveFixerDispositionInput({ repo: REPO, pr: PR, currentHeadSha: HEAD_SHA }, deps);
      if (expected) { assert.equal(result.complete, false); assert.match(result.incomplete[0].failedStep, expected); }
      else assert.equal(result, null);
    });
  });
}

test("an abbreviated fixingCommitSha on a tackled thread entry is refused before any reply", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA.slice(0, 10), disposition: "tackled" }]);
    const { deps, calls } = runtimeWithGit([unresolvedT1()], repoRoot, () => ({ code: 0, stdout: `${FIX_SHA}\n` }));
    await assert.rejects(verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps), /needs fixingCommitSha as the full 40-character SHA/);
    assert.equal(hasPost(calls), false);
  });
});

const ACT_FP = fingerprintFinding({ severity: "medium", summary: "s", file: "src/a.mjs", judgeDisposition: "act" });
const ACT_MARKER = `<!-- dev-loops:finding ${ACT_FP} severity=medium angle=correctness round=1 -->`;
const ACT_LIST = [{ fingerprint: ACT_FP, severity: "medium", summary: "s", file: "src/a.mjs", judgeDisposition: "act" }];
const userEntry = { assertArgs: ["api", "user"], stdout: `${JSON.stringify({ login: "gate" })}\n` };
// Head CI reads (check-runs, then statuses) the verifier makes before it writes, replies or resolves.
const ciEntries = (head, { failing, runs, statuses = [], checkRunsExit = 0, checkRunsStderr } = {}) => [
  { assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${head}/check-runs?per_page=100`], exitCode: checkRunsExit, stderr: checkRunsStderr, stdout: JSON.stringify({ check_runs: runs ?? [failing ? { name: failing, status: "completed", conclusion: "failure" } : { name: "build", status: "completed", conclusion: "success" }] }) },
  { assertArgs: ["api", "--paginate", "--slurp", `repos/${REPO}/commits/${head}/status?per_page=100`], stdout: JSON.stringify({ statuses }) },
];
const gateComment = (id, databaseId, body = `${ACT_MARKER}\n**Problem:** s`, login = "gate") => ({ id, databaseId, body, authorAssociation: "OWNER", author: { login, __typename: "User" } });
const actThread = (id, comments, isResolved = false) => ({ id, isResolved, comments: { nodes: comments } });

for (const failure of [null, "query"]) test(`empty ACT membership still authenticates its live snapshot (${failure})`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { actList: ACT_LIST });
    const { deps, calls } = runtime([threadsCallEntry([], failure === "query" ? { exitCode: 1, stderr: "query refused" } : {})], repoRoot);
    const verify = () => verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check: true }, deps);
    if (failure) await assert.rejects(verify(), /query refused/);
    else assert.equal((await verify()).complete, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(await checkpointFiles(repoRoot), []);
    assert.equal(hasPost(calls), false);
  });
});

async function checkpointFiles(repoRoot) {
  const entries = await readdir(path.join(repoRoot, "tmp"), { recursive: true }).catch(() => []);
  return entries.filter((entry) => path.basename(entry).startsWith("fixer-disposition-"));
}

test("a gate-fix act-list handoff holding only headSha passes --check with an open gate thread, no login read and no write", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, [], { actList: [{ ...ACT_LIST[0], siteQuery: "git grep -n x" }], source: "act-list", handoffText: JSON.stringify({ headSha: HEAD_SHA }) });
    const { deps, calls } = runtime([threadsCallEntry([actThread("PRRT_ACT", [gateComment("c1", 101)])]), ...ciEntries(HEAD_SHA)], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp", check: true }, deps);
    assert.equal(result.complete, true);
    assert.equal(result.checkpointPath, null);
    assert.deepEqual(await checkpointFiles(repoRoot), []);
    assert.equal(hasPost(calls), false);
    assert.equal(calls.some((call) => call.args.includes("user")), false);
  });
});

for (const check of [true, false]) test(`a gate-fix threads handoff with no disposition entry passes without a reply or resolve (check=${check})`, async () => {
  await withRepoRoot(async (repoRoot) => {
    const handoff = { headSha: HEAD_SHA, ...(check ? {} : { declined: [{ id: "PRRT_SOURCE", reason: "out of scope" }] }) };
    const fixerPlan = await deliver(repoRoot, [], { threads: { threads: [{ threadId: "PRRT_SOURCE" }] }, source: "threads", handoffText: JSON.stringify(handoff) });
    const { deps, calls } = runtime([threadsCallEntry([actThread("PRRT_SOURCE", [gateComment("c1", 101)])]), ...ciEntries(HEAD_SHA)], repoRoot);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, check }, deps);
    assert.equal(result.complete, true);
    assert.equal((await checkpointFiles(repoRoot)).length, check ? 0 : 1);
    assert.equal(calls.some((call) => call.args.includes("POST") || call.args.some((arg) => String(arg).includes("mutation"))), false);
  });
});

test("--report-path creates a missing parent directory and a failed publish keeps the original refusal error", async () => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root);
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const nested = path.join(root, "missing", "dir", "x.report");
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: nested }, f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { failing: "lint" })]).deps), /ci_failed.*lint/);
    assert.equal(JSON.parse(await readFile(nested, "utf8")).outcome, "refused", "the parent directory is created");
    const dirTarget = path.join(root, "dir-target.report");
    await mkdir(path.join(dirTarget, "child"), { recursive: true });
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: dirTarget }, f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { failing: "lint" })]).deps), /ci_failed.*lint/);
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("dir-target.report.tmp-")), [], "a failed rename leaves no temp file");
    const blocked = path.join(root, "blocker");
    await writeFile(blocked, "a file, so mkdir of a child fails");
    await assert.rejects(verifyFixerDisposition({ ...f.options, check: true, reportPath: path.join(blocked, "x.report") }, f.runtimeFor([threadsCallEntry(open), ...ciEntries(f.head, { failing: "lint" })]).deps), /ci_failed.*lint/, "the original refusal is rethrown, not the publish error");
  });
});

test("concurrent publishReport calls on one report path never truncate the published report", async () => {
  await withRepoRoot(async (root) => {
    for (let round = 0; round < 20; round += 1) {
      const reportPath = path.join(root, `r${round}`, "x.report");
      const reports = ["A", "B"].map((tag) => ({ tag, pad: tag.repeat(200000 + (tag === "A" ? 0 : 50000)) }));
      const results = await Promise.allSettled(reports.map((report) => publishReport(reportPath, report)));
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one publish wins");
      assert.match(results.find((r) => r.status === "rejected").reason.message, /already holds the final report/);
      const winner = reports[results.findIndex((r) => r.status === "fulfilled")];
      assert.equal(await readFile(reportPath, "utf8"), `${JSON.stringify(winner, null, 2)}\n`, "the winner's report is intact");
    }
  });
});

// Reply dispositions with a note: the verifier composes each reply from the disposition, never a fixed claim.
const replyCase = async ({ expectedEntry, body, containment = false }) => {
  await withRepoRoot(async (root) => {
    const f = await threadFixture(root, { entry: expectedEntry });
    const open = [{ id: "PRRT_T1", isResolved: false, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const done = [{ id: "PRRT_T1", isResolved: true, comments: { nodes: [{ id: "c1", databaseId: 1, body: "please fix", authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }, { id: "c2", databaseId: 2, body: body(f.head), authorAssociation: "OWNER", author: { login: "bot", __typename: "User" } }] } }];
    const mock = f.runtimeFor([
      threadsCallEntry(open), ...ciEntries(f.head), ...(containment ? [compareEntry(f.head, "identical", f.head)] : []),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/1/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      threadsCallEntry(done),
    ]);
    const result = await verifyFixerDisposition(f.options, mock.deps);
    const bodies = mock.calls.filter((call) => call.args.includes("POST")).map((call) => JSON.parse(call.stdinText).body);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0], body(f.head));
    assert.equal(mock.calls.some((call) => call.args.some((arg) => String(arg).includes("resolveReviewThread"))), true);
    assert.equal(result.complete, true);
  });
};

test("a pinned deferred reply with a note posts the note without a commit claim and resolves", () => replyCase({
  expectedEntry: { disposition: "deferred", replyNote: "tracked as a follow-up" },
  body: () => "Deferred, no code change in this PR: tracked as a follow-up",
}));

test("a pinned rejected reply with a note posts Not changed and resolves", () => replyCase({
  expectedEntry: { disposition: "rejected", replyNote: "the guard is intended" },
  body: () => "Not changed: the guard is intended",
}));

test("a pinned partially_fixed reply names the commit and what is not done, with containment checked", () => replyCase({
  expectedEntry: { disposition: "partially_fixed", replyNote: "the retry is not done" },
  body: (head) => `Partially fixed in commit ${head}. Not done: the retry is not done`, containment: true,
}));

test("a pinned tackled reply with a note appends it to the fixed reply", () => replyCase({
  expectedEntry: { disposition: "tackled", replyNote: "see the helper" },
  body: (head) => `Fixed in commit ${head}. see the helper`, containment: true,
}));

// A noted deferred thread: the verifier composes the note reply, whatever the thread's prior state.
const NOTED_DEFERRED = [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "deferred", replyNote: "tracked as a follow-up" }];
const NOTED_BODY = "Deferred, no code change in this PR: tracked as a follow-up";
const t1Thread = (isResolved, replyBody) => threadsCallEntry([
  { id: "PRRT_T1", isResolved, comments: { nodes: [
    { id: "c1", databaseId: 101, body: "please fix", authorAssociation: "OWNER", author: { login: "reviewer", __typename: "User" } },
    ...(replyBody ? [{ id: "c2", databaseId: 102, body: replyBody, authorAssociation: "OWNER", author: { login: "gate-bot", __typename: "User" } }] : []),
  ] } },
]);
const git = () => ({ code: 0, stdout: `${FIX_SHA}\n` });

test("a noted deferred thread gets the note reply and resolves", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, NOTED_DEFERRED);
    const { deps, calls } = runtimeWithGit([
      unresolvedT1(),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      { assertArgs: ["api", "graphql"], assertArgContains: ["resolveReviewThread"], stdout: `${JSON.stringify({ data: { resolveReviewThread: { thread: { id: "PRRT_T1", isResolved: true } } } })}\n` },
      t1Thread(true, NOTED_BODY),
    ], repoRoot, git);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true);
    assert.deepEqual(calls.filter((call) => call.args.includes("POST")).map((call) => JSON.parse(call.stdinText).body), [NOTED_BODY]);
  });
});

test("re-running a noted deferred thread that is already replied and resolved posts nothing", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, NOTED_DEFERRED);
    const { deps, calls } = runtimeWithGit([t1Thread(true, NOTED_BODY)], repoRoot, git);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true);
    assert.equal(hasPost(calls), false);
  });
});

test("a noted deferred thread resolved without the composed reply gets the note reply and no resolve call", async () => {
  await withRepoRoot(async (repoRoot) => {
    const fixerPlan = await deliver(repoRoot, NOTED_DEFERRED);
    const { deps, calls } = runtimeWithGit([
      t1Thread(true, ""),
      { assertArgs: ["api", "-X", "POST", `repos/${REPO}/pulls/${PR}/comments/101/replies`], stdout: `${JSON.stringify({ id: 555, html_url: "https://example.com/555" })}\n` },
      t1Thread(true, NOTED_BODY),
    ], repoRoot, git);
    const result = await verifyFixerDisposition({ repo: REPO, pr: PR, headSha: HEAD_SHA, fixerPlan, tmpRoot: "tmp" }, deps);
    assert.equal(result.complete, true, JSON.stringify(result));
    assert.deepEqual(calls.filter((call) => call.args.includes("POST")).map((call) => JSON.parse(call.stdinText).body), [NOTED_BODY]);
    assert.equal(calls.some((call) => call.args.some((arg) => String(arg).includes("resolveReviewThread"))), false);
    assert.deepEqual(result.actions.map((action) => action.step), ["replied"]);
  });
});


test("the CLI prints a thrown refusal's recovery on stderr and in the refused report", async () => {
  await withRepoRoot(async (repoRoot) => {
    const actList = [{ fingerprint: "fp1", severity: "high", summary: "s", file: "skills/docs/x.md", judgeDisposition: "act", remedyKind: "doc_lag", siteQuery: "git grep -n x", statedSurfaces: ["skills/docs/x.md Resumed units bullet"] }];
    const dispositions = [{ threadId: "PRRT_T1", fixingCommitSha: FIX_SHA, disposition: "tackled", fingerprint: "fp1", returnedSites: ["skills/docs/x.md:132"], sites: [{ site: "skills/docs/x.md:132", status: "fixed" }] }];
    const fixerPlan = await deliver(repoRoot, dispositions, { actList, gate: "draft_gate" });
    const reportPath = fixerReportPath(JSON.parse(await readFile(path.resolve(repoRoot, fixerPlan), "utf8")).workOrder.outputRefs[0]);
    const script = path.resolve(import.meta.dirname, "../../scripts/github/verify-fixer-disposition.mts");
    const run = await runNode(script, ["--repo", REPO, "--pr", String(PR), "--head-sha", HEAD_SHA, "--fixer-plan", fixerPlan, "--tmp-root", "tmp", "--check", "--report-path", reportPath], { cwd: repoRoot, env: runIdFreeEnv(gitEnvNoDirOverrides()) });
    assert.equal(run.code, 1, run.stderr);
    const { recovery } = JSON.parse(run.stderr);
    assert.match(recovery, /loop gate-coordination --repo owner\/repo --pr 1975/);
    assert.equal(JSON.parse(await readFile(reportPath, "utf8")).recovery, recovery);
  });
});

// ---------------------------------------------------------------------------
// GATE-EXEC-NO-DEAD-END: the low-only draft exit decision
// ---------------------------------------------------------------------------

const lowAct = (extra = {}) => ({ severity: "low", summary: "s", judgeDisposition: "act", ...extra });
async function lowOnly(repoRoot, { findings = [lowAct()], actItems = findings, actList = actItems, fixed = FIX_SHA, order = {}, compare = "ahead", deliverPlan = true, fixedHead = FIX_SHA, ciState } = {}) {
  if (deliverPlan) await writeFixerDelivery(repoRoot, { repo: REPO, pr: PR, reviewed: HEAD_SHA, fixed, order, actList, ciState });
  const runChild = useGhBridge(async () => ({ code: 0, stdout: JSON.stringify({ status: compare }), stderr: "" }));
  return checkLowOnlyDraftExit({ repo: REPO, pr: PR, reviewedHeadSha: HEAD_SHA, fixedHeadSha: fixedHead, findings, actItems }, { repoRoot, runtime: { env: {}, ghCommand: "gh", runChild } });
}

test("low-only exit: low and nit accepted findings with a delivered fix are eligible", async () => {
  await withRepoRoot(async (root) => {
    assert.deepEqual(await lowOnly(root, { findings: [lowAct(), lowAct({ severity: "nit", clusterSeverities: ["nit", "low"] })] }), { ok: true });
  });
});

test("low-only exit: a completion order that delivered the fix is matched by its root head", async () => {
  const order = { headSha: FIX_SHA, completesExecution: { executionIdentity: "f1-aaaaaaaa", heads: [HEAD_SHA] } };
  await withRepoRoot(async (root) => assert.deepEqual(await lowOnly(root, { order }), { ok: true }));
});

test("low-only exit: medium, high, question, unknown, fail-open and a cluster member above low are refused above_low", async () => {
  for (const extra of [{ severity: "medium" }, { severity: "high" }, { severity: "question" }, { severity: "bogus" }, { severity: undefined }, { failOpen: true }, { clusterSeverities: ["low", "medium"] }]) {
    await withRepoRoot(async (root) => assert.equal((await lowOnly(root, { findings: [lowAct(extra)] })).refusal, "above_low", JSON.stringify(extra)));
  }
});

test("low-only exit: no accepted finding, an unjudged ledger and a pending human decision are refused", async () => {
  await withRepoRoot(async (root) => {
    assert.equal((await lowOnly(root, { actItems: [] })).refusal, "no_accepted_finding");
    assert.equal((await lowOnly(root, { findings: [lowAct(), { severity: "low", summary: "u" }] })).refusal, "unjudged_round");
    assert.equal((await lowOnly(root, { findings: [lowAct(), lowAct({ pendingHumanDecision: true })] })).refusal, "pending_human_decision");
  });
});

test("low-only exit: an accepted code finding the fixer's act list does not cover is no delivered fix; a cluster member or a PR-body item counts as covered", async () => {
  const [one, two] = [lowAct({ summary: "one" }), lowAct({ summary: "two" })];
  await withRepoRoot(async (root) => assert.equal((await lowOnly(root, { findings: [one, two], actList: [one] })).refusal, "no_delivered_fix"));
  await withRepoRoot(async (root) => assert.equal((await lowOnly(root, { findings: [one, two], actList: [{ ...one, clusterFingerprints: [fingerprintFinding(one), fingerprintFinding(two)] }] })).ok, true));
  await withRepoRoot(async (root) => assert.equal((await lowOnly(root, { findings: [one, lowAct({ summary: "body", remedyKind: "pr_body" })], actList: [one] })).refusal, "body_read_unrecorded"));
});

test("low-only exit: an open human decision record of the PR is a pending human decision", async () => {
  await withRepoRoot(async (root) => {
    const record = path.join(root, "tmp", "gate-human-decisions", "owner-repo", `pr-${PR}`, `pre_approval_gate-${"9".repeat(40)}.json`);
    await mkdir(path.dirname(record), { recursive: true });
    await writeFile(record, JSON.stringify({ gate: "pre_approval_gate", headSha: "9".repeat(40), findings: [{ fingerprint: "f".repeat(16), rationale: "r" }] }));
    assert.equal((await lowOnly(root)).refusal, "pending_human_decision");
  });
});

test("low-only exit: a missing or pending handoff, another round's order, a handoff naming the reviewed head and a head not contained in F are no delivered fix", async () => {
  for (const [label, opts] of [
    ["pending handoff", { ciState: "pending" }],
    ["no plan", { deliverPlan: false }],
    ["missing handoff", { fixed: null }],
    ["another round", { order: { headSha: "c".repeat(40) } }],
    ["another source", { order: { source: "ci-failure" } }],
    ["another gate", { order: { gate: "pre_approval_gate" } }],
    ["names the reviewed head", { fixed: HEAD_SHA }],
    ["not contained", { fixedHead: "d".repeat(40), compare: "diverged" }],
  ]) {
    await withRepoRoot(async (root) => assert.equal((await lowOnly(root, opts)).refusal, "no_delivered_fix", label));
  }
});
