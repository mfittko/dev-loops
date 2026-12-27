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
export function fakeGitHubFetch(source) {
  const requests = [];
  const fetch = async (address, { method, body } = {}) => {
    const url = new URL(address);
    requests.push(`${method} ${url.pathname}${url.search}`);
    const key = `${method} ${url.pathname}`;
    const routes = typeof source === "function" ? source() : source;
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

const FAKE_FETCH = Symbol.for("dev-loops.fake-github");

/**
 * Every gh-wire client of this process answers from `routes` until `restore`: no login, no pacing and no
 * request leaves the process. `routes` as for `fakeGitHubFetch`, or a function that returns them.
 */
export function installFakeGitHub(routes) {
  const real = globalThis.fetch;
  const { fetch, requests } = fakeGitHubFetch(routes);
  fetch[FAKE_FETCH] = true;
  globalThis.fetch = fetch;
  return { requests, restore: () => { globalThis.fetch = real; } };
}

// An issue in the shape of `gh issue view --json`, with a value for every field.
const issueNode = ({ labels = [], assignees = [], comments = [], ...issue }) => ({
  author: { login: "viewer" }, body: "", closed: false, closedAt: null, createdAt: "2026-01-01T00:00:00Z", id: `I_${issue.number}`,
  milestone: null, state: "OPEN", title: "", updatedAt: "2026-01-01T00:00:00Z", url: `https://github.com/o/r/issues/${issue.number}`,
  ...issue,
  labels: { nodes: labels.map((label) => ({ id: `L_${label.name}`, description: "", color: "000000", ...label })) },
  assignees: { nodes: assignees.map((user) => ({ id: `U_${user.login}`, name: "", databaseId: 1, ...user })) },
  comments: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: comments.map((comment, at) => ({
      id: `IC_${at}`, author: { login: "viewer" }, authorAssociation: "OWNER", body: "", createdAt: "2026-01-01T00:00:00Z",
      includesCreatedEdit: false, isMinimized: false, minimizedReason: null, reactionGroups: [], url: "u", viewerDidAuthor: false,
      ...comment,
    })),
  },
});

const pageOf = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

/**
 * The routes of the CI and issue reads of one repository, from plain data. `pr` is `{ number, headRefOid }`
 * with `rollup` as its check names. `checkRuns`, `statuses`, `suites` and `runs` belong to every commit,
 * or are a function of the commit. A missing list is empty. `issues` are shaped as `gh issue view --json`.
 */
export function githubReadRoutes({ repo, pr, rollup = [], checkRuns = [], statuses = [], suites = [], runs = [], issues = [], commits = [] }) {
  const graphql = (_url, { query, variables }) => {
    if (query.includes("statusCheckRollup")) {
      if (variables.pr !== pr?.number) return githubAnswer({ errors: [{ message: `fake GitHub: no pull request ${variables.pr}` }] });
      const contexts = pageOf(rollup.map((name) => ({ __typename: "CheckRun", name })));
      return { data: { repository: { pullRequest: { headRefOid: pr.headRefOid, commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] } } } } };
    }
    if (query.includes("issueOrPullRequest(")) {
      const issue = issues.find((entry) => entry.number === variables.number);
      return issue
        ? { data: { repository: { issue: issueNode(issue) } } }
        : { data: { repository: { issue: null } }, errors: [{ message: `Could not resolve to an issue or pull request with the number of ${variables.number}.` }] };
    }
    const nodes = pageOf(issues.map(issueNode));
    return query.includes("search(") ? { data: { search: nodes } } : { data: { repository: { issues: nodes } } };
  };
  const routes = { "POST /graphql": graphql };
  if (pr) routes[`GET /repos/${repo}/pulls/${pr.number}`] = { head: { sha: pr.headRefOid } };
  for (const sha of new Set([...commits, ...(pr ? [pr.headRefOid] : [])])) {
    const commit = `GET /repos/${repo}/commits/${sha}`;
    const rows = (list) => (typeof list === "function" ? list(sha) : list);
    routes[`${commit}/check-runs`] = () => ({ check_runs: rows(checkRuns) });
    routes[`${commit}/status`] = () => ({ statuses: rows(statuses) });
    routes[`${commit}/check-suites`] = () => ({ check_suites: rows(suites) });
  }
  routes[`GET /repos/${repo}/actions/runs`] = (url) => ({ workflow_runs: typeof runs === "function" ? runs(url.searchParams.get("head_sha")) : runs });
  return routes;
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
  // Only `--repo <repo> --json <fields>` and the one `--jq` filter below: a repeated flag or another filter stays unknown.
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
    if (args.includes(`number=${state.pr.number}`) && /^query=query\(\$owner:String!, \$name:String!, \$number:Int!\)\s*\{\s*repository\([^)]*\)\s*\{\s*pullRequest\(number:\s*\$number\)\s*\{\s*id,?\s+isDraft\b/.test(query)) {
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
    return "";
  }
  if (args.length === 7 && args.join(" ").startsWith(`pr comment ${state.pr.number} --repo ${state.repo} --body `)) {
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
      [`repos/${state.repo}/issues/${state.pr.number}/comments`]: state.comments,
      [`repos/${state.repo}/pulls/${state.pr.number}/reviews`]: state.reviews,
      [`repos/${state.repo}/pulls/${state.pr.number}/files`]: state.pr.files.map(({ path: filename, ...file }) => ({ filename, ...file })),
    };
    const route = paths[0].replace(/\?per_page=\d+$/, "");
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
    read: () => ({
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
