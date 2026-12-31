import assert from "node:assert/strict";
import { test } from "bun:test";
import { createGitHubClient } from "@dev-loops/gh-wire";

import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../../../test/_github-fake.mjs";
import { listIssueComments, listRestPrReviews, readIssueCommentRows, readPrGateFacts, readReviewThreads, viewPr } from "../src/github/pr-reads.mts";
import { readReviewRequests } from "../src/github/ci-reads.mts";
import { fetchGithubReviewThreadsPayload } from "../../../scripts/github/capture-review-threads.mts";
import { fetchAllReviewThreadsWithSkips } from "../../../scripts/github/_review-threads-read.mts";
import { parseReviewThreads } from "../src/github/review-threads.mts";

const TARGET = { repo: "o/r", pr: 1 };
const payload = (nodes, pageInfo = { hasNextPage: false }) => ({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo } } } } });
// Each read makes its own client, which sends to a marked `globalThis.fetch`; the test preload restores the real one.
const fakeGlobalGitHub = (routes) => {
  const { fetch } = fakeGitHubFetch(routes);
  globalThis.fetch = Object.assign(fetch, { [Symbol.for("dev-loops.fake-github")]: true });
};

const view = async (fields, graphql) => {
  const github = fakeGitHubFetch({ "POST /graphql": graphql });
  const client = await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1 });
  return (await viewPr({ ...TARGET, fields }, { env: FAKE_GITHUB_ENV, client })).pr;
};
const pullAnswer = (pullRequest) => ({ data: { repository: { pullRequest } } });
const rollupPage = (nodes, endCursor = null, headRefOid = "abc") => pullAnswer({
  headRefOid,
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } }] },
});
const run1 = { __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: null, startedAt: "s", completedAt: null, detailsUrl: "u", checkSuite: { workflowRun: null } };
const status2 = { __typename: "StatusContext", context: "gate", state: "SUCCESS", targetUrl: null, createdAt: "c" };
const twoPages = (secondHead) => (_url, { variables }) => (variables.after === null ? rollupPage([run1], "next") : rollupPage([status2], null, secondHead));

