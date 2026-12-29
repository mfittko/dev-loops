import assert from "node:assert/strict";
import { afterAll, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runNode } from "../_helpers.mjs";
import { composeBody, previewHash, renderError, runCli } from "../../scripts/loop/ui-review-submit.mts";
import { runInProcess } from "../_helpers.mjs";

const HEAD = "a".repeat(40);
const REPO = "o/r";
const REVIEW_BODY = "Original report body";
const REVIEW_URL = "https://github.com/o/r/pull/7#pullrequestreview-99";
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/loop/ui-review-submit.mts");

const dir = mkdtempSync(path.join(tmpdir(), "ui-review-submit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const summaryFile = path.join(dir, "summary.md");
writeFileSync(summaryFile, "Adjudicated: the diagnostic is explained.\n");
const emptyFile = path.join(dir, "empty.md");
writeFileSync(emptyFile, "  \n");
const operatorFile = path.join(dir, "operator.md");
writeFileSync(operatorFile, "Summary\nadr-tripwire:allow ADR-0001 because\n");

const BODY = composeBody("Adjudicated: the diagnostic is explained.", REVIEW_BODY);

const baseArgs = (extra = {}) => {
  const flags = { "--pr": "7", "--head": HEAD, "--review-id": "99", "--author": "me", "--summary-file": summaryFile, "--repo": REPO, ...extra };
  return Object.entries(flags).flatMap(([k, v]) => (v === null ? [] : [k, v]));
};

const pending = (over = {}) => ({ id: 99, node_id: "PRR_abc", state: "PENDING", commit_id: HEAD, user: { login: "me" }, body: REVIEW_BODY, html_url: REVIEW_URL, ...over });

/** Strict gh stub: routes by endpoint, records every call and fails on an unexpected one. */
function makeStub({ review = pending(), afterReview, live = HEAD, login = "me", comments = [[{ id: 1 }, { id: 2 }]], afterComments, postFails = false } = {}) {
  const calls = [];
  let posted = false;
  const respond = (value) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  const runChild = async (command, args, env, stdin, opts) => {
    calls.push({ command, args, stdin, opts });
    assert.equal(command, "gh");
    assert.ok(opts?.timeoutMs > 0, "every gh child carries a timeout");
    const endpoint = args.find((a) => a.startsWith("repos/") || a === "user");
    if (args.includes("POST")) {
      if (endpoint !== `repos/${REPO}/pulls/7/reviews/99/events`) throw new Error(`unexpected POST: ${args.join(" ")}`);
      if (postFails) return { code: 1, stdout: "", stderr: "boom" };
      posted = true;
      return respond({ id: 99, html_url: REVIEW_URL });
    }
    if (endpoint === "user") return respond({ login });
    if (endpoint === `repos/${REPO}/pulls/7`) return respond({ head: { sha: live } });
    if (endpoint === `repos/${REPO}/pulls/7/reviews/99`) return respond(posted && afterReview ? afterReview : review);
    if (endpoint?.startsWith(`repos/${REPO}/pulls/7/reviews/99/comments`)) return respond(posted && afterComments ? afterComments : comments);
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { runChild, calls, posts: () => calls.filter((c) => c.args.includes("POST")) };
}

const run = async (args, stub) => {
  const { code, stdout, stderr } = await runInProcess(runCli, args, { env: {}, runChild: stub.runChild, loadTrustConfig: () => ({}) });
  if (code !== 0) throw Object.assign(new Error(), JSON.parse(stderr), { message: JSON.parse(stderr).error });
  return JSON.parse(stdout);
};

const NO_REFUSAL = new Error("expected a refusal");

const refusal = async (args, stub) => {
  try {
    await run(args, stub);
  } catch (error) {
    return error;
  }
  throw NO_REFUSAL;
};

test("ui-review-submit rejects bad arguments before any gh call", async () => {
  const cases = [
    ["missing --pr", baseArgs({ "--pr": null })],
    ["malformed --pr", baseArgs({ "--pr": "x" })],
    ["missing --head", baseArgs({ "--head": null })],
    ["short --head", baseArgs({ "--head": "abc" })],
    ["missing --review-id", baseArgs({ "--review-id": null })],
    ["malformed --review-id", baseArgs({ "--review-id": "0" })],
    ["missing --author", baseArgs({ "--author": null })],
    ["malformed --author", baseArgs({ "--author": "a b" })],
    ["missing --summary-file", baseArgs({ "--summary-file": null })],
    ["unreadable --summary-file", baseArgs({ "--summary-file": path.join(dir, "nope.md") })],
    ["empty summary file", baseArgs({ "--summary-file": emptyFile })],
    ["non-hex --confirmed-preview", baseArgs({ "--confirmed-preview": "z".repeat(64) })],
    ["short --confirmed-preview", baseArgs({ "--confirmed-preview": "ab" })],
    ["unknown flag", [...baseArgs(), "--event", "APPROVE"]],
    ["positional argument", [...baseArgs(), "extra"]],
  ];
  for (const [name, args] of cases) {
    const stub = makeStub();
    const error = await refusal(args, stub);
    assert.notEqual(error, NO_REFUSAL, name);
    assert.equal(stub.calls.length, 0, `${name}: no gh call`);
  }
});

test("ui-review-submit exits 1 with a JSON error on stderr for a bad argument", async () => {
  const result = await runNode(SCRIPT, ["--pr", "x"]);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).ok, false);
});

test("ui-review-submit previews the composed body with GET calls only", async () => {
  const stub = makeStub();
  const result = await run(baseArgs(), stub);
  assert.equal(result.action, "preview");
  assert.equal(result.reviewNodeId, "PRR_abc");
  assert.equal(result.previewBody, BODY);
  assert.ok(result.previewBody.startsWith("Adjudicated: the diagnostic is explained.\n\n<details><summary>UI review report</summary>\n\n" + REVIEW_BODY));
  assert.equal(result.previewBody.match(/<details>/gu).length, 1);
  assert.equal(result.previewSha256, createHash("sha256").update(`COMMENT\n99\n${HEAD}\n${BODY}`).digest("hex"));
  assert.equal(result.previewSha256, previewHash({ reviewId: 99, head: HEAD, body: BODY }));
  assert.equal(stub.posts().length, 0);
  assert.ok(stub.calls.every((c) => !c.args.includes("-X")));
});

test("ui-review-submit submits one COMMENT event with the previewed body and verifies it", async () => {
  const sha = previewHash({ reviewId: 99, head: HEAD, body: BODY });
  const stub = makeStub({ afterReview: pending({ state: "COMMENTED", body: `${BODY}\n` }) });
  const result = await run(baseArgs({ "--confirmed-preview": sha }), stub);
  assert.equal(result.action, "submitted");
  assert.equal(result.reviewNodeId, "PRR_abc");
  assert.deepEqual(result.verified, { state: "COMMENTED", commitId: HEAD, bodyMatches: true, inlineComments: 2 });
  assert.equal(stub.posts().length, 1);
  const [post] = stub.posts();
  assert.ok(post.args.includes(`repos/${REPO}/pulls/7/reviews/99/events`));
  assert.deepEqual(JSON.parse(post.stdin), { event: "COMMENT", body: BODY });
});

test("ui-review-submit refuses a mismatched --confirmed-preview before any write", async () => {
  const stub = makeStub();
  const error = await refusal(baseArgs({ "--confirmed-preview": "0".repeat(64) }), stub);
  assert.equal(error.reason, "preview_mismatch");
  assert.match(error.message, /does not match/u);
  assert.match(error.recovery, /without --confirmed-preview/u);
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit refuses a live PR head that differs from --head", async () => {
  const stub = makeStub({ live: "b".repeat(40) });
  const error = await refusal(baseArgs(), stub);
  assert.equal(error.reason, "head_mismatch");
  assert.equal(error.observed.liveHead, "b".repeat(40));
  assert.match(error.recovery, /loop ui-review-report/u);
  assert.ok(error.recovery.includes(REVIEW_URL) && /discard the stale pending review/u.test(error.recovery));
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit tells the operator to fix --head when the review is already at the live head", async () => {
  const stub = makeStub();
  const error = await refusal(baseArgs({ "--head": "c".repeat(40) }), stub);
  assert.equal(error.reason, "head_mismatch");
  assert.ok(error.recovery.includes(`--head ${HEAD}`));
  assert.ok(error.recovery.indexOf(`--head ${HEAD}`) < error.recovery.indexOf("loop ui-review-report"));
  assert.ok(error.recovery.includes("loop ui-review-report"));
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit refuses a review commit_id that differs from --head",async () => {
  const stub = makeStub({ review: pending({ commit_id: "b".repeat(40) }) });
  const error = await refusal(baseArgs(), stub);
  assert.equal(error.reason, "review_head_mismatch");
  assert.match(error.recovery, /loop ui-review-report/u);
  assert.ok(error.recovery.includes(REVIEW_URL) && /discard the stale pending review/u.test(error.recovery));
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit refuses a review owned by another login", async () => {
  const stub = makeStub({ review: pending({ user: { login: "other" } }) });
  const error = await refusal(baseArgs(), stub);
  assert.equal(error.reason, "author_mismatch");
  assert.match(error.recovery, /session of the account/u);
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit refuses an --author that differs from the authenticated login before any review read", async () => {
  for (const login of ["someone-else", "me2"]) {
    const stub = makeStub({ login });
    const error = await refusal(baseArgs({ "--confirmed-preview": previewHash({ reviewId: 99, head: HEAD, body: BODY }) }), stub);
    assert.equal(error.reason, "author_mismatch", login);
    assert.match(error.recovery, /session of the account/u);
    assert.equal(stub.posts().length, 0);
    assert.ok(stub.calls.every((c) => !c.args.some((a) => a.startsWith(`repos/${REPO}/pulls/7`))), `${login}: no PR or review read`);
  }
});

test("ui-review-submit compares logins case-insensitively", async () => {
  for (const author of ["ME", "Me", "me"]) {
    const result = await run(baseArgs({ "--author": author }), makeStub({ login: "mE" }));
    assert.equal(result.action, "preview", author);
  }
});

test("ui-review-submit reports verification_failed with the review URL for each mismatch", async () => {
  const sha = previewHash({ reviewId: 99, head: HEAD, body: BODY });
  const mismatches = {
    state: { afterReview: pending({ state: "PENDING", body: BODY }) },
    commitId: { afterReview: pending({ state: "COMMENTED", body: BODY, commit_id: "c".repeat(40) }) },
    body: { afterReview: pending({ state: "COMMENTED", body: "edited" }) },
    count: { afterReview: pending({ state: "COMMENTED", body: BODY }), afterComments: [[{ id: 1 }]] },
  };
  for (const [name, stubOptions] of Object.entries(mismatches)) {
    const stub = makeStub(stubOptions);
    const error = await refusal(baseArgs({ "--confirmed-preview": sha }), stub);
    assert.equal(error.reason, "verification_failed", name);
    assert.ok(error.observed, name);
    assert.ok(error.recovery.includes(REVIEW_URL) && /not rerun/u.test(error.recovery), name);
    assert.equal(stub.posts().length, 1, name);
  }
});

test("ui-review-submit refuses a review that is not PENDING, a COMMENTED one included", async () => {
  for (const state of ["COMMENTED", "APPROVED"]) {
    const stub = makeStub({ review: pending({ state }) });
    const error = await refusal(baseArgs(), stub);
    assert.equal(error.reason, "not_pending");
    assert.ok(error.recovery.includes(REVIEW_URL) && /already submitted/u.test(error.recovery) && /--review-id/u.test(error.recovery));
    assert.deepEqual(error.observed, { state, reviewAuthor: "me" });
    assert.equal(stub.posts().length, 0);
  }
});

test("ui-review-submit points at the review URL when the POST fails", async () => {
  const sha = previewHash({ reviewId: 99, head: HEAD, body: BODY });
  const stub = makeStub({ postFails: true });
  const error = await refusal(baseArgs({ "--confirmed-preview": sha }), stub);
  assert.notEqual(error, NO_REFUSAL);
  assert.ok(error.recovery.includes(REVIEW_URL) && /may have succeeded/u.test(error.recovery));
});

test("ui-review-submit names the original report body when only the composed body is refused", async () => {
  const stub = makeStub({ review: pending({ body: "See #123 for the baseline." }) });
  const error = await refusal(baseArgs(), stub);
  assert.equal(error.reason, "body_refused");
  assert.match(error.recovery, /original report body/u);
  assert.ok(error.recovery.includes(REVIEW_URL) && /discard the stale pending review/u.test(error.recovery));
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit treats a null review body as empty and verifies a CRLF round trip", async () => {
  const emptyBody = composeBody("Adjudicated: the diagnostic is explained.", "");
  const preview = await run(baseArgs(), makeStub({ review: pending({ body: null }) }));
  assert.equal(preview.previewBody, emptyBody);
  const sha = previewHash({ reviewId: 99, head: HEAD, body: BODY });
  const crlf = BODY.replace(/\n/gu, "\r\n");
  const result = await run(baseArgs({ "--confirmed-preview": sha }), makeStub({ afterReview: pending({ state: "COMMENTED", body: crlf }) }));
  assert.equal(result.verified.bodyMatches, true);
});

test("ui-review-submit refuses a comments response that is not a list of pages", async () => {
  const stub = makeStub({ comments: { message: "oops" } });
  const error = await refusal(baseArgs(), stub);
  assert.equal(error.reason, "comments_unreadable");
  assert.ok(error.recovery.includes(REVIEW_URL));
});

test("ui-review-submit refuses an operator-owned line in the summary before any write", async () => {
  const stub = makeStub();
  const error = await refusal(baseArgs({ "--summary-file": operatorFile }), stub);
  assert.equal(error.reason, "body_refused");
  assert.match(error.recovery, /summary file/u);
  assert.equal(stub.posts().length, 0);
});

test("ui-review-submit refuses a bare issue id in the summary", async () => {
  const idFile = path.join(dir, "id.md");
  writeFileSync(idFile, "See #123 for the baseline.\n");
  const error = await refusal(baseArgs({ "--summary-file": idFile }), makeStub());
  assert.equal(error.reason, "body_refused");
});

test("renderError adds the refusal reason and observed values to the shared envelope", () => {
  const error = Object.assign(new Error("boom"), { reason: "verification_failed", recovery: "Open it.", observed: { state: "PENDING" } });
  assert.deepEqual(JSON.parse(renderError(error)), { ok: false, error: "boom", recovery: "Open it.", reason: "verification_failed", observed: { state: "PENDING" } });
});
