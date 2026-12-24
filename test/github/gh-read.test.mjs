import assert from "node:assert/strict";
import { test } from "bun:test";

import { runCli } from "../../scripts/github/gh-read.mjs";
import { captureStream, makeGhStub } from "../_helpers.mjs";

const RUN_FIELDS = "databaseId,name,workflowName,displayTitle,headBranch,headSha,status,conclusion,event,attempt,createdAt,updatedAt,url";

// Order-based stub: one entry per expected gh call; a further call throws.
async function cli(argv, responses = []) {
  const { run, calls } = makeGhStub(responses.map((r) => (r && typeof r === "object" && "code" in r
    ? r
    : { code: 0, stdout: typeof r === "string" ? r : JSON.stringify(r), stderr: "" })));
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCli(argv, { run, stdout, stderr });
  const json = (text) => (text.trim() ? JSON.parse(text) : undefined);
  return { code, calls, out: stdout.get(), err: stderr.get(), body: () => json(stdout.get()), error: () => json(stderr.get()) };
}

const R = ["--repo", "o/n"];
const api = (path) => ["api", "--method", "GET", path];
const page = (path, sep = "?") => api(`${path}${sep}per_page=100&page=1`);

// [argv after the op, stubbed response, expected gh argv]
const OPS = {
  "pr-list": [[], [], ["pr", "list", "--repo", "o/n", "--limit", "101", "--json", "number,title,state,isDraft,headRefName,url"]],
  "pr-diff": [["--pr", "7"], "diff --git a b\n", ["pr", "diff", "7", "--repo", "o/n"]],
  "pr-commits": [["--pr", "7"], [], page("repos/o/n/pulls/7/commits")],
  comments: [["--issue", "7"], [], page("repos/o/n/issues/7/comments")],
  comment: [["--comment-id", "99"], {}, api("repos/o/n/issues/comments/99")],
  timeline: [["--issue", "7"], [], page("repos/o/n/issues/7/timeline")],
  runs: [[], [], ["run", "list", "--repo", "o/n", "--limit", "101", "--json", RUN_FIELDS]],
  run: [["--run", "5"], {}, ["run", "view", "5", "--repo", "o/n", "--json", `${RUN_FIELDS},startedAt,jobs`]],
  "run-jobs": [["--run", "5"], { jobs: [] }, page("repos/o/n/actions/runs/5/jobs")],
  "search-issues": [["--query", "-label:bug"], [], ["search", "issues", "--repo", "o/n", "--limit", "101", "--json", "number,title,state,url,labels,author,createdAt,updatedAt,closedAt", "--", "-label:bug"]],
  milestones: [["--state", "all"], [], page("repos/o/n/milestones?state=all", "&")],
  labels: [[], [], page("repos/o/n/labels")],
  release: [["--tag", "rel/v1"], {}, api("repos/o/n/releases/tags/rel%2Fv1")],
  repo: [[], {}, api("repos/o/n")],
  collaborators: [[], [], page("repos/o/n/collaborators")],
  "branch-protection": [["--branch", "release/1.0"], {}, api("repos/o/n/branches/release%2F1.0/protection")],
  rulesets: [[], [], page("repos/o/n/rulesets")],
  viewer: [[], {}, api("user")],
  "rate-limit": [[], {}, api("rate_limit")],
};

test("there are exactly 19 ops in the closed allowlist", async () => {
  assert.equal(Object.keys(OPS).length, 19);
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
  const listed = help.out.split("Ops:\n")[1].split("\n\n")[0].split("\n").map((l) => l.trim().split(" ")[0]);
  assert.deepEqual(listed, Object.keys(OPS));
  assert.equal((await cli(["-h"])).out, help.out);
});

for (const [op, [flags, response, argv]] of Object.entries(OPS)) {
  test(`${op}: fixed gh argv and success envelope`, async () => {
    const r = await cli([op, ...R, ...flags], [response]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.calls, [argv]);
    assert.deepEqual(Object.keys(r.body()), ["ok", "op", "repo", "result", "truncated"]);
    assert.equal(r.body().repo, "o/n");
    assert.equal(r.body().truncated, false);
  });
}

