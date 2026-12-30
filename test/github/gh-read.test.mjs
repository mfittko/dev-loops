import assert from "node:assert/strict";
import { test } from "bun:test";

import { runCli as entry } from "../../scripts/github/gh-read.mts";
import { FAKE_GITHUB_ENV, fakeGitHubFetch, githubAnswer } from "../_github-fake.mjs";
import { captureStream } from "../_helpers.mjs";

// The exit code of one run of the command; process.exitCode is restored.
const runCli = async (argv, io) => { await entry(argv, io); const code = process.exitCode; process.exitCode = 0; return code; };

const R = ["--repo", "o/n"];
const AT = "2026-01-01T00:00:00Z";
const LATER = "2026-01-02T00:00:00Z";

async function cli(argv, routes = {}) {
  const github = fakeGitHubFetch(routes);
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(argv, { env: FAKE_GITHUB_ENV, fetch: github.fetch, retryBaseMs: 1, stdout, stderr });
  const json = (text) => (text.trim() ? JSON.parse(text) : undefined);
  return { code, requests: github.requests, out: stdout.get(), err: stderr.get(), body: () => json(stdout.get()), error: () => json(stderr.get()) };
}

const ok = async (argv, routes) => {
  const r = await cli(argv, routes);
  assert.equal(r.code, 0, r.err);
  return r;
};

const RUN = {
  id: 5, name: "CI", display_title: "t", head_branch: "b", head_sha: "abc", status: "queued", conclusion: null,
  event: "push", run_attempt: 2, created_at: AT, updated_at: LATER, run_started_at: AT, html_url: "u", workflow_id: 9,
};
const RUN_ROW = {
  attempt: 2, conclusion: "", createdAt: AT, databaseId: 5, displayTitle: "t", event: "push", headBranch: "b",
  headSha: "abc", name: "CI", status: "queued", updatedAt: LATER, url: "u", workflowName: "CI flow",
};
const WORKFLOWS = { total_count: 1, workflows: [{ id: 9, name: "CI flow", path: ".github/workflows/ci.yml", state: "active" }] };
const JOB = {
  id: 1, name: "j", status: "completed", conclusion: "success", started_at: AT, completed_at: null, html_url: "j",
  steps: [{ name: "s", status: "completed", conclusion: "success", number: 1, started_at: AT, completed_at: LATER }],
};
const PR = { number: 7, title: "t", state: "OPEN", isDraft: false, headRefName: "b", url: "u" };
const PULLS = { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [PR] } } } };

// [argv after the op, route, its answer, the request with its query]
const OPS = {
  "pr-list": [[], "POST /graphql", PULLS, "POST /graphql"],
  "pr-diff": [["--pr", "7"], "GET /repos/o/n/pulls/7", githubAnswer("diff --git a b\n", 200, "text/plain")],
  "pr-commits": [["--pr", "7"], "GET /repos/o/n/pulls/7/commits", [], "?per_page=100&page=1"],
  comments: [["--issue", "7"], "GET /repos/o/n/issues/7/comments", [], "?per_page=100&page=1"],
  comment: [["--comment-id", "99"], "GET /repos/o/n/issues/comments/99", {}],
  timeline: [["--issue", "7"], "GET /repos/o/n/issues/7/timeline", [], "?per_page=100&page=1"],
  runs: [[], "GET /repos/o/n/actions/runs", { workflow_runs: [RUN] }, "?per_page=100&page=1"],
  run: [["--run", "5"], "GET /repos/o/n/actions/runs/5", RUN],
  "run-jobs": [["--run", "5"], "GET /repos/o/n/actions/runs/5/jobs", { jobs: [] }, "?per_page=100&page=1"],
  "search-issues": [["--query", "-label:bug"], "GET /search/issues", { items: [] }, `?q=${encodeURIComponent("( -label:bug ) repo:o/n type:issue")}&advanced_search=true&per_page=100&page=1`],
  milestones: [["--state", "all"], "GET /repos/o/n/milestones", [], "?per_page=100&page=1&state=all"],
  labels: [[], "GET /repos/o/n/labels", [], "?per_page=100&page=1"],
  release: [["--tag", "rel/v1"], "GET /repos/o/n/releases/tags/rel%2Fv1", {}],
  repo: [[], "GET /repos/o/n", {}],
  collaborators: [[], "GET /repos/o/n/collaborators", [], "?per_page=100&page=1"],
  "branch-protection": [["--branch", "release/1.0"], "GET /repos/o/n/branches/release%2F1.0/protection", {}],
  rulesets: [[], "GET /repos/o/n/rulesets", [], "?per_page=100&page=1"],
  viewer: [[], "GET /user", {}],
  "rate-limit": [[], "GET /rate_limit", {}],
};
// The workflow names and jobs that the run reads also need.
const EXTRA = {
  "GET /repos/o/n/actions/workflows": WORKFLOWS,
  "GET /repos/o/n/actions/runs/5/jobs": { total_count: 1, jobs: [JOB] },
};

