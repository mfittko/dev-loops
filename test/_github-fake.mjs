/**
 * One fake GitHub for round tests. `createGitHubState` owns the state object.
 * `answerGh` is the thin layer that answers `gh` arguments from it; an unknown
 * call fails. `installFakeGh` puts both behind a `gh` executable on PATH, with
 * the state in a JSON file so that separate command processes share it.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, renameSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

// --- package interface ------------------------------------------------------

/** The environment of a client that uses `fakeGitHubFetch`: no login read and no pacing. */
export const FAKE_GITHUB_ENV = { GH_TOKEN: "fake-token", DEV_LOOPS_GH_STUB: "1" };

/**
 * The `fetch` of a gh-wire client, answered by route and never by order. A route is `"GET /path"` with a
 * value, or a function of `(url, requestBody)`; a `Response` is returned as it is. An unknown route is a
 * 422, which the client does not repeat.
 */
export function fakeGitHubFetch(routes) {
  const requests = [];
  const fetch = async (address, { method, body } = {}) => {
    const url = new URL(address);
    requests.push(`${method} ${url.pathname}${url.search}`);
    const key = `${method} ${url.pathname}`;
    const route = Object.hasOwn(routes, key) ? routes[key] : githubAnswer({ message: `fake GitHub: no route ${key}` }, 422);
    const answer = typeof route === "function" ? route(url, body ? JSON.parse(body) : undefined) : route;
    // Octokit pagination reads the address of the answer.
    return Object.defineProperty(answer instanceof Response ? answer.clone() : githubAnswer(answer), "url", { value: url.href });
  };
  return { fetch, requests };
}

export const githubAnswer = (body, status = 200, type = "application/json") =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": type } });

// --- CI and issue reads ------------------------------------------------------

// The gh-wire client sends every request to a marked `globalThis.fetch`: no login and no pacing.
const FAKE_FETCH = Symbol.for("dev-loops.fake-github");
const REAL_FETCH = globalThis.fetch;

// An issue in the shape of `gh issue view --json`, with a value for every field.
const issueNode = ({ labels = [], assignees = [], comments = [], ...issue }) => ({
  author: { login: "viewer" }, body: "", closed: false, closedAt: null, createdAt: "2026-01-01T00:00:00Z", id: `I_${issue.number}`,
  milestone: null, state: "OPEN", title: "", updatedAt: "2026-01-01T00:00:00Z", url: `https://github.com/o/r/issues/${issue.number}`,
  ...issue,
  labels: { nodes: labels.map((label) => ({ id: `L_${label.name}`, description: "", color: "000000", ...label })) },
  assignees: { nodes: assignees.map((user) => user && { id: `U_${user.login}`, name: "", databaseId: 1, ...user }) },
  comments: {
    pageInfo: { hasNextPage: false, endCursor: null },
    // A field that a stub leaves out reads as GitHub's null or false, so a case can leave an author out.
    nodes: comments.map(pagedRow),
  },
});

const pageOf = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
const parsed = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// The names of the top-level fields of one selection.
function selectedFields(selection) {
  let flat = selection.replace(/\([^)]*\)/gu, "");
  while (/\{[^{}]*\}/u.test(flat)) flat = flat.replace(/\{[^{}]*\}/gu, "");
  return flat.match(/\w+/gu).join(",");
}