test("optional op flags reach the fixed argv", async () => {
  const sha = "abcdef1";
  const cases = [
    [["pr-list", "--state", "merged", "--search", "fix", "--head", "a/b", "--base", "main", "--json", "number,title"], [],
      ["pr", "list", "--repo", "o/n", "--limit", "101", "--json", "number,title", "--state", "merged", "--search", "fix", "--head", "a/b", "--base", "main"]],
    [["runs", "--branch", "a/b", "--workflow", "ci.yml", "--commit", sha], [],
      ["run", "list", "--repo", "o/n", "--limit", "101", "--json", RUN_FIELDS, "--branch", "a/b", "--workflow", "ci.yml", "--commit", sha]],
    [["rulesets", "--ruleset", "3"], { id: 3 }, api("repos/o/n/rulesets/3")],
  ];
  for (const [argv, response, expected] of cases) {
    const r = await cli([...argv, ...R], [response]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(r.calls, [expected]);
  }
});

const terms = async (query) => {
  const r = await cli(["search-issues", ...R, "--query", query], [[]]);
  assert.equal(r.code, 0, r.err);
  return r.calls[0].slice(r.calls[0].indexOf("--") + 1);
};

test("search-issues passes each word and qualifier as its own argument", async () => {
  assert.deepEqual(await terms("  flaky  test is:open -label:bug "), ["flaky", "test", "is:open", "-label:bug"]);
});

test("search-issues keeps a quoted phrase as one argument without the quotes", async () => {
  assert.deepEqual(await terms('label:"good first issue" "exact phrase" x'), ["label:good first issue", "exact phrase", "x"]);
});

test("search-issues replaces colons in a whole-quoted phrase so it is not read as a qualifier", async () => {
  assert.deepEqual(await terms('"TypeError: x" "is:open" ":" y'), ["TypeError  x", "is open", "y"]);
});

test("an inline or single-hyphen value that looks like a flag is kept", async () => {
  assert.deepEqual(await terms("-label:bug"), ["-label:bug"]);
  const r = await cli(["search-issues", ...R, "--query=--text"], [[]]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].at(-1), "--text");
});

test("a missing flag value does not consume the next flag", async () => {
  for (const [argv, name] of [
    [["pr-list", "--search", "--silent"], "--search"],
    [["search-issues", "--query", "--silent"], "--query"],
    [["runs", "--workflow", "--silent"], "--workflow"],
  ]) assert.match((await refused([...argv, ...R])).error, new RegExp(`Missing value for ${name}`));
});

test("repo drops temp_clone_token", async () => {
  const r = await cli(["repo", ...R], [{ full_name: "o/n", temp_clone_token: "secret" }]);
  assert.deepEqual(r.body().result, { full_name: "o/n" });
});

test("repo drops temp_clone_token from parent, source and template_repository, keeping null and absent", async () => {
  for (const key of ["parent", "source", "template_repository"]) {
    const nested = await cli(["repo", ...R], [{ [key]: { full_name: "p/n", temp_clone_token: "secret" } }]);
    assert.deepEqual(nested.body().result, { [key]: { full_name: "p/n" } });
    const empty = await cli(["repo", ...R], [{ [key]: null }]);
    assert.deepEqual(empty.body().result, { [key]: null });
  }
});

test("timeline drops temp_clone_token from a nested source.issue.repository", async () => {
  const row = { source: { issue: { repository: { full_name: "p/n", temp_clone_token: "secret" } } } };
  const r = await cli(["timeline", ...R, "--issue", "7"], [[row]]);
  assert.deepEqual(r.body().result, [{ source: { issue: { repository: { full_name: "p/n" } } } }]);
});

test("pr-diff returns text, and --name-only returns the path array", async () => {
  const full = await cli(["pr-diff", ...R, "--pr", "7"], ["diff --git a b\n"]);
  assert.deepEqual(full.body().result, { diff: "diff --git a b\n" });
  const names = await cli(["pr-diff", ...R, "--pr", "7", "--name-only"], ["a.mjs\nb.mjs\n"]);
  assert.deepEqual(names.calls, [["pr", "diff", "7", "--repo", "o/n", "--name-only"]]);
  assert.deepEqual(names.body().result, ["a.mjs", "b.mjs"]);
});

test("a gh failure exits 1 with the error envelope", async () => {
  for (const argv of [["repo", ...R], ["pr-diff", ...R, "--pr", "7"]]) {
    const r = await cli([...argv, "--silent"], [{ code: 1, stdout: "", stderr: "boom" }]);
    assert.equal(r.code, 1);
    assert.match(r.error().error, /boom/);
  }
});