test("there are exactly 19 ops in the closed allowlist", async () => {
  assert.equal(Object.keys(OPS).length, 19);
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  const listed = help.out.split("Ops:\n")[1].split("\n\n")[0].split("\n").filter((l) => /^ {2}\S/u.test(l)).map((l) => l.trim().split(" ")[0]);
  assert.deepEqual(listed, Object.keys(OPS));
  assert.equal((await cli(["-h"])).out, help.out);
});

for (const [op, [flags, route, answer, request = ""]] of Object.entries(OPS)) {
  test(`${op}: fixed request and success envelope`, async () => {
    const r = await ok([op, ...R, ...flags], { ...EXTRA, [route]: answer });
    const sent = route === "POST /graphql" ? request : `${route}${request}`;
    assert.ok(r.requests.includes(sent), r.requests.join("\n"));
    assert.deepEqual(Object.keys(r.body()), ["ok", "op", "repo", "result", "truncated"]);
    assert.equal(r.body().repo, "o/n");
    assert.equal(r.body().truncated, false);
  });
}

test("runs and run map the REST answer to the field names of gh, and --workflow takes a name or a file", async () => {
  const run = await ok(["run", ...R, "--run", "5"], { ...EXTRA, "GET /repos/o/n/actions/runs/5": RUN });
  assert.deepEqual(run.body().result, {
    ...RUN_ROW,
    jobs: [{
      completedAt: "0001-01-01T00:00:00Z", conclusion: "success", databaseId: 1, name: "j", startedAt: AT, status: "completed",
      steps: [{ completedAt: LATER, conclusion: "success", name: "s", number: 1, startedAt: AT, status: "completed" }], url: "j",
    }],
    startedAt: AT,
  });
  for (const [workflow, id] of [["ci flow", "9"], ["ci.yml", "ci.yml"]]) {
    const r = await ok(["runs", ...R, "--workflow", workflow, "--branch", "a/b", "--commit", "abcdef1"], {
      ...EXTRA, [`GET /repos/o/n/actions/workflows/${id}/runs`]: { workflow_runs: [RUN] },
    });
    assert.deepEqual(r.body().result, [RUN_ROW]);
    assert.ok(r.requests.some((line) => line.includes("branch=a%2Fb&head_sha=abcdef1")), r.requests.join("\n"));
  }
  const unknown = await cli(["runs", ...R, "--workflow", "nope"], EXTRA);
  assert.match(unknown.error().error, /workflows named nope/);
});

test("--workflow with a name of two active workflows is refused and names the files", async () => {
  const workflow = (id, file, state = "active") => ({ id, name: "CI", path: `.github/workflows/${file}`, state });
  const r = await cli(["runs", ...R, "--workflow", "ci"], {
    "GET /repos/o/n/actions/workflows": { workflows: [workflow(1, "a.yml"), workflow(2, "b.yml"), workflow(3, "old.yml", "disabled_manually")] },
  });
  assert.match(r.error().error, /More than one workflow is named ci: a\.yml b\.yml\./);
});