test("readIssueCommentRows and readReviewRequests follow the next link of a short page, and a row without a trust field is kept", async () => {
  const linked = (first, second) => (url) => (url.searchParams.get("page") === "2"
    ? second
    : new Response(JSON.stringify(first), { headers: { "content-type": "application/json", link: `<https://api.github.com${url.pathname}?page=2>; rel="next"` } }));
  const requested = (login) => ({ event: "review_requested", requested_reviewer: { login }, created_at: "c" });
  fakeGlobalGitHub({
    "GET /repos/o/r/issues/1/comments": linked([{ id: 1 }], [{ id: 2 }]),
    "GET /repos/o/r/issues/1/timeline": linked([requested("a")], [requested("b")]),
  });
  assert.deepEqual(await readIssueCommentRows(TARGET, { env: FAKE_GITHUB_ENV }), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual((await readReviewRequests(TARGET, { env: FAKE_GITHUB_ENV })).map((row) => row.login), ["a", "b"]);
});

test("readPrGateFacts reads all facts of one head, a second page of files and refuses a head that moved between pages", async () => {
  const connection = (nodes, endCursor = null) => ({ pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes });
  const facts = {
    number: 1, state: "OPEN", isDraft: false, headRefOid: "abc", baseRefName: "main", mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN", body: "b", title: "t", closingIssuesReferences: connection([]), reviews: connection([]),
    files: connection([{ path: "a" }], "next"), commits: { nodes: [] },
  };
  const read = (secondHead) => {
    fakeGlobalGitHub({ "POST /graphql": (_url, { variables }) => pullAnswer(variables.after === null ? facts : { headRefOid: secondHead, files: connection([{ path: "b" }]) }) });
    return readPrGateFacts(TARGET, { env: FAKE_GITHUB_ENV });
  };
  const result = await read("abc");
  assert.deepEqual([result.headRefOid, result.files.map((file) => file.path), result.statusCheckRollup, result.reviews], ["abc", ["a", "b"], [], []]);
  await assert.rejects(read("def"), /head of pull request #1 moved during the read/u);
  delete facts.mergeStateStatus;
  await assert.rejects(read("abc"), /no field mergeStateStatus/u);
});

test("readPrGateFacts with named fields returns those only and declares a cursor only for a paged field", async () => {
  const queries = [];
  fakeGlobalGitHub({ "POST /graphql": (_url, { query }) => (queries.push(query), pullAnswer({ headRefOid: "abc", title: "t" })) });
  assert.deepEqual(await readPrGateFacts({ ...TARGET, fields: ["title"] }, { env: FAKE_GITHUB_ENV }), { title: "t" });
  assert.equal(queries[0].includes("$after"), false);
});

test("viewPr reads a second page of the checks in the shape of gh, and refuses a head that moved between pages", async () => {
  assert.deepEqual(await view("headRefOid,statusCheckRollup", twoPages("abc")), {
    headRefOid: "abc",
    statusCheckRollup: [
      { __typename: "CheckRun", completedAt: "0001-01-01T00:00:00Z", conclusion: "", detailsUrl: "u", name: "ci", startedAt: "s", status: "COMPLETED", workflowName: "" },
      { __typename: "StatusContext", context: "gate", startedAt: "c", state: "SUCCESS", targetUrl: "" },
    ],
  });
  await assert.rejects(view("statusCheckRollup", twoPages("def")), /head of pull request #1 moved/u);
});

test("viewPr refuses a head that moved between the checks and the other fields", async () => {
  const graphql = (head) => (_url, { query }) => (query.startsWith("query PullRequestView(") ? pullAnswer({ headRefOid: head, body: "b" }) : rollupPage([]));
  assert.deepEqual(await view("body,statusCheckRollup", graphql("abc")), { body: "b", statusCheckRollup: [] });
  await assert.rejects(view("body,statusCheckRollup", graphql("def")), /head of pull request #1 moved/u);
});

test("viewPr rejects when its signal aborts during a read that never answers", async () => {
  const client = { graphql: () => new Promise(() => {}) };
  await assert.rejects(viewPr({ ...TARGET, fields: "body" }, { client, signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
});

test("viewPr refuses a missing field, a refused permission and a cut list of closing issues", async () => {
  await assert.rejects(view("body", () => pullAnswer({})), /no field body/u);
  await assert.rejects(view("statusCheckRollup", () => rollupPage([{ __typename: "CheckRun", name: "ci" }])), /no field completedAt/u);
  await assert.rejects(view("body", () => githubAnswer({ message: "Resource not accessible" }, 403)), /Resource not accessible/u);
  await assert.rejects(view("body", () => ({ data: { repository: { pullRequest: { body: "b" } } }, errors: [{ message: "Resource not accessible" }] })), /Resource not accessible/u);
  const cut = () => pullAnswer({ closingIssuesReferences: { pageInfo: { hasNextPage: true }, nodes: [] } });
  await assert.rejects(view("closingIssuesReferences", cut), /more than 100 issues.*Remove closing references.*run the command again/u);
});

test("readReviewThreads returns an untrusted author's text, and both thread readers' filters drop it", async () => {
  const thread = {
    id: "T1",
    isResolved: false,
    comments: {
      pageInfo: { hasNextPage: true },
      nodes: [{ databaseId: 1, body: "stranger text", authorAssociation: "NONE", viewerDidAuthor: false, author: { login: "stranger", __typename: "User" } }],
    },
  };
  fakeGlobalGitHub({ "POST /graphql": payload([thread]) });
  assert.deepEqual(await readReviewThreads(TARGET, { query: "q", maxPages: 1, env: {} }), [thread]);

  const listed = await fetchAllReviewThreadsWithSkips(TARGET, { env: {} });
  const parsed = parseReviewThreads(await fetchGithubReviewThreadsPayload(TARGET, { env: {} }));
  for (const result of [listed, parsed]) assert.equal(JSON.stringify(result).includes("stranger text"), false);
});

const node = (id, over = {}) => ({ id, isResolved: false, comments: { pageInfo: { hasNextPage: false }, nodes: [] }, ...over });

test("readReviewThreads reads a second page and refuses a missing field, a cut list and a refused permission", async () => {
  const read = (graphql) => {
    fakeGlobalGitHub({ "POST /graphql": graphql });
    return readReviewThreads(TARGET, { query: "q", maxPages: 3, env: {} });
  };
  const two = (_url, { variables }) => (variables.after === null ? payload([node("T1")], { hasNextPage: true, endCursor: "c1" }) : payload([node("T2")]));
  assert.deepEqual((await read(two)).map((thread) => thread.id), ["T1", "T2"]);
  await assert.rejects(read(payload([node("T1", { isResolved: undefined })])), /no field isResolved/u);
  await assert.rejects(read(payload([node("T1", { comments: { pageInfo: { hasNextPage: false } } })])), /no field nodes/u);
  const noAssociation = { pageInfo: { hasNextPage: false }, nodes: [{ author: null, body: "b" }] };
  await assert.rejects(read(payload([node("T1", { comments: noAssociation })])), /no field authorAssociation/u);
  // A deleted author is null and stays valid. Any other author holds what the trust filter reads.
  const withComment = (over) => payload([node("T1", { comments: { pageInfo: { hasNextPage: false }, nodes: [{ author: { login: "u", __typename: "User" }, authorAssociation: "NONE", body: "b", viewerDidAuthor: false, ...over }] } })]);
  assert.equal((await read(withComment({ author: null }))).length, 1);
  await assert.rejects(read(withComment({ viewerDidAuthor: undefined })), /no field viewerDidAuthor/u);
  await assert.rejects(read(withComment({ author: { __typename: "Bot" } })), /no field login/u);
  await assert.rejects(read(withComment({ author: { login: "u" } })), /no field __typename/u);
  await assert.rejects(read(withComment({ author: { login: "u", __typename: null } })), /__typename .* not a string/u);
  await assert.rejects(read(payload([node("T1")], {})), /hasNextPage is missing/u);
  await assert.rejects(read(() => githubAnswer({ message: "Resource not accessible" }, 403)), /Resource not accessible/u);
});

test("the issue comment and review reads follow the next page and refuse a missing field and a refused permission", async () => {
  const row = { user: { login: "u", type: "User" }, author_association: "OWNER", state: "COMMENTED", body: "b" };
  for (const [read, path] of [[listIssueComments, "/repos/o/r/issues/1/comments"], [listRestPrReviews, "/repos/o/r/pulls/1/reviews"]]) {
    const run = async (route) => {
      const { fetch } = fakeGitHubFetch({ [`GET ${path}`]: route });
      return read(TARGET, { env: FAKE_GITHUB_ENV, client: await createGitHubClient({ env: FAKE_GITHUB_ENV, fetch, retryBaseMs: 1 }) });
    };
    const next = { link: `<https://api.github.com${path}?page=2>; rel="next"`, "content-type": "application/json" };
    const two = (url) => (url.searchParams.has("page") ? [{ ...row, body: "2" }] : new Response(JSON.stringify([row]), { headers: next }));
    assert.deepEqual((await run(two)).map((entry) => entry.body), ["b", "2"]);
    await assert.rejects(run([{ ...row, author_association: undefined }]), /no field author_association/u);
    await assert.rejects(run({ message: "nothing" }), /not a list/u);
    await assert.rejects(run(() => githubAnswer({ message: "Resource not accessible" }, 403)), /Resource not accessible/u);
    assert.equal((await run([{ ...row, user: null }])).length, 1);
    await assert.rejects(run([{ ...row, user: { type: "User" } }]), /no field login/u);
    await assert.rejects(run([{ ...row, user: { login: "u" } }]), /no field type/u);
    await assert.rejects(run([{ ...row, user: { login: "u", type: null } }]), /type .* not a string/u);
    // None of these is an empty or a shorter list.
    const conflict = () => githubAnswer({ message: "Conflict" }, 409);
    await assert.rejects(run(conflict), /Conflict/u);
    await assert.rejects(run((url) => (url.searchParams.has("page") ? conflict() : new Response(JSON.stringify([row]), { headers: next }))), /Conflict/u);
    await assert.rejects(run(() => new Response(null, { status: 204 })), /not a list/u);
    await assert.rejects(run(() => githubAnswer("null")), /not a list/u);
    await assert.rejects(run(() => new Response(JSON.stringify([row]), { headers: next })), /repeated/u);
  }
});

test("viewPr reads every page of the comments and reviews in the shape of gh, and refuses a missing field", async () => {
  const comment = (body, over = {}) => ({ id: body, author: null, authorAssociation: "NONE", body, isMinimized: true, minimizedReason: null, reactionGroups: [{ content: "EYES", users: { totalCount: 0 } }], state: "APPROVED", commit: { oid: "abc" }, ...over });
  const graphql = (_url, { query, variables }) => {
    const name = query.includes("reviews(") ? "reviews" : "comments";
    const first = variables.after === null;
    return pullAnswer({ [name]: { pageInfo: { hasNextPage: first, endCursor: first ? "c1" : null }, nodes: [comment(`${name}-${first ? 1 : 2}`)] } });
  };
  const result = await view("comments,reviews", graphql);
  assert.deepEqual(result.comments.map((entry) => entry.body), ["comments-1", "comments-2"]);
  assert.deepEqual(result.reviews.map((entry) => entry.body), ["reviews-1", "reviews-2"]);
  assert.deepEqual([result.comments[0].author, result.comments[0].minimizedReason, result.comments[0].reactionGroups], [{ login: "" }, "", []]);
  const page = (entry) => () => pullAnswer({ comments: { pageInfo: { hasNextPage: false }, nodes: [entry] } });
  for (const name of ["author", "authorAssociation", "body", "isMinimized"]) {
    await assert.rejects(view("comments", page(comment("b", { [name]: undefined }))), new RegExp(`no field ${name}`, "u"));
  }
  await assert.rejects(view("reviews", () => pullAnswer({ reviews: { pageInfo: { hasNextPage: false }, nodes: [comment("r", { state: undefined })] } })), /no field state/u);
  await assert.rejects(view("comments", page(comment("b", { author: {} }))), /no field login/u);
  // As `gh` prints a review without a commit and a row without reaction groups.
  const [review] = (await view("reviews", () => pullAnswer({ reviews: { pageInfo: { hasNextPage: false }, nodes: [comment("r", { commit: null, reactionGroups: null })] } }))).reviews;
  assert.deepEqual([review.commit, review.reactionGroups], [{ oid: "" }, []]);
});