const rows = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ id: from + i }));

test("REST paging stops once it holds more than --limit rows", async () => {
  const r = await cli(["comments", ...R, "--issue", "1", "--limit", "150"], [rows(100), rows(100, 100), rows(100, 200)]);
  assert.equal(r.calls.length, 2);
  assert.match(r.calls[1][3], /&page=2$/);
  assert.equal(r.body().result.length, 150);
  assert.equal(r.body().truncated, true);
});

test("REST paging default limit is 100 and a short last page is not truncated", async () => {
  const capped = await cli(["labels", ...R], [rows(100), rows(100, 100)]);
  assert.equal(capped.body().result.length, 100);
  assert.equal(capped.body().truncated, true);
  const short = await cli(["labels", ...R, "--limit", "500"], [rows(100), rows(5, 100)]);
  assert.equal(short.body().result.length, 105);
  assert.equal(short.body().truncated, false);
});

test("run-jobs pages over the jobs key", async () => {
  const r = await cli(["run-jobs", ...R, "--run", "5"], [{ jobs: rows(100) }, { jobs: rows(1, 100) }]);
  assert.equal(r.calls.length, 2);
  assert.equal(r.body().truncated, true);
});

test("gh CLI list ops pass limit + 1 and cut the extra row", async () => {
  for (const argv of [["pr-list"], ["runs"], ["search-issues", "--query", "x"]]) {
    const r = await cli([...argv, ...R, "--limit", "2"], [rows(3)]);
    assert.equal(r.calls[0][r.calls[0].indexOf("--limit") + 1], "3");
    assert.equal(r.body().result.length, 2);
    assert.equal(r.body().truncated, true);
  }
});

test("comments rows carry the numeric REST id", async () => {
  const r = await cli(["comments", ...R, "--issue", "1"], [[{ id: 4321, node_id: "IC_x", body: "b" }]]);
  assert.equal(r.body().result[0].id, 4321);
});

test("collaborators returns every row across pages with the three fields", async () => {
  const row = (i) => ({ login: `u${i}`, role_name: "write", permissions: { push: true }, id: i });
  const first = Array.from({ length: 100 }, (_, i) => row(i));
  const r = await cli(["collaborators", ...R, "--affiliation", "direct", "--limit", "500"], [first, [row(100)]]);
  assert.deepEqual(r.calls[0], page("repos/o/n/collaborators?affiliation=direct", "&"));
  assert.equal(r.body().result.length, 101);
  assert.deepEqual(r.body().result[100], { login: "u100", role_name: "write", permissions: { push: true } });
});

test("branch-protection: 404 is result null, 403 fails", async () => {
  const none = await cli(["branch-protection", ...R, "--branch", "main"], [{ code: 1, stdout: "", stderr: "gh: Branch not protected (HTTP 404)" }]);
  assert.equal(none.code, 0, none.err);
  assert.deepEqual(none.body(), { ok: true, op: "branch-protection", repo: "o/n", result: null, truncated: false });
  const denied = await cli(["branch-protection", ...R, "--branch", "main"], [{ code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" }]);
  assert.equal(denied.code, 1);
});

test("viewer and rate-limit report repo null without --repo", async () => {
  for (const op of ["viewer", "rate-limit"]) {
    const r = await cli([op], [{ login: "me" }]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.body().repo, null);
  }
});

test("--jq, --silent and --fields work; an invalid --jq exits 2", async () => {
  const jq = await cli(["viewer", "--jq", ".result.login"], [{ login: "me" }]);
  assert.equal(jq.out, "me\n");
  const silent = await cli(["viewer", "--silent"], [{}]);
  assert.deepEqual([silent.code, silent.out], [0, ""]);
  const falsy = await cli(["viewer", "-s", "--jq", ".truncated"], [{}]);
  assert.equal(falsy.code, 1);
  const fields = await cli(["viewer", "--fields", "op,truncated"], [{}]);
  assert.equal(fields.out, "viewer\tfalse\n");
  const bad = await cli(["viewer", "--jq", "nope("], [{}]);
  assert.equal(bad.code, 2);
});

async function refused(argv) {
  const r = await cli(argv);
  assert.equal(r.code, 1, `${argv.join(" ")} must exit 1`);
  assert.deepEqual(r.calls, [], `${argv.join(" ")} must not call gh`);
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

test("malformed values are refused before any gh call", async () => {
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