test("null fields of a run read as gh prints them, and a null list is refused by its field name", async () => {
  const run = await ok(["run", ...R, "--run", "5"], {
    ...EXTRA,
    "GET /repos/o/n/actions/runs/5": { ...RUN, name: null, head_branch: null },
    "GET /repos/o/n/actions/runs/5/jobs": { jobs: [{ ...JOB, steps: null }] },
  });
  assert.deepEqual([run.body().result.name, run.body().result.headBranch, run.body().result.jobs[0].steps], ["", "", []]);
  const listed = await cli(["runs", ...R], { ...EXTRA, "GET /repos/o/n/actions/runs": { workflow_runs: null } });
  assert.match(listed.error().error, /field workflow_runs .* is not a list/);
  const { event, ...partial } = RUN;
  const missing = await cli(["runs", ...R], { ...EXTRA, "GET /repos/o/n/actions/runs": { workflow_runs: [partial] } });
  assert.match(missing.error().error, /has no field event/);
});

test("pr-list filters and returns the named fields", async () => {
  const queries = [];
  const page = (key, nodes) => (url, sent) => {
    queries.push(sent.variables);
    return { data: key === "search" ? { search: { pageInfo: { hasNextPage: false }, nodes } } : { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes } } } };
  };
  const listed = await ok(["pr-list", ...R, "--state", "closed", "--head", "a/b", "--base", "main", "--json", "title,number,author"], {
    "POST /graphql": page("repository", [{ number: 7, title: "t", author: { __typename: "Bot", login: "dependabot" } }]),
  });
  assert.deepEqual(listed.body().result, [{ author: { is_bot: true, login: "app/dependabot" }, number: 7, title: "t" }]);
  await ok(["pr-list", ...R, "--state", "merged", "--search", "fix it"], { "POST /graphql": page("search", [PR]) });
  assert.deepEqual(queries[0].states, ["CLOSED", "MERGED"]);
  assert.deepEqual([queries[0].head, queries[0].base], ["a/b", "main"]);
  assert.equal(queries[1].q, "( fix it ) repo:o/n is:merged type:pr");
});

test("pr-list --search groups the terms and adds state:open only when they name no state", async () => {
  let q;
  const routes = { "POST /graphql": (url, sent) => { q = sent.variables.q; return { data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } }; } };
  for (const [search, state] of [
    ["a OR b", " state:open"], ["-is:merged", " state:open"], ['label:"is:closed"', " state:open"],
    ["is:closed", ""], ["x is:merged", ""], ["is:open", ""], ["state:closed", ""],
  ]) {
    await ok(["pr-list", ...R, `--search=${search}`], routes);
    assert.equal(q, `( ${search} ) repo:o/n${state} type:pr`);
  }
  for (const [op, flag] of [["pr-list", "--search"], ["search-issues", "--query"]]) {
    const r = await cli([op, ...R, `${flag}=x) OR (is:issue`]);
    assert.match(r.error().error, /has no partner/);
    assert.deepEqual(r.requests, []);
  }
  assert.match((await cli(["pr-list", ...R, '--search=x "y'])).error().error, /has no partner/);
});

test("pr-list asks for the second page with the cursor and refuses a missing or repeated one", async () => {
  const sent = [];
  const pages = (cursors) => ({
    "POST /graphql": (url, { variables }) => {
      sent.push([variables.after, variables.first]);
      const endCursor = cursors[sent.length - 1];
      return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: true, endCursor }, nodes: Array(variables.first).fill(PR) } } } };
    },
  });
  const listed = await ok(["pr-list", ...R, "--limit", "150"], pages(["c1", "c2"]));
  assert.deepEqual(sent, [[null, 100], ["c1", 51]]);
  assert.equal(listed.body().result.length, 150);
  for (const cursors of [[null], ["c1", "c1"], ["c1", "c2", "c1"]]) {
    sent.length = 0;
    const r = await cli(["pr-list", ...R, "--limit", "400"], pages(cursors));
    assert.match(r.error().error, /without a new cursor/);
    assert.equal(sent.length, cursors.length);
  }
});