// An actor of `gh pr view --json` as GraphQL answers it: a user has an id, a bot has none.
const actorNode = (actor) => actor && {
  ...actor,
  id: actor.id ?? (actor.is_bot || actor.login?.startsWith("app/") ? undefined : `U_${actor.login}`),
  login: actor.login?.replace(/^app\//u, ""),
};

// A thread and its comments with the fields a stub leaves out, as GitHub's null or false.
const threadNode = (thread) => ({
  id: null,
  isResolved: false,
  ...thread,
  comments: {
    pageInfo: { hasNextPage: false },
    ...thread.comments,
    nodes: (thread.comments?.nodes ?? []).map((comment) => ({
      authorAssociation: null, body: null, viewerDidAuthor: false, ...comment,
      author: comment.author ? { __typename: comment.author.type ?? "User", ...comment.author } : null,
    })),
  },
});

// A comment or review of `gh pr view --json` as GraphQL answers it.
const pagedRow = (row) => ({ author: null, authorAssociation: null, body: null, isMinimized: false, reactionGroups: [], ...row });

// A pull request in the shape of `gh pr view --json`, as GraphQL answers it. A missing field stays missing.
function pullNode(view) {
  const node = { ...view };
  for (const name of ["author", "mergedBy"]) if (name in node) node[name] = actorNode(node[name]);
  for (const name of ["labels", "assignees", "closingIssuesReferences", "files"]) if (Array.isArray(node[name])) node[name] = pageOf(node[name]);
  if (Array.isArray(node.comments)) node.comments = pageOf(node.comments.map(pagedRow));
  if (Array.isArray(node.reviewRequests)) node.reviewRequests = pageOf(node.reviewRequests.map((row) => ({ requestedReviewer: { __typename: "User", ...row } })));
  if (Array.isArray(node.reviews)) node.reviews = pageOf(node.reviews.map((review) => pagedRow({ commit: null, state: null, ...review })));
  return node;
}

// A check of `gh pr view --json statusCheckRollup` as GraphQL answers it.
function contextNode(row) {
  const type = row.__typename ?? (row.context ? "StatusContext" : "CheckRun");
  if (type === "StatusContext") return { context: "", createdAt: row.startedAt ?? null, state: "", targetUrl: null, ...row, __typename: type };
  return {
    completedAt: null, conclusion: null, detailsUrl: null, name: "", startedAt: null, status: "", ...row, __typename: type,
    checkSuite: { workflowRun: { workflow: { name: row.workflowName ?? "" } } },
  };
}

// The queries and mutations of the board reads and writes.
const BOARD_QUERY = /ProjectV2|projectV2|projectsV2|projectItems|query\(\$login:String!\)|\.\.\. on Issue \{ id __typename|repository\(owner:\$owner, name:\$name\) \{\n {4}id\n/u;

// The `gh api graphql` command of one board request. Its stdout is the answer of GitHub, errors included.
function boardCommand(query, variables) {
  const args = ["api", "graphql", "--field", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    if (Array.isArray(value)) {
      for (const item of value) for (const [name, entry] of Object.entries(item)) args.push("--raw-field", `${key}[][${name}]=${entry}`);
    } else if (value !== null) args.push(key === "optionId" ? "--raw-field" : "--field", `${key}=${value}`);
  }
  return {
    args,
    // As `gh`, a failed exit with a JSON error list on stdout is an answer of GitHub.
    errorAnswer: (stdout) => (Array.isArray(parsed(stdout)?.errors) ? parsed(stdout) : undefined),
    // Output of another shape ends at once: a status 200 without `data` would be repeated as a server error.
    answer: (stdout) => {
      const payload = parsed(stdout);
      return payload?.data || payload?.errors ? payload : githubAnswer({ message: "fake GitHub: the gh stub gave no GraphQL answer" }, 422);
    },
  };
}

// GitHub answers a rate limit with 403, which the client waits for or names.
let workflowRows = [];
// The signed address of a job log, on another host than the API.
const SIGNED_LOG = "https://logs.fake.invalid/job";

const limitStatus =(message) => (/rate limit/iu.test(message) ? 403 : 422);

// The `gh` command that a read stood for, and the answer of GitHub that its output stands for.
function ghCommandOf(url, { query = "", variables = {} }) {
  const path = url.pathname.slice(1);
  if (path === "graphql" && BOARD_QUERY.test(query)) return boardCommand(query, variables);
  if (path === "user") return { args: ["api", "user"], answer: (stdout) => parsed(stdout) ?? {} };
  const slug = ["-f", `query=${query}`, "-f", `owner=${variables.owner}`, "-f", `name=${variables.name}`];
  if (query.startsWith("query IssueParent(")) {
    // A stub that answers every call with one JSON object has no `data` here: the issue then has no parent.
    const answer = (stdout) => {
      const payload = parsed(stdout);
      return payload === undefined ? {} : { data: {}, ...payload };
    };
    return { args: ["api", "graphql", ...slug, "-F", `number=${variables.number}`], answer };
  }
  if (query.startsWith("query SpecChangeFacts(")) {
    // The stub prints the node, as `--jq .data.repository.issueOrPullRequest` did.
    return {
      args: ["api", "graphql", ...slug, "-F", `number=${variables.number}`, "--jq", ".data.repository.issueOrPullRequest"],
      answer: (stdout) => {
        const node = parsed(stdout);
        return node === undefined ? githubAnswer({ message: "fake GitHub: the gh stub gave no JSON" }, 422) : { data: { repository: { issueOrPullRequest: node } } };
      },
    };
  }
  if (query.startsWith("query CommitPullRequests(")) {
    return { args: ["api", "graphql", ...slug, "-f", `oid=${variables.oid}`, ...(variables.after ? ["-f", `after=${variables.after}`] : [])], answer: (stdout) => parsed(stdout) ?? githubAnswer({ message: "fake GitHub: the gh stub gave no JSON" }, 422), failStatus: limitStatus };
  }
  if (query.startsWith("query IssuePullLinks")) {
    const paging = variables.issue === undefined ? [] : ["-F", `issue=${variables.issue}`, ...(variables.after ? ["--field", `after=${variables.after}`] : [])];
    return {
      args: ["api", "graphql", "--field", `owner=${variables.owner}`, "--field", `name=${variables.name}`, ...paging, "--field", `query=${query}`],
      errorAnswer: (stdout) => (parsed(stdout)?.data ? parsed(stdout) : undefined),
      answer: (stdout) => parsed(stdout) ?? githubAnswer({ message: "fake GitHub: the gh stub gave no JSON" }, 422),
    };
  }
  if (/^repos\/.+\/pulls\/\d+\/(?:comments|commits)$/u.test(path)) return { args: ["api", `${path}?per_page=100`], answer: (stdout) => parsed(stdout) ?? {} };
  if (query.includes("search(type:ISSUE_ADVANCED") && query.includes("... on PullRequest{")) {
    const q = variables.q;
    const terms = q.slice(2, q.indexOf(" ) repo:"));
    const fields = selectedFields(query.slice(query.indexOf("... on PullRequest{") + 19, query.lastIndexOf("}}}")));
    return {
      args: ["pr", "list", "--repo", q.match(/repo:(\S+)/u)[1], "--search", terms, "--state", q.match(/state:(\w+)/u)?.[1] ?? "all", "--json", fields],
      // The stub of a `--jq .[0]` read prints one row or nothing.
      answer: (stdout) => {
        const rows = stdout.trim() ? parsed(stdout) : [];
        return rows === undefined ? githubAnswer({ message: "fake GitHub: the gh stub gave no JSON" }, 422) : { data: { search: pageOf([rows].flat()) } };
      },
    };
  }
  // The stubs print the sub-issues as `--slurp` pages or as one list.
  if (/^repos\/.+\/issues\/\d+\/sub_issues$/u.test(path)) {
    return { args: ["api", "--paginate", "--slurp", path], answer: (stdout) => [parsed(stdout) ?? {}].flat(2) };
  }
  const commit = path.match(/^repos\/.+\/commits\/[^/]+\/(check-runs|status|check-suites)$/u);
  // The run list of the replaced-run rule asks without the pull request lists; `gh run list` reads do not.
  const headRuns = /^repos\/.+\/actions\/runs$/u.test(path) && url.searchParams.get("exclude_pull_requests") === "true";
  if (commit || headRuns) {
    const key = headRuns ? "workflow_runs" : { "check-runs": "check_runs", status: "statuses", "check-suites": "check_suites" }[commit[1]];
    // `gh` returns all pages in one output, so a second page is empty.
    if (url.searchParams.get("page") !== "1") return { body: { [key]: [] } };
    const query = headRuns ? `head_sha=${url.searchParams.get("head_sha")}&` : "";
    // A field that a stub leaves out of a run reads as GitHub's null.
    const row = (item) => (headRuns ? { name: null, status: null, conclusion: null, ...item } : item);
    return {
      args: ["api", "--paginate", "--slurp", `${path}?${query}per_page=100`],
      answer: (stdout) => {
        const payload = parsed(stdout);
        const pages = Array.isArray(payload) ? payload : [payload];
        return pages.length > 0 && pages.every((page) => Array.isArray(page?.[key])) ? { [key]: pages.flatMap((page) => page[key]).map(row) } : {};
      },
    };
  }
  const fileRuns = path.match(/^repos\/(.+)\/actions\/workflows\/([^/]+)\/runs$/u);
  if (fileRuns) {
    return {
      args: ["run", "list", "--repo", fileRuns[1], "--workflow", fileRuns[2], "--commit", url.searchParams.get("head_sha"), "--limit", "100", "--json", "databaseId,status,conclusion"],
      // A repository without the workflow file answers 404.
      failStatus: (message) => (message.includes("HTTP 404") ? 404 : 422),
      answer: (stdout) => {
        const rows = parsed(stdout);
        return Array.isArray(rows) ? { workflow_runs: rows.map((row) => ({ id: row.databaseId, status: row.status ?? null, conclusion: row.conclusion ?? null })) } : {};
      },
    };
  }
  if (/^repos\/.+\/issues$/u.test(path) && url.searchParams.has("milestone")) {
    return { args: ["api", "--paginate", "--slurp", `${path}?milestone=${url.searchParams.get("milestone")}&state=open&per_page=100`], answer: (stdout) => (parsed(stdout) ?? []).flat() };
  }
  if (/^repos\/.+\/rules\/branches\/[^/]+$/u.test(path)) return { args: ["api", `${path.replaceAll("%2F", "/")}?per_page=100`], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/compare\/[^/]+$/u.test(path)) return { args: ["api", decodeURIComponent(path)], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/pulls\/\d+\/requested_reviewers$/u.test(path)) return { args: ["api", path], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/issues\/\d+\/timeline$/u.test(path)) {
    // The stub prints one `{login, created_at}` line or one bare login for each review request. `gh` returned all pages at once.
    // A stub of a first-page read prints the events as one list.
    if (url.searchParams.get("page") !== "1") return { body: [] };
    return {
      args: ["api", path, "--paginate", "--jq",
        '.[] | select(.event == "review_requested") | select(.requested_reviewer.login != null) | {login: .requested_reviewer.login, created_at: .created_at}'],
      answer: (stdout) => (Array.isArray(parsed(stdout)) ? parsed(stdout) : stdout.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => parsed(line) ?? { login: line })
        .map((row) => ({ event: "review_requested", requested_reviewer: { login: row.login }, created_at: row.created_at }))),
    };
  }
  // The paged comment read is the one `--jq .[]` stream of `gh`, one comment on each line.
  if (/^repos\/.+\/issues\/\d+\/comments$/u.test(path) && url.searchParams.has("page")) {
    if (url.searchParams.get("page") !== "1") return { body: [] };
    return {
      args: ["api", path, "--paginate", "--jq", ".[]"],
      answer: (stdout) => {
        const rows = stdout.split("\n").filter((line) => line.trim()).map(parsed);
        return rows.includes(undefined) ? githubAnswer({ message: "fake GitHub: a comment line of the gh stub is not JSON" }, 422) : rows;
      },
    };
  }
  if (/^repos\/.+\/(?:issues\/\d+\/comments|pulls\/\d+\/reviews)$/u.test(path)) {
    return {
      args: ["api", "--paginate", "--slurp", `${path}?per_page=100`],
      answer: (stdout) => {
        const payload = parsed(stdout);
        // Output that is no JSON stays an error. JSON of another shape is an empty list, as for `flattenPaginatedSlurp`.
        if (payload === undefined) return {};
        // A field that a stub leaves out reads as GitHub's null, which no trust filter accepts.
        return (Array.isArray(payload) ? payload.flat() : []).map((row) => ({
          author_association: null, state: null, body: null, ...row,
          user: row.user ? { type: "User", ...row.user } : null,
        }));
      },
    };
  }
  if (/^repos\/.+\/pulls\/\d+\/reviews\/\d+$/u.test(path)) return { args: ["api", path], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/pulls\/\d+\/reviews\/\d+\/comments$/u.test(path)) {
    // The stub prints the pages of `--slurp`.
    return { args: ["api", "--paginate", "--slurp", `${path}?per_page=100`], answer: (stdout) => { const pages = parsed(stdout); return Array.isArray(pages) ? pages.flat() : pages ?? {}; } };
  }
  if (/^repos\/.+\/pulls\/comments\/\d+$/u.test(path)) return { args: ["api", path], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/pulls\/\d+$/u.test(path)) return{ args: ["api", path], answer: (stdout) => parsed(stdout) ?? {} };
  const files = path.match(/^repos\/(.+)\/pulls\/(\d+)\/files$/u);
  if (files) {
    return {
      args: ["pr", "diff", files[2], "--repo", files[1], "--name-only"],
      answer: (stdout) => {
        // The stub prints the whole list; GitHub answers one page of it.
        const size = Number(url.searchParams.get("per_page"));
        const start = (Number(url.searchParams.get("page")) - 1) * size;
        return stdout.split("\n").filter(Boolean).slice(start, start + size).map((filename) => ({ filename }));
      },
    };
  }
  const runs = path.match(/^repos\/(.+)\/actions\/runs$/u);
  if (runs) {
    return {
      args: ["run", "list", "--repo", runs[1], "--commit", url.searchParams.get("head_sha"), "--limit", "100", "--json", "name,status,conclusion"],
      answer: (stdout) => {
        const rows = parsed(stdout);
        // A row with an id answers the full run read too: a field that the stub leaves out reads as null.
        const full = (row) => (row.databaseId === undefined ? row : {
          run_attempt: null, created_at: null, display_title: null, event: null, head_branch: null, head_sha: null, updated_at: null,
          html_url: null, name: null, status: null, conclusion: null, ...row, id: row.databaseId,
          run_attempt: row.attempt ?? row.run_attempt ?? null, workflow_id: row.workflowDatabaseId ?? row.workflow_id ?? row.workflowName ?? null,
          head_sha: row.headSha ?? row.head_sha ?? null,
        });
        // The workflow list that the next read needs holds the names of these rows.
        workflowRows = (Array.isArray(rows) ? rows : []).filter((row) => row.workflowName).map((row) => ({ id: row.workflowDatabaseId ?? row.workflowName, name: row.workflowName }));
        return Array.isArray(rows) ? { workflow_runs: rows.map(full) } : {};
      },
    };
  }
  const jobs = path.match(/^repos\/(.+)\/actions\/runs\/(\d+)\/jobs$/u);
  if (jobs) {
    return {
      args: ["run", "view", jobs[2], "--repo", jobs[1], "--json", "jobs"],
      answer: (stdout) => {
        const found = parsed(stdout)?.jobs;
        if (!Array.isArray(found)) return {};
        const rows = found.map((job) => ({ ...job, id: job.databaseId }));
        const size = Number(url.searchParams.get("per_page"));
        const start = (Number(url.searchParams.get("page")) - 1) * size;
        return { total_count: rows.length, jobs: rows.slice(start, start + size) };
      },
    };
  }
  const single = path.match(/^repos\/(.+)\/actions\/runs\/(\d+)$/u);
  if (single) {
    return {
      singleRun: single[2],
      args: ["run", "view", single[2], "--repo", single[1], "--json", "databaseId,status,conclusion,attempt,headSha,workflowName,workflowDatabaseId"],
      // A field that the stub leaves out reads as null.
      answer: (stdout) => {
        const row = parsed(stdout) ?? {};
        return {
          created_at: null, display_title: null, event: null, head_branch: null, name: null, updated_at: null, html_url: null, run_started_at: null,
          id: row.databaseId ?? null, status: row.status ?? null, conclusion: row.conclusion ?? null, run_attempt: row.attempt ?? null,
          head_sha: row.headSha ?? null, workflow_id: row.workflowDatabaseId ?? null,
        };
      },
    };
  }
  if (path === "rate_limit") return { args: ["api", "rate_limit"], answer: (stdout) => parsed(stdout) ?? {} };
  if (/^repos\/.+\/actions\/workflows$/u.test(path)) {
    // Paged, as GitHub answers: a client that reads until a short page ends.
    const size = Number(url.searchParams.get("per_page"));
    const start = (Number(url.searchParams.get("page")) - 1) * size;
    return { body: { total_count: workflowRows.length, workflows: workflowRows.slice(start, start + size) } };
  }
  if (/^repos\/.+\/check-runs\/\d+\/annotations$/u.test(path)) return { args: ["api", `${path}?per_page=100`], answer: (stdout) => parsed(stdout) ?? [] };
  if (/^repos\/.+\/actions\/jobs\/\d+\/logs$/u.test(path)) {
    return { args: ["api", path], answer: (stdout) => new Response("", { status: 302, headers: { location: `${SIGNED_LOG}?text=${encodeURIComponent(stdout)}` } }) };
  }
  // One comment, and one issue for its database id.
  if (/^repos\/.+\/issues\/(?:comments\/)?\d+$/u.test(path)) return { args: ["api", path], answer: (stdout) => parsed(stdout) ?? {} };
  if (path !== "graphql") return undefined;
  if (query.startsWith("query ReadyPr(")) {
    return { args: ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${variables.owner}`, "-f", `name=${variables.name}`, "-F", `number=${variables.pr}`], answer: (stdout) => parsed(stdout) ?? {} };
  }
  if (/^query (?:CloseFacts|BranchPulls)\(/u.test(query)) return { args: ["api", "graphql", "-f", `query=${query}`], answer: (stdout) => parsed(stdout) ?? {} };
  const repo = `${variables.owner}/${variables.name}`;
  if (query.startsWith("query PullRequestChecks(")) {
    // `gh pr checks` prints its rows also when it exits 1 or 8 for a failed or pending check.
    const rollup = (stdout) => {
      const rows = parsed(stdout);
      if (!Array.isArray(rows)) return undefined;
      const nodes = rows.map(({ name = "",workflow = "", state: given = "", bucket }) => {
        // GitHub sends upper case. A stub can give only the bucket of `gh`.
        const state = String(given || { pass: "SUCCESS", fail: "FAILURE", pending: "PENDING", skipping: "SKIPPED", cancel: "CANCELLED" }[bucket] || "").toUpperCase();
        const running = ["PENDING", "QUEUED", "IN_PROGRESS"].includes(state);
        return contextNode({ __typename: "CheckRun", name, workflowName: workflow, status: running ? state : "COMPLETED", conclusion: running ? null : state });
      });
      return { data: { repository: { pullRequest: { headRefOid: "head", commits: { nodes: [{ commit: { statusCheckRollup: { contexts: pageOf(nodes) } } }] } } } } };
    };
    return {
      args: ["pr", "checks", String(variables.pr), "--repo", repo, "--json", "bucket,state,name,workflow"],
      answer: (stdout) => rollup(stdout || "[]") ?? {},
      // `gh` fails for a head without checks; GitHub answers an empty rollup.
      errorAnswer: (stdout, message) => rollup(stdout || (message.includes("no checks reported") ? "[]" : "")),
    };
  }
  if (query.startsWith("query PullRequestGateFacts(")) {
    // One `gh pr view` with the fields of the query. A field that the stub leaves out reads as empty.
    // Only the detector asks for the closing issues.
    const selection = query.slice(query.indexOf("pullRequest(number:$pr){") + "pullRequest(number:$pr){".length, -3);
    const fields = selection.includes("closingIssuesReferences")
      ? "number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,body,title,closingIssuesReferences,reviews,statusCheckRollup,files"
      : selectedFields(selection).replace(/\bcommits\b/u, "statusCheckRollup");
    return {
      args: ["pr", "view", String(variables.pr), "--repo", repo, "--json", fields],
      answer: (stdout) => {
        const view = parsed(stdout);
        if (view === null || typeof view !== "object") return { data: { repository: { pullRequest: null } } };
        const { statusCheckRollup, files, ...rest } = view;
        const empty = Object.fromEntries(fields.split(",").map((name) => [name, null]));
        const node = pullNode({ ...empty, closingIssuesReferences: [], reviews: [], reviewRequests: [], ...rest });
        delete node.statusCheckRollup;
        node.closingIssuesReferences ??= pageOf([]);
        node.reviews ??= pageOf([]);
        const contexts = pageOf(Array.isArray(statusCheckRollup) ? statusCheckRollup.map(contextNode) : []);
        return { data: { repository: { pullRequest: { ...node, files: pageOf(files ?? []), commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } } } } };
      },
    };
  }
  if (query.includes("reviews(last: 20)") || query.includes("reviews(last: 100)")) {
    return {
      args: ["api", "graphql", "--field", `owner=${variables.owner}`, "--field", `name=${variables.name}`, "--field", `pr=${variables.pr}`, "--field", `query=${query}`],
      answer: (stdout) => parsed(stdout) ?? {},
    };
  }
  if (query.includes("statusCheckRollup")) {
    return {
      args: ["pr", "view", String(variables.pr), "--repo", repo, "--json", "headRefOid,statusCheckRollup"],
      answer: (stdout) => {
        const view = parsed(stdout);
        // Only the `pr view` read asks for more than the names of the checks.
        const rows = query.includes("detailsUrl") ? view?.statusCheckRollup?.map?.(contextNode) : view?.statusCheckRollup;
        const contexts = Array.isArray(rows) ? pageOf(rows) : null;
        return { data: { repository: { pullRequest: { headRefOid: view?.headRefOid ?? "", commits: { nodes: [{ commit: { statusCheckRollup: contexts && { contexts } } }] } } } } };
      },
    };
  }
  if (query.includes("reviewThreads(") && !query.includes("mutation")) {
    const after = variables.after ? ["--field", `after=${variables.after}`] : [];
    return {
      args: ["api", "graphql", "--field", `owner=${variables.owner}`, "--field", `name=${variables.name}`, "--field", `pr=${variables.pr}`, "--field", `query=${query}`, ...after],
      answer: (stdout) => {
        const payload = parsed(stdout) ?? {};
        const threads = payload.data?.repository?.pullRequest?.reviewThreads;
        if (Array.isArray(threads?.nodes)) {
          threads.pageInfo ??= { hasNextPage: false, endCursor: null };
          threads.nodes = threads.nodes.map(threadNode);
        }
        return payload;
      },
    };
  }
  if (query.startsWith("query PullRequestView(")) {
    const selection = query.slice(query.indexOf("pullRequest(number:$pr){") + "pullRequest(number:$pr){".length, -3);
    return {
      args: ["pr", "view", String(variables.pr), "--repo", repo, "--json", selectedFields(selection)],
      answer: (stdout) => {
        // A stub of a `--jq .baseRefName` read prints the bare name.
        const view = parsed(stdout) ?? (selectedFields(selection) === "baseRefName" && stdout.trim() ? { baseRefName: stdout.trim() } : undefined);
        const found = view !== null && typeof view === "object" && !Array.isArray(view);
        return { data: { repository: { pullRequest: found ? pullNode(view) : null } } };
      },
    };
  }
  if (query.includes("issueOrPullRequest(")) {
    const issueSelection = query.slice(query.indexOf("... on Issue{") + 13, query.indexOf("... on PullRequest{"));
    return {
      args: ["issue", "view", String(variables.number), "--repo", repo, "--json", selectedFields(issueSelection)],
      answer: (stdout) => {
        const issue = parsed(stdout);
        const found = issue !== null && typeof issue === "object" && !Array.isArray(issue);
        const node = found ? issueNode(issue) : null;
        // An answer without the assignees stays without them: the ownership check must refuse it.
        if (node && selectedFields(issueSelection) === "assignees" && !("assignees" in issue)) delete node.assignees;
        return { data: { repository: { issue: node } } };
      },
    };
  }
  if (query.includes("pullRequests(first:")) {
    const fields = selectedFields(query.slice(query.indexOf("nodes{") + 6, query.lastIndexOf("}}}}")));
    return {
      args: ["pr", "list", "--repo", repo, "--state", variables.states[0].toLowerCase(), "--limit", String(variables.first), "--json", fields,
        ...given([["--head", variables.head ?? undefined]])],
      failStatus: limitStatus,
      answer: (stdout) => {
        const rows = parsed(stdout);
        // A field that a stub leaves out reads as GitHub's null.
        const empty = Object.fromEntries(fields.split(",").map((name) => [name, null]));
        return { data: { repository: { pullRequests: Array.isArray(rows) ? pageOf(rows.map((row) => row && pullNode({ ...empty, ...row }))) : null } } };
      },
    };
  }
  if (query.includes("search(type:ISSUE_ADVANCED") || query.includes("issues(first:")) {
    const q = variables.q ?? "";
    const state = variables.q === undefined ? (variables.states.length > 1 ? "all" : variables.states[0].toLowerCase()) : q.match(/state:(\w+)/u)?.[1] ?? "all";
    const labels = [...q.matchAll(/label:"([^"]*)"/gu)].flatMap((match) => ["--label", match[1]]);
    const slug = variables.q === undefined ? repo : q.match(/repo:(\S+)/u)[1];
    return {
      // The limit of the caller is not sent above 100.
      args: ["issue", "list", "--repo", slug, "--state", state, "--limit", String(variables.first), "--json", "number,title,state,labels", ...labels],
      answer: (stdout) => {
        const rows = parsed(stdout);
        // A missing field stays missing, so the client refuses the entry.
        const nodes = Array.isArray(rows) ? pageOf(rows.map((row) => ({ ...row, labels: issueNode(row).labels }))) : {};
        return { data: variables.q === undefined ? { repository: { issues: nodes } } : { search: nodes } };
      },
    };
  }
  return undefined;
}

const flags = (name, values = []) => values.flatMap((value) => [name, String(value)]);
const given = (entries) => entries.flatMap(([name, value]) => (value === undefined ? [] : [name, String(value)]));

// The milestones that a stubbed repository has. A write resolves a title among these only; `4` is a title
// that looks like a number.
const MILESTONES = ["v1", "v1.0", "4"];
const milestoneTitle = (number) => (number === null ? "" : MILESTONES[number - 1]);

// The `gh` command that a write stood for. A read that only prepares a write has a fixed answer, so it
// takes no entry of a sequential stub.
function ghWriteOf(method, url, body = {}, accept = "") {
  const { query = "", variables = {} } = body;
  const path = url.pathname.slice(1);
  if (path === "graphql") {
    const fields = (answer) => ({ answer: (stdout) => parsed(stdout) ?? {}, ...answer });
    if (query.startsWith("query WriteState(")) {
      // No known state: every state write goes on to the stub.
      return { body: { data: { repository: { issueOrPullRequest: { id: `WS:${variables.owner}/${variables.name}:${variables.number}`, state: "UNKNOWN", isDraft: true } } } } };
    }
    if (query.startsWith("query AssignableActors(")) {
      return { body: { data: { repository: { suggestedActors: { nodes: [{ login: "copilot-swe-agent" }], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
    }
    if (query.includes("markPullRequestReadyForReview")) {
      const [, repo, number] = variables.pullRequestId.split(":");
      return { args: ["pr", "ready", number, "--repo", repo], answer: () => ({ data: {} }) };
    }
    if (query.includes("convertPullRequestToDraft")) {
      return fields({ args: ["api", "graphql", "-f", `query=${query}`, "-F", `pullRequestId=${variables.pullRequestId}`] });
    }
    if (query.includes("resolveReviewThread(") && !query.includes("unresolveReviewThread(")) {
      return fields({ args: ["api", "graphql", "--field", `threadId=${variables.threadId}`, "--field", `query=${query}`] });
    }
    if (/^query\(\$owner:String!, \$name:String!, \$number:Int!\)/u.test(query) && /id\s+isDraft\s*\}/u.test(query)) {
      return fields({ args: ["api", "graphql", "-f", `query=${query}`, "-f", `owner=${variables.owner}`, "-f", `name=${variables.name}`, "-F", `number=${variables.number}`] });
    }
    return undefined;
  }
  if (method === "GET") {
    // The `@me` lookup of a write. A command's viewer read has the other media type and asks the stub.
    if (path === "user" && accept !== "application/vnd.github+json") return { body: { login: "@me" } };
    if (/^repos\/[^/]+\/[^/]+\/milestones$/u.test(path)) return { body: MILESTONES.map((title, index) => ({ title, number: index + 1 })) };
    // The reads of a new pull request: the owner kind for its projects, and the list after a lost answer.
    if (/^repos\/[^/]+\/[^/]+$/u.test(path)) return { body: { owner: { type: "User" } } };
    const openOf = path.match(/^repos\/([^/]+\/[^/]+)\/pulls$/u);
    if (openOf && url.searchParams.has("head")) {
      const head = url.searchParams.get("head").replace(/^[^:]*:/u, "");
      return {
        args: ["pr", "list", "--repo", openOf[1], "--state", "open", "--head", head],
        answer: (stdout) => [parsed(stdout)].flat().filter(Boolean).map((row) => ({ ...row, html_url: row.url, draft: row.isDraft })),
      };
    }
    return /^repos\/[^/]+\/[^/]+\/(?:labels|assignees|collaborators)\/[^/]+$/u.test(path) ? { body: {} } : undefined;
  }
  if (path === "gists" && method === "POST") {
    // The stub prints the URL of the new gist as its last line.
    const answer = (stdout) => {
      const url = stdout.trim().split(/\r?\n/u).pop().trim();
      return { id: url.split("/").filter(Boolean).pop(), html_url: url };
    };
    return { args: ["gist", "create", ...Object.keys(body.files), "--desc", body.description], answer };
  }
  const gist = path.match(/^gists\/([^/]+)$/u);
  if (gist && method === "DELETE") return { args: ["gist", "delete", gist[1]], answer: () => ({}) };
  const [, repo, rest] = path.match(/^repos\/([^/]+\/[^/]+)\/(.+)$/u) ?? [];
  if (!repo) return undefined;
  const run = (args, answer = () => ({}), stdin) => ({ args, answer, stdin });
  const lastLine = (stdout) => stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).pop() ?? "";
  let match;
  // A write answers with the resulting fields, as GitHub does.
  const logins = (names = []) => names.map((login) => ({ login }));
  const labelRows = (names = []) => names.map((name) => ({ name }));
  const milestone = body.milestone ? { number: body.milestone } : null;
  if ((match = rest.match(/^pulls\/(\d+)\/merge$/u)) && method === "PUT") {
    // A refused merge is a 405, a moved head a 409, a used-up rate limit a 403, and a lost answer a 500.
    const failStatus = (message) => (/head branch was modified/iu.test(message) ? 409 : /API rate limit exceeded/u.test(message) ? 403 : /connection reset/iu.test(message) ? 500 : 405);
    return { ...run(["pr", "merge", match[1], "--repo", repo, `--${body.merge_method}`, "--match-head-commit", body.sha], (stdout) => parsed(stdout) ?? {}), failStatus };
  }
  // As `gh`, a failed exit with a JSON error list on stdout answers that list.
  const errorAnswer = (stdout) => (parsed(stdout)?.errors ? githubAnswer({ message: "Validation Failed", errors: parsed(stdout).errors }, 422) : undefined);
  const fieldsOf = (fields) => Object.entries(fields).flatMap(([name, value]) => ["-f", `${name}=${value}`]);
  if (/^pulls\/\d+\/requested_reviewers$/u.test(rest)) {
    return run(["api", path, "-X", method, ...(body.reviewers ?? []).flatMap((login) => ["-f", `reviewers[]=${login}`])], (stdout) => parsed(stdout) ?? {});
  }
  if (rest.startsWith("git/refs/") && method === "DELETE") return run(["api", "-X", "DELETE", path]);
  if (/^milestones(?:\/\d+)?$/u.test(rest)) return { ...run(["api", "-X", method, path, ...fieldsOf(body)], (stdout) => parsed(stdout) ?? {}), errorAnswer };
  if ((match = rest.match(/^labels(?:\/(.+))?$/u))) {
    const name = match[1] ? decodeURIComponent(match[1]) : body.name;
    return run(["label", "create", name, "--repo", repo, "--color", body.color, ...given([["--description", body.description]]), ...(method === "PATCH" ? ["--force"] : [])]);
  }
  if (rest === "pulls" && method === "POST") {
    const args = [
      "pr", "create", "--repo", repo, "--base", body.base, "--head", body.head, "--title", body.title, "--body", body.body,
      ...(body.draft ? ["--draft"] : []), ...(body.maintainer_can_modify === false ? ["--no-maintainer-edit"] : []),
    ];
    return run(args, (stdout) => {
      const url = lastLine(stdout).startsWith("http") ? lastLine(stdout) : `https://github.com/${repo}/pull/1`;
      return { html_url: url, number: Number(url.match(/\/pull\/(\d+)/u)?.[1] ?? 1), node_id: "PR_1" };
    });
  }
  if (rest === "issues") {
    const args = [
      "issue", "create", "--repo", repo, "--title", body.title, "--body", body.body,
      ...given([["--milestone", body.milestone && milestoneTitle(body.milestone)]]), ...flags("--label", body.labels), ...flags("--assignee", body.assignees),
    ];
    return run(args, (stdout) => ({ html_url: lastLine(stdout), number: Number(lastLine(stdout).match(/\/issues\/(\d+)/u)?.[1]), labels: labelRows(body.labels), assignees: logins(body.assignees), milestone }));
  }
  if (/^issues\/\d+\/sub_issues(?:\/priority)?$/u.test(rest)) {
    // A failing stub that prints a status line on stdout, as `gh api -i` does, answers that status with an empty body.
    const errorAnswer = (stdout) => {
      const status = stdout?.match(/^HTTP\/[\d.]+ (\d{3})/u)?.[1];
      return status && new Response("", { status: Number(status), headers: { "content-type": "application/json" } });
    };
    return { ...run(["api", "-i", "-X", method, path, ...Object.entries(body).flatMap(([name, value]) => ["-F", `${name}=${value}`])]), errorAnswer };
  }
  if ((match = rest.match(/^issues\/(\d+)\/comments$/u))) return run(["issue", "comment", match[1], "--repo", repo, "--body", body.body], (stdout) => (parsed(stdout)?.html_url ? parsed(stdout) : { html_url: lastLine(stdout) }));
  if (/^issues\/comments\/\d+$/u.test(rest)) return run(["api", "-X", "PATCH", path, "-f", `body=${body.body}`], (stdout) => parsed(stdout) ?? {});
  if (/^pulls\/\d+\/reviews$/u.test(rest)) {
    return run(["api", "-X", "POST", path, "--input", "-"], (stdout) => parsed(stdout) ?? {}, `${JSON.stringify(body)}\n`);
  }
  if ((match = rest.match(/^pulls\/\d+\/comments\/\d+\/replies$/u))) {
    return run(["api", "-X", "POST", path, "--input", "-"], (stdout) => parsed(stdout) ?? {}, `${JSON.stringify(body)}\n`);
  }
  if ((match = rest.match(/^actions\/runs\/(\d+)\/(rerun|rerun-failed-jobs)$/u))) {
    return run(["run", "rerun", match[1], "--repo", repo, ...(match[2] === "rerun" ? [] : ["--failed"])]);
  }
  if ((match = rest.match(/^(issues|pulls)\/(\d+)$/u))) {
    if (method !== "PATCH") return undefined;
    const noun = match[1] === "pulls" ? "pr" : "issue";
    if (body.state) {
      return run([noun, body.state === "closed" ? "close" : "reopen", match[2], "--repo", repo, ...given([["--reason", body.state_reason?.replace("_", " ")]])]);
    }
    return run([noun, "edit", match[2], "--repo", repo, ...given([["--title", body.title], ["--body", body.body], ["--base", body.base], ["--milestone", body.milestone === undefined ? undefined : milestoneTitle(body.milestone)]])], () => ({ milestone }));
  }
  if ((match = rest.match(/^issues\/(\d+)\/(assignees|labels)(?:\/(.+))?$/u))) {
    const kind = match[2] === "labels" ? "label" : "assignee";
    const names = match[3] ? [decodeURIComponent(match[3])] : body[match[2]];
    const left = method === "DELETE" ? [] : names;
    const answer = () => (kind === "label" ? labelRows(left) : { assignees: logins(left) });
    return run(["issue", "edit", match[1], "--repo", repo, ...flags(`--${method === "DELETE" ? "remove" : "add"}-${kind}`, names)], answer);
  }
  return undefined;
}

// Restores the real `fetch`, not the one before a bridge: hooks of a test can run in any order.
export function removeGhBridge() {
  if (FAKE_FETCH in globalThis.fetch) globalThis.fetch = REAL_FETCH;
}

/**
 * The reads and writes of the package in this process answer from a `gh` stub until `removeGhBridge`:
 * `runChild(command, args, env, stdin)` gets the `gh` arguments of each one, and its stdout or stderr becomes
 * the answer of GitHub.
 */
export function installGhBridge(runChild) {
  // Runs that a single run read answered. Its jobs read takes no entry of a sequential stub.
  const singleRuns = new Set();
  const fetch = async (address, { method, body, signal, headers } = {}) => {
    signal?.throwIfAborted();
    const aborted = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    // An abort after the race, or on a route without one, is not an unhandled rejection.
    aborted.catch(() => {});
    const url = new URL(address);
    if (url.href.startsWith(SIGNED_LOG)) return new Response(url.searchParams.get("text"));
    const sent = body ? JSON.parse(body) : {};
    const command = ghWriteOf(method, url, sent, headers?.accept) ?? (method === "GET" || url.pathname === "/graphql" ? ghCommandOf(url, sent) : undefined);
    const jobsOf = url.pathname.match(/\/actions\/runs\/(\d+)\/jobs$/u)?.[1];
    let answer = command && "body" in command ? githubAnswer(command.body) : undefined;
    if (jobsOf && singleRuns.delete(jobsOf)) answer = githubAnswer({ total_count: 0, jobs: [] });
    if (!answer) {
      // A throw of the stub keeps its text: with this code the client neither wraps nor repeats it.
      const run = async () => runChild("gh", command.args, {}, command.stdin);
      const result = command
        ? await Promise.race([run().catch((error) => { throw Object.assign(error, { code: "GH_API_ERROR" }); }), aborted])
        : { code: 1, stderr: `fake GitHub: no gh command for ${method} ${url.pathname}` };
      const message = result.stderr?.trim() || `exit code ${result.code}`;
      // 422 is a status the client neither repeats nor waits for; a used-up limit on a commit check read is a 403.
      // "Something went wrong" is the answer of GitHub that leaves a write open.
      if (command?.singleRun && result.code === 0) singleRuns.add(command.singleRun);
      const status = command?.failStatus?.(message) ?? (url.pathname.includes("/commits/") && message.includes("API rate limit exceeded") ? 403 : message.includes("Something went wrong") ? 500
        : command?.singleRun && message.includes("HTTP 404") ? 404 : 422);
      const errorBody = result.code === 0 ? undefined : command?.errorAnswer?.(result.stdout, message);
      const body = result.code === 0 ? command.answer(result.stdout) : undefined;
      answer = errorBody instanceof Response ? errorBody : body instanceof Response ? body : result.code === 0 ? githubAnswer(body) : errorBody ? githubAnswer(errorBody) : githubAnswer({ message }, status);
    }
    return Object.defineProperty(answer, "url", { value: url.href });
  };
  fetch[FAKE_FETCH] = true;
  globalThis.fetch = fetch;
}

// --- state -----------------------------------------------------------------

export function createGitHubState({ repo, pr, checks }) {
  return { repo, pr, checks, comments: [], reviews: [], threads: [], writes: [] };
}

// --- gh argument layer -----------------------------------------------------

const VIEWER = { login: "viewer", type: "User" };

const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function pickFields(record, args) {
  const fields = flag(args, "--json").split(",");
  const missing = fields.filter((field) => !(field in record));
  if (missing.length > 0) throw new Error(`fake gh: unknown field(s) ${missing.join(",")}: gh ${args.join(" ")}`);
  return Object.fromEntries(fields.map((field) => [field, record[field]]));
}

/** The selection tree of one GraphQL field, without arguments. shortcut: no aliases or fragments; parse them when a query uses one. */
function selectionOf(query, field) {
  const tokens = query.slice(query.indexOf(`${field}(`)).replace(/\([^)]*\)/g, "").match(/\w+|[{}]/g);
  if (tokens[1] !== "{") throw new Error(`fake gh: ${field} has no selection: ${query}`);
  let at = 1;
  const block = () => {
    const tree = {};
    let last;
    for (at += 1; at < tokens.length && tokens[at] !== "}"; at += 1) {
      if (tokens[at] === "{") tree[last] = block();
      else tree[(last = tokens[at])] = null;
    }
    return tree;
  };
  return block();
}

