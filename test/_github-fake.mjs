/**
 * One fake GitHub for round tests. `createGitHubState` owns the state object.
 * `answerGh` is the thin layer that answers `gh` arguments from it; an unknown
 * call fails. `installFakeGh` puts both behind a `gh` executable on PATH, with
 * the state in a JSON file so that separate command processes share it.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import path from "node:path";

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
  const page = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
  const inPr = (body) => ({ data: { repository: { pullRequest: body } } });
  if (group === "api" && verb === "graphql") {
    const query = args.find((arg) => arg.startsWith("query=")) ?? stdin;
    const [owner, name] = state.repo.split("/");
    const target = [`owner=${owner}`, `name=${name}`, `pr=${state.pr.number}`].every((field) => args.includes(field));
    if (target && query.includes("reviewThreads(") && !query.includes("mutation")) return inPr({ reviewThreads: page(state.threads) });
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
  // REST reads: only paging flags, so no write can match.
  const paths = args.slice(1).filter((arg) => !["--paginate", "--slurp"].includes(arg));
  if (group === "api" && paths.length === 1) {
    const commit = `repos/${state.repo}/commits/${state.pr.headRefOid}`;
    const reads = {
      user: VIEWER,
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
  };
}

// A file of its own, appended to, so that a parallel state write cannot lose an entry.
const unknownCallsPath = (statePath) => `${statePath}.unknown`;

export function runFakeGh(statePath) {
  const args = process.argv.slice(2);
  const stdin = args.includes("-") ? readFileSync(0, "utf8") : "";
  const before = readFileSync(statePath, "utf8");
  const state = JSON.parse(before);
  let code = 0;
  let out = "";
  try {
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