test("pr-list maps authors and owners as gh does", async () => {
  const fields = ["--json", "author,headRepositoryOwner,mergedBy"];
  const user = { id: "U", login: "u", name: null };
  const listed = await ok(["pr-list", ...R, ...fields], {
    "POST /graphql": { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [
      { author: null, headRepositoryOwner: null, mergedBy: null },
      { author: { login: "org" }, headRepositoryOwner: { id: "O", login: "org" }, mergedBy: user },
      { author: user, headRepositoryOwner: { id: "U", login: "u", name: "" }, mergedBy: null },
    ] } } } },
  });
  const person = { id: "U", is_bot: false, login: "u", name: "" };
  assert.deepEqual(listed.body().result, [
    { author: { is_bot: true, login: "app/" }, headRepositoryOwner: { login: "" }, mergedBy: null },
    { author: { is_bot: true, login: "app/org" }, headRepositoryOwner: { id: "O", login: "org" }, mergedBy: person },
    { author: person, headRepositoryOwner: { id: "U", login: "u" }, mergedBy: null },
  ]);
});

test("pr-list prints an empty text where GitHub has no name or description", async () => {
  const node = { assignees: { nodes: [{ login: "a", name: null }] }, labels: { nodes: [{ name: "l", description: null }] }, milestone: { number: 1, description: null, dueOn: null } };
  const listed = await ok(["pr-list", ...R, "--json", "assignees,labels,milestone"], {
    "POST /graphql": { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [node] } } } },
  });
  assert.deepEqual(listed.body().result, [{ assignees: [{ login: "a", name: "" }], labels: [{ name: "l", description: "" }], milestone: { number: 1, description: "", dueOn: null } }]);
});

test("pr-list refuses an unknown field, an answer without a selected field and a refused permission", async () => {
  const unknown = await cli(["pr-list", ...R, "--json", "number,comments"]);
  assert.match(unknown.error().error, /Unknown pull request field: comments\. Available fields: .*number/);
  assert.deepEqual(unknown.requests, []);
  const missing = await cli(["pr-list", ...R], { "POST /graphql": { data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 7 }] } } } } });
  assert.match(missing.error().error, /has no field headRefName/);
  const denied = await cli(["pr-list", ...R], { "POST /graphql": { data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] } });
  assert.equal(denied.code, 1);
  assert.match(denied.error().error, /Resource not accessible/);
});

const terms = async (query) => {
  const r = await ok(["search-issues", ...R, `--query=${query}`], { "GET /search/issues": { items: [] } });
  return new URL(r.requests[0].split(" ")[1], "http://x").searchParams.get("q").replace(/^\( (.*) \) repo:o\/n type:issue$/u, "$1");
};

test("search-issues sends each word and qualifier and quotes a phrase after its qualifier", async () => {
  assert.equal(await terms("  flaky  test is:open -label:bug "), "flaky test is:open -label:bug");
  assert.equal(await terms('label:"good first issue" "exact phrase" x'), 'label:"good first issue" "exact phrase" x');
  assert.equal(await terms("c++ OR (a+b)"), "c++ OR (a+b)");
  for (const query of ['(label:"good first issue" OR label:bug)', '(a OR "b c")']) assert.equal(await terms(query), query);
});

test("search-issues replaces colons in a whole-quoted phrase so it is not read as a qualifier", async () => {
  assert.equal(await terms('"TypeError: x" "is:open" ":" y'), '"TypeError  x" "is open" y');
});

test("search-issues keeps a value that looks like a flag and maps each row", async () => {
  assert.equal(await terms("--text"), "--text");
  const item = {
    number: 3, title: "t", state: "open", html_url: "u", created_at: AT, updated_at: LATER, closed_at: null,
    labels: [{ node_id: "L", name: "bug", color: "f00", description: null }],
    user: { node_id: "U", login: "me", type: "User", html_url: "h" },
  };
  const r = await ok(["search-issues", ...R, "--query", "x"], { "GET /search/issues": { items: [item] } });
  assert.deepEqual(r.body().result, [{
    author: { id: "U", is_bot: false, login: "me", type: "User", url: "h" },
    closedAt: "0001-01-01T00:00:00Z", createdAt: AT, labels: [{ color: "f00", description: "", id: "L", name: "bug" }],
    number: 3, state: "open", title: "t", updatedAt: LATER, url: "u",
  }]);
  const others = await ok(["search-issues", ...R, "--query", "x"], {
    "GET /search/issues": { items: [{ ...item, user: { node_id: "B", login: "r[bot]", type: "Bot", html_url: "h" } }, { ...item, user: null }] },
  });
  assert.deepEqual(others.body().result.map((row) => row.author), [
    { id: "B", is_bot: false, login: "r[bot]", type: "Bot", url: "h" },
    { id: "", is_bot: true, login: "app/", type: "", url: "" },
  ]);
  const partial = await cli(["search-issues", ...R, "--query", "x"], { "GET /search/issues": { items: [], incomplete_results: true } });
  assert.equal(partial.code, 1);
  assert.match(partial.error().error, /incomplete search result\. Run the command again, or narrow the search\./);
});