/** Only the selected fields, as GitHub answers: a command that reads an unselected field finds nothing. */
function project(value, tree) {
  if (tree === null || value === null) return value;
  if (Array.isArray(value)) return value.map((entry) => project(entry, tree));
  return Object.fromEntries(Object.entries(tree).map(([key, sub]) => {
    if (!(key in value)) throw new Error(`fake gh: unknown selected field: ${key}`);
    return [key, project(value[key], sub)];
  }));
}

export function answerGh(state, args, stdin) {
  const [group, verb] = args;
  // The deferral comment reads the closing references with a repeated `--json`, which gh adds up.
  if (args.join(" ") === `pr view ${state.pr.number} --repo ${state.repo} --json closingIssuesReferences --json body`) {
    const { closingIssuesReferences, body } = state.pr;
    return { closingIssuesReferences, body };
  }
  // Only `--repo <repo> --json <fields>` and the one `--jq` filter below: another repeated flag or filter stays unknown.
  if (group === "pr" && verb === "view" && args.join(" ") === `pr view ${state.pr.number} --repo ${state.repo} --json files --jq .files[].path`) {
    return state.pr.files.map((file) => `${file.path}\n`).join("");
  }
  if (group === "pr" && verb === "view" && args.length === 7 && args.includes("--json") && flag(args, "--repo") === state.repo && Number(args[2]) === state.pr.number) {
    const reviews = state.reviews.map((review) => ({
      id: review.node_id, author: { login: review.user.login }, authorAssociation: review.author_association,
      state: review.state, body: review.body, submittedAt: review.submitted_at, commit: { oid: review.commit_id },
    }));
    return pickFields({ ...state.pr, reviews, statusCheckRollup: state.checks.map((check) => ({
      __typename: "CheckRun", name: check.name, status: check.status.toUpperCase(), conclusion: check.conclusion.toUpperCase(),
    })) }, args);
  }
  if (args.join(" ") === `pr checks ${state.pr.number} --repo ${state.repo} --json bucket,state,name,workflow`) {
    return state.checks.map((check) => ({ bucket: check.conclusion === "success" ? "pass" : "fail", state: check.conclusion.toUpperCase(), name: check.name, workflow: "ci" }));
  }
  // No Gate evidence workflow runs on this repository.
  if (args.join(" ") === `run list --repo ${state.repo} --workflow gate-evidence.yml --commit ${state.pr.headRefOid} --limit 100 --json databaseId,status,conclusion`) return [];
  const page = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const inPr = (body) => ({ data: { repository: { pullRequest: body } } });
  if (group === "api" && verb === "graphql") {
    const query = args.find((arg) => arg.startsWith("query=")) ?? stdin;
    const [owner, name] = state.repo.split("/");
    const target = [`owner=${owner}`, `name=${name}`, `pr=${state.pr.number}`].every((field) => args.includes(field));
    const byId = (list, id) => {
      const found = list.find((entry) => args.includes(`${id}=${entry.node_id ?? entry.id}`));
      if (!found) throw new Error(`fake gh: mutation of an unknown node: gh ${args.join(" ")}`);
      return found;
    };
    if (query.includes("minimizeComment(")) {
      const review = byId(state.reviews, "id");
      review.minimized = true;
      state.writes.push({ type: "minimize", review: review.node_id });
      return { data: { minimizeComment: { minimizedComment: { isMinimized: true } } } };
    }
    if (query.includes("resolveReviewThread(") && !query.includes("unresolveReviewThread(")) {
      const thread = byId(state.threads, "threadId");
      thread.isResolved = true;
      state.writes.push({ type: "resolve", thread: thread.id });
      return { data: { resolveReviewThread: { thread: { id: thread.id, isResolved: true } } } };
    }
    if (target && query.includes("reviewThreads(") && !query.includes("mutation")) return inPr({ reviewThreads: project(page(state.threads), selectionOf(query, "reviewThreads")) });
    if (target && query.includes("reviews(first:100){nodes{id isMinimized viewerDidAuthor body}}")) {
      return inPr({ reviews: page(state.reviews.map((review) => ({
        id: review.node_id, isMinimized: review.minimized === true, viewerDidAuthor: review.user.login === VIEWER.login, body: review.body,
      }))) });
    }
    if (args.includes(`number=${state.pr.number}`) && /^query=query(?: ReadyPr)?\(\$owner:String!, \$name:String!, \$(?:number|pr):Int!\)\s*\{\s*repository\([^)]*\)\s*\{\s*pullRequest\(number:\s*\$(?:number|pr)\)\s*\{\s*(?:id,?\s+)?isDraft\b/.test(query)) {
      const { isDraft, headRefOid, baseRefOid, baseRefName, state: prState, mergeStateStatus, title, body, closingIssuesReferences } = state.pr;
      return inPr({ id: "PR_1", isDraft, headRefOid, baseRefOid, baseRefName, state: prState, mergeStateStatus, title, body,
        closingIssuesReferences: page(closingIssuesReferences) });
    }
    if (query.includes("convertPullRequestToDraft(") && args.includes("pullRequestId=PR_1")) {
      state.pr.isDraft = true;
      state.writes.push({ type: "draft" });
      return { data: { convertPullRequestToDraft: { pullRequest: { id: "PR_1", isDraft: true } } } };
    }
  }
  const reply = args.join(" ").match(`^api -X POST repos/${state.repo}/pulls/${state.pr.number}/comments/(\\d+)/replies --input -$`);
  if (group === "api" && reply) {
    const thread = state.threads.find((entry) => entry.comments.nodes[0].databaseId === Number(reply[1]));
    if (!thread) throw new Error(`fake gh: reply to an unknown comment: ${reply[1]}`);
    const n = 100 + state.writes.length;
    const comment = { ...thread.comments.nodes[0], id: `PRRC_${n}`, databaseId: n, body: JSON.parse(stdin).body };
    thread.comments.nodes.push(comment);
    state.writes.push({ type: "reply", thread: thread.id, body: comment.body });
    return { id: n, node_id: comment.id, html_url: `${state.pr.url}#discussion_r${n}`, body: comment.body, in_reply_to_id: Number(reply[1]), user: VIEWER };
  }
  if (group === "api" && args.join(" ") === `api -X POST repos/${state.repo}/pulls/${state.pr.number}/reviews --input -`) {
    const { commit_id, body, event, comments } = JSON.parse(stdin);
    if (event !== "COMMENT" || commit_id !== state.pr.headRefOid) throw new Error(`fake gh: unsupported review: ${stdin}`);
    const id = state.reviews.length + 1;
    const review = {
      id, node_id: `PRR_${id}`, body, commit_id, state: "COMMENTED", submitted_at: "2026-01-01T00:00:00Z",
      html_url: `${state.pr.url}#pullrequestreview-${id}`, user: VIEWER, author_association: "OWNER",
    };
    state.reviews.push(review);
    // Each inline comment opens one thread.
    for (const comment of comments ?? []) {
      const n = state.threads.length + 1;
      state.threads.push({
        id: `PRRT_${n}`, isResolved: false, isOutdated: false, path: comment.path, line: comment.line,
        comments: { pageInfo: { hasNextPage: false }, nodes: [{
          id: `PRRC_${n}`, databaseId: n, body: comment.body, createdAt: review.submitted_at, authorAssociation: "OWNER", viewerDidAuthor: true,
          pullRequestReview: { id: review.node_id, body, state: review.state }, author: { login: VIEWER.login, __typename: VIEWER.type },
        }] },
      });
    }
    state.writes.push({ type: "review", commit_id, body, comments });
    return review;
  }
  if (group === "api" && args.length === 6 && args.slice(1, 5).join(" ") === `-X POST repos/${state.repo}/issues/${state.pr.number}/comments -f` && args[5].startsWith("body=")) {
    const id = 500 + state.comments.length;
    const comment = {
      id, node_id: `IC_${id}`, body: args[5].slice("body=".length), user: VIEWER, author_association: "OWNER",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", html_url: `${state.pr.url}#issuecomment-${id}`,
    };
    state.comments.push(comment);
    state.writes.push({ type: "comment", body: comment.body });
    return comment;
  }
  if (args.join(" ") === `pr merge ${state.pr.number} --repo ${state.repo} --squash --match-head-commit ${state.pr.headRefOid}`) {
    if (state.pr.isDraft || state.pr.state !== "OPEN") throw new Error("fake gh: merge of a draft or non-open pull request");
    state.pr.state = "MERGED";
    state.pr.mergeCommit = { oid: state.pr.headRefOid };
    state.writes.push({ type: "merge", headSha: state.pr.headRefOid });
    return { sha: state.pr.mergeCommit.oid };
  }
  // `issue comment` on the pull request number is what the typed comment write sends.
  if (args.length === 7 && ["pr", "issue"].some((group) => args.join(" ").startsWith(`${group} comment ${state.pr.number} --repo ${state.repo} --body `))) {
    state.writes.push({ type: "comment", body: args[6] });
    return `${state.pr.url}#issuecomment-${500 + state.writes.length}\n`;
  }
  if (args.join(" ") === `pr ready ${state.pr.number} --repo ${state.repo}`) {
    state.pr.isDraft = false;
    state.writes.push({ type: "ready" });
    return "";
  }
  // No workflow artifacts.
  if (args.join(" ") === `api repos/${state.repo}/actions/artifacts?name=head-declared-keys-${state.pr.headRefOid}&per_page=100`) return { total_count: 0, artifacts: [] };
  // REST reads: only paging flags, so no write can match.
  const paths = args.slice(1).filter((arg) => !["--paginate", "--slurp"].includes(arg));
  if (group === "api" && paths.length === 1) {
    const commit = `repos/${state.repo}/commits/${state.pr.headRefOid}`;
    const reads = {
      user: VIEWER,
      [`repos/${state.repo}/pulls/${state.pr.number}`]: {
        number: state.pr.number, state: state.pr.state.toLowerCase(), draft: state.pr.isDraft, title: state.pr.title, body: state.pr.body, user: state.pr.author,
        head: { sha: state.pr.headRefOid, ref: state.pr.headRefName }, base: { sha: state.pr.baseRefOid, ref: state.pr.baseRefName },
      },
      [`${commit}/status`]: { state: "success", statuses: [] },
      [`${commit}/check-runs`]: { total_count: state.checks.length, check_runs: state.checks },
      // The replaced-run rule reads these; no workflow run exists.
      [`${commit}/check-suites`]: { total_count: 0, check_suites: [] },
      [`repos/${state.repo}/actions/runs?head_sha=${state.pr.headRefOid}`]: { total_count: 0, workflow_runs: [] },
      [`repos/${state.repo}/issues/${state.pr.number}/comments`]: state.comments,
      [`repos/${state.repo}/pulls/${state.pr.number}/reviews`]: state.reviews,
      [`repos/${state.repo}/pulls/${state.pr.number}/files`]: state.pr.files.map(({ path: filename, ...file }) => ({ filename, ...file })),
    };
    const route = paths[0].replace(/[?&]per_page=\d+$/, "");
    if (route in reads) return args.includes("--slurp") ? [reads[route]] : reads[route];
    if (route === `repos/${state.repo}/pulls/${state.pr.number}/requested_reviewers`) return { users: [], teams: [] };
  }
  throw new Error(`fake gh: unknown call: gh ${args.join(" ")}${stdin ? `\nstdin: ${stdin.slice(0, 2000)}` : ""}`);
}

// --- process boundary ------------------------------------------------------

export function installFakeGh(dir, state) {
  const statePath = path.join(dir, "github-state.json");
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
  const unknownPath = unknownCallsPath(statePath);
  writeFileSync(unknownPath, "");
  const gh = path.join(binDir, "gh");
  writeFileSync(gh, `#!/usr/bin/env node\nimport(${JSON.stringify(import.meta.url)}).then((fake) => fake.runFakeGh(${JSON.stringify(statePath)}));\n`);
  chmodSync(gh, 0o755);
  return {
    binDir,
    ghPath: gh,
    read:() => ({
      ...JSON.parse(readFileSync(statePath, "utf8")),
      unknown: readFileSync(unknownPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    }),
    // What happens on GitHub outside the commands under test, such as a push or a human review.
    update: (change) => {
      const next = JSON.parse(readFileSync(statePath, "utf8"));
      change(next);
      writeFileSync(statePath, JSON.stringify(next));
    },
  };
}

// A file of its own, appended to, so that a parallel state write cannot lose an entry.
const unknownCallsPath = (statePath) => `${statePath}.unknown`;

export function runFakeGh(statePath) {
  const args = process.argv.slice(2);
  const stdin = args.includes("-") ? readFileSync(0, "utf8") : "";
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  let before = JSON.stringify(state);
  let code = 0;
  let out = "";
  try {
    // As on GitHub, a push moves the head of the pull request.
    if (state.originGitDir) {
      const refs = ["--git-dir", state.originGitDir, "rev-parse", state.pr.headRefName, state.pr.baseRefName];
      [state.pr.headRefOid, state.pr.baseRefOid] = execFileSync("git", refs, { encoding: "utf8", timeout: 30_000 }).trim().split("\n");
      before = JSON.stringify(state);
    }
    out = answerGh(state, args, stdin);
  } catch (error) {
    appendFileSync(unknownCallsPath(statePath), `${JSON.stringify(args.join(" "))}\n`);
    process.stderr.write(`${error.message}\n`);
    code = 1;
  }
  // Only a changed state is written, so parallel reads cannot drop a write.
  // shortcut: two parallel writes keep the last one; lock the file when a command writes in parallel.
  if (JSON.stringify(state) !== before) {
    writeFileSync(`${statePath}.${process.pid}`, JSON.stringify(state));
    renameSync(`${statePath}.${process.pid}`, statePath);
  }
  process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
  process.exitCode = code;
}