test("a missing flag value does not consume the next flag", async () => {
  for (const [argv, name] of [
    [["pr-list", "--search", "--silent"], "--search"],
    [["search-issues", "--query", "--silent"], "--query"],
    [["runs", "--workflow", "--silent"], "--workflow"],
  ]) assert.match((await refused([...argv, ...R])).error, new RegExp(`Missing value for ${name}`));
});

test("temp_clone_token is dropped at any depth, keeping null", async () => {
  const repo = await ok(["repo", ...R], { "GET /repos/o/n": { temp_clone_token: "secret", parent: { full_name: "p/n", temp_clone_token: "secret" }, source: null } });
  assert.deepEqual(repo.body().result, { parent: { full_name: "p/n" }, source: null });
  const row = { source: { issue: { repository: { full_name: "p/n", temp_clone_token: "secret" } } } };
  const timeline = await ok(["timeline", ...R, "--issue", "7"], { "GET /repos/o/n/issues/7/timeline": [row] });
  assert.deepEqual(timeline.body().result, [{ source: { issue: { repository: { full_name: "p/n" } } } }]);
});

test("pr-diff returns text, and --name-only returns the file names of every page", async () => {
  const full = await ok(["pr-diff", ...R, "--pr", "7"], { "GET /repos/o/n/pulls/7": githubAnswer("diff --git a b\n", 200, "text/plain") });
  assert.deepEqual(full.body().result, { diff: "diff --git a b\n" });
  const names = await ok(["pr-diff", ...R, "--pr", "7", "--name-only"], {
    "GET /repos/o/n/pulls/7/files": (url) => Array.from({ length: url.searchParams.get("page") === "1" ? 100 : 1 }, (_, i) => ({ filename: `${url.searchParams.get("page")}-${i}` })),
  });
  assert.equal(names.body().result.length, 101);
  assert.equal(names.body().result[100], "2-0");
  assert.equal(names.body().truncated, false);
  const capped = await ok(["pr-diff", ...R, "--pr", "7", "--name-only"], {
    "GET /repos/o/n/pulls/7/files": (url) => Array.from({ length: Number(url.searchParams.get("page")) <= 30 ? 100 : 0 }, () => ({ filename: "f" })),
  });
  assert.deepEqual([capped.body().result.length, capped.body().truncated], [3000, true]);
});

test("a read without a login names gh auth login", async () => {
  const stderr = captureStream();
  const code = await runCli(["repo", ...R], { env: { PATH: "/nonexistent" }, stdout: captureStream(), stderr });
  assert.equal(code, 1);
  assert.match(stderr.get(), /gh auth login/);
});

test("a lost connection reports no HTTP status", async () => {
  const r = await cli(["repo", ...R], { "GET /repos/o/n": () => { throw new TypeError("fetch failed"); } });
  assert.equal(r.code, 1);
  assert.match(r.error().error, /fetch failed/);
  assert.equal(r.requests.length, 4, "a read is repeated three times");
  assert.doesNotMatch(r.error().error, /HTTP/);
});

test("a GitHub failure exits 1 with the status", async () => {
  for (const argv of [["repo", ...R], ["pr-diff", ...R, "--pr", "7"]]) {
    const r = await cli([...argv, "--silent"], {
      "GET /repos/o/n": githubAnswer({ message: "boom" }, 403),
      "GET /repos/o/n/pulls/7": githubAnswer({ message: "boom" }, 403),
    });
    assert.equal(r.code, 1);
    assert.match(r.error().error, /HTTP 403.*boom/);
  }
});

const paged = (total, key) => (url) => {
  const page = Number(url.searchParams.get("page"));
  const rows = Array.from({ length: Math.max(0, Math.min(100, total - (page - 1) * 100)) }, (_, i) => ({ id: (page - 1) * 100 + i }));
  return key ? { [key]: rows } : rows;
};

test("REST paging stops once it holds more than --limit rows", async () => {
  const r = await ok(["comments", ...R, "--issue", "1", "--limit", "150"], { "GET /repos/o/n/issues/1/comments": paged(300) });
  assert.equal(r.requests.length, 2);
  assert.match(r.requests[1], /page=2$/);
  assert.equal(r.body().result.length, 150);
  assert.equal(r.body().result[149].id, 149);
  assert.equal(r.body().truncated, true);
});

test("REST paging default limit is 100 and a short last page is not truncated", async () => {
  const capped = await ok(["labels", ...R], { "GET /repos/o/n/labels": paged(200) });
  assert.equal(capped.body().result.length, 100);
  assert.equal(capped.body().truncated, true);
  const short = await ok(["labels", ...R, "--limit", "500"], { "GET /repos/o/n/labels": paged(105) });
  assert.equal(short.body().result.length, 105);
  assert.equal(short.body().truncated, false);
});

test("run-jobs pages over the jobs key", async () => {
  const r = await ok(["run-jobs", ...R, "--run", "5"], { "GET /repos/o/n/actions/runs/5/jobs": paged(101, "jobs") });
  assert.equal(r.requests.length, 2);
  assert.equal(r.body().truncated, true);
});

test("a list above --limit is cut and marked truncated", async () => {
  const runs = await ok(["runs", ...R, "--limit", "2"], { ...EXTRA, "GET /repos/o/n/actions/runs": { workflow_runs: [RUN, RUN, RUN] } });
  const issues = await ok(["search-issues", ...R, "--query", "x", "--limit", "2"], {
    "GET /search/issues": { items: Array.from({ length: 3 }, () => ({ number: 1, title: "", state: "open", html_url: "", created_at: AT, updated_at: AT, closed_at: AT, labels: [], user: null })) },
  });
  let first;
  const pulls = await ok(["pr-list", ...R, "--limit", "2"], {
    "POST /graphql": (url, sent) => {
      first = sent.variables.first;
      return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [PR, PR, PR] } } } };
    },
  });
  assert.equal(first, 3);
  for (const r of [runs, issues, pulls]) assert.deepEqual([r.body().result.length, r.body().truncated], [2, true]);
});

test("collaborators returns every row across pages with the three fields", async () => {
  const row = (i) => ({ login: `u${i}`, role_name: "write", permissions: { push: true }, id: i });
  const r = await ok(["collaborators", ...R, "--affiliation", "direct", "--limit", "500"], {
    "GET /repos/o/n/collaborators": (url) => (url.searchParams.get("page") === "1" ? Array.from({ length: 100 }, (_, i) => row(i)) : [row(100)]),
  });
  assert.match(r.requests[0], /affiliation=direct/);
  assert.equal(r.body().result.length, 101);
  assert.deepEqual(r.body().result[100], { login: "u100", role_name: "write", permissions: { push: true } });
});

test("branch-protection: 404 is result null, 403 fails", async () => {
  const route = "GET /repos/o/n/branches/main/protection";
  const none = await ok(["branch-protection", ...R, "--branch", "main"], { [route]: githubAnswer({ message: "Branch not protected" }, 404) });
  assert.deepEqual(none.body(), { ok: true, op: "branch-protection", repo: "o/n", result: null, truncated: false });
  const denied = await cli(["branch-protection", ...R, "--branch", "main"], { [route]: githubAnswer({ message: "Forbidden" }, 403) });
  assert.equal(denied.code, 1);
});

test("rulesets --ruleset reads one ruleset", async () => {
  const r = await ok(["rulesets", ...R, "--ruleset", "3"], { "GET /repos/o/n/rulesets/3": { id: 3 } });
  assert.deepEqual(r.body().result, { id: 3 });
});

test("viewer and rate-limit report repo null without --repo", async () => {
  for (const [op, route] of [["viewer", "GET /user"], ["rate-limit", "GET /rate_limit"]]) {
    const r = await ok([op], { [route]: { login: "me" } });
    assert.equal(r.body().repo, null);
  }
});

test("--jq, --silent and --fields work; an invalid --jq exits 2", async () => {
  const user = { "GET /user": { login: "me" } };
  assert.equal((await cli(["viewer", "--jq", ".result.login"], user)).out, "me\n");
  const silent = await cli(["viewer", "--silent"], user);
  assert.deepEqual([silent.code, silent.out], [0, ""]);
  assert.equal((await cli(["viewer", "-s", "--jq", ".truncated"], user)).code, 1);
  assert.equal((await cli(["viewer", "--fields", "op,truncated"], user)).out, "viewer\tfalse\n");
  assert.equal((await cli(["viewer", "--jq", "nope("], user)).code, 2);
});

async function refused(argv) {
  const r = await cli(argv);
  assert.equal(r.code, 1, `${argv.join(" ")} must exit 1`);
  assert.deepEqual(r.requests, [], `${argv.join(" ")} must not call GitHub`);
  assert.equal(r.error().ok, false);
  assert.equal(r.error().hint, "run with --help for usage");
  return r.error();
}

test("unknown op, api op, extra positional and missing inputs are refused", async () => {
  for (const argv of [
    [],
    ["nope", ...R],
    ["api", "repos/o/n", ...R],
    ["toString", ...R],
    ["repo", "extra", ...R],
    ["repo"],
    ["repo", "--repo", "o"],
    ["repo", "--repo", "o/n?x=1"],
    ["repo", "--repo", "o/.."],
    ["pr-commits", ...R],
    ["repo", ...R, "--whatever"],
    ["pr-diff", ...R, "--pr", "1", "--name-only=false"],
  ]) await refused(argv);
});

test("every write-style gh flag is refused as GET-only with a recovery", async () => {
  const flags = ["-X", "--method", "-f", "-F", "--field", "--raw-field", "--input", "--hostname", "-H", "--header", "--paginate"];
  const cases = [...flags.map((f) => ["repo", ...R, f, "v"]), ["comments", ...R, "--issue", "1", "-X", "PATCH"], ["repo", ...R, "-XDELETE"], ["repo", ...R, "--method=PATCH"], ["--field", "a=b", "repo", ...R],
    // An attached short value expands into a group that holds "h"; the write flag still wins over help.
    ...["-fbody=hello", "-Fbody=@h", "-XPOSThello", "-Hh:v"].map((f) => ["repo", ...R, f])];
  for (const argv of cases) {
    const error = await refused(argv);
    assert.match(error.error, /GET-only/);
    assert.match(error.recovery, /scripts\/github\/edit-issue\.mjs/);
    assert.match(error.recovery, /scripts\/github\/ready-for-review\.mjs/);
  }
});

test("malformed values are refused before any request", async () => {
  for (const argv of [
    ["pr-commits", "--pr", "0"],
    ["run", "--run", "abc"],
    ["runs", "--commit", "XYZ"],
    ["runs", "--branch", "-x"],
    ["runs", "--branch", "a..b"],
    ["runs", "--branch", "a.lock"],
    ["runs", "--branch", "a\u0001b"],
    ["pr-list", "--head", "HEAD"],
    ["pr-list", "--base", "a b"],
    ["release", "--tag", "v1/"],
    ["pr-list", "--json", "a b"],
    ["pr-list", "--json", "-x"],
    ["pr-list", "--state", "weird"],
    ["milestones", "--state", "merged"],
    ["labels", "--state", "open"],
    ["collaborators", "--affiliation", "everyone"],
    ["search-issues", "--query", ""],
    ["search-issues", "--query", "a\nb"],
    ["search-issues", "--query", '""'],
    ["search-issues", "--query", 'a "b'],
    ["runs", "--branch", "."],
    ["pr-list", "--head", "a/.b"],
    ["pr-list", "--base", ".hidden"],
    ["release", "--tag", "v1/./x"],
    ["runs", "--workflow"],
    ["labels", "--limit", "0"],
    ["labels", "--limit", "501"],
    ["labels", "--limit", "1.5"],
  ]) await refused([...argv, ...R]);
});
