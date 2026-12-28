/**
 * The pull request, review thread and CI writes. They hold no dev-loops rule: a caller applies its
 * guards first and then calls the write. This module imports only the `gh` transport.
 */

import { gitEnvNoDirOverrides } from "../loop/git-env.mts";
import { parseJsonText } from "./gh.mts";
import { spawnRecorded } from "./gh-call-log.mts";
import { takeGhSlot } from "./gh-throttle.mts";
import { assertGhSuccess, runChild as defaultRunChild } from "./run-child.mts";
import { assertGithubWriteStubbedInTestMode } from "./test-mode-write-guard.mts";

// captureStdout tees gh's stdout to a buffer (still writing it straight through to
// process.stdout, unbuffered) so the PR URL can be parsed once gh exits, without
// changing what a caller/terminal sees. When captureStdout is false, stdout is
// inherited unchanged.
export function spawnCreatePr(ghArgs, { ghCommand = "gh", env = process.env } = {}, { captureStdout = false } = {}) {
  // Spawn-based helper: no in-process `run` seam, so pass undefined (treated as
  // the live executor). In test mode this fails closed unless gh is stubbed at
  // the process boundary (writeGhStub sets DEV_LOOPS_GH_STUB).
  assertGithubWriteStubbedInTestMode(undefined, "pr create", { env });
  return (ghCommand === "gh" ? takeGhSlot({ env }) : Promise.resolve()).then(() => new Promise((resolve, reject) => {
    // `gh pr create` never reads stdin (body comes from --body/--body-file), so
    // the captured path ignores it rather than inheriting: inheriting a
    // never-closing stdin (e.g. an in-process test runner) would hang any child
    // that waits for stdin to end.
    const child = spawnRecorded(ghCommand, ghArgs, {
      env: gitEnvNoDirOverrides(env),
      stdio: captureStdout ? ["ignore", "pipe", "pipe"] : ["inherit", "inherit", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stderr.setEncoding("utf8");
    if (captureStdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        process.stdout.write(chunk);
      });
    }
    // Tee stderr: the caller still sees it unchanged, and the returned copy lets the caller spot the GraphQL error.
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: typeof code === "number" ? code : 1, stdout, stderr });
    });
  }));
}

function buildEditArgs({ repo, pr, title, body, addAssignees = [], removeAssignees = [], milestone, base }) {
  const args = ["pr", "edit", String(pr), "--repo", repo];
  const edited = [];
  if (title !== undefined) {
    args.push("--title", title);
    edited.push("title");
  }
  // The caller passes the body text it checked; forward it inline so gh never
  // re-reads a caller path (or an exhausted stdin) whose bytes could differ.
  if (body !== undefined) {
    args.push("--body", body);
    edited.push("body");
  }
  for (const u of addAssignees) {
    args.push("--add-assignee", u);
  }
  if (addAssignees.length > 0) edited.push("add-assignee");
  for (const u of removeAssignees) {
    args.push("--remove-assignee", u);
  }
  if (removeAssignees.length > 0) edited.push("remove-assignee");
  if (milestone !== undefined) {
    args.push("--milestone", milestone);
    edited.push("milestone");
  }
  if (base !== undefined) {
    args.push("--base", base);
    edited.push("base");
  }
  return { args, edited };
}

/** An error with `unconfirmed: true` means the edit may have landed: read the PR before a retry. */
export async function editPullRequest(edit, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "pr edit", { env });
  const { repo, pr, body } = edit;
  const { args, edited } = buildEditArgs(edit);
  const result = await runChild(ghCommand, args, env);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    const error = new Error(`gh pr edit failed: ${detail}`);
    if (!detail.includes("Something went wrong")) throw error;
    // GitHub can land the write and still return this error: read a body-only edit back once before reporting a failure.
    if (edited.length === 1 && edited[0] === "body") {
      const view = await runChild(ghCommand, ["pr", "view", String(pr), "--repo", repo, "--json", "body"], env).catch(() => null);
      let live;
      try { live = view?.code === 0 ? JSON.parse(view.stdout).body : undefined; } catch { live = undefined; }
      const normalize = (text) => text.replace(/\r\n/gu, "\n").trimEnd();
      if (typeof live === "string" && normalize(live) === normalize(body)) {
        return { ok: true, repo, pr, edited, readBack: true };
      }
    }
    throw Object.assign(error, { unconfirmed: true });
  }
  return { ok: true, repo, pr, edited };
}

async function runPrStateWrite(verb, { repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, `pr ${verb}`, { env });
  assertGhSuccess(await runChild(ghCommand, ["pr", verb, String(pr), "--repo", repo], env), `gh pr ${verb}`);
}

export const closePullRequest = (target, runtime) => runPrStateWrite("close", target, runtime);
export const reopenPullRequest = (target, runtime) => runPrStateWrite("reopen", target, runtime);

const CONVERT_TO_DRAFT_MUTATION = [
  "mutation($pullRequestId:ID!) {",
  "  convertPullRequestToDraft(input: {pullRequestId: $pullRequestId}) {",
  "    pullRequest {",
  "      id",
  "      isDraft",
  "    }",
  "  }",
  "}",
].join("\n");
const PR_ID_QUERY = [
  "query($owner:String!, $name:String!, $number:Int!) {",
  "  repository(owner: $owner, name: $name) {",
  "    pullRequest(number: $number) {",
  "      id",
  "      isDraft",
  "    }",
  "  }",
  "}",
].join("\n");

async function resolvePrNodeId({ repo, pr }, { env, ghCommand, runChild }) {
  const [owner, name] = repo.split("/");
  const result = await runChild(ghCommand, [
    "api", "graphql",
    "-f", "query=" + PR_ID_QUERY,
    "-f", `owner=${owner}`,
    "-f", `name=${name}`,
    "-F", `number=${pr}`,
  ], env);
  if (result.code !== 0) {
    throw new Error(
      `Failed to resolve PR node ID for #${pr}: ${result.stderr.trim() || `exit code ${result.code}`}`
    );
  }
  const payload = parseJsonText(result.stdout, {
    label: `gh api graphql (resolvePrNodeId for #${pr})`,
  });
  const prData = payload?.data?.repository?.pullRequest;
  if (!prData?.id) {
    throw new Error(`Could not resolve PR node ID for #${pr}`);
  }
  return { id: prData.id, isDraft: prData.isDraft };
}

/** `alreadyDraft: true` means no write happened. */
export async function convertPullRequestToDraft({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "pr draft", { env });
  const resolvedPr = await resolvePrNodeId({ repo, pr }, { env, ghCommand, runChild });
  if (resolvedPr.isDraft === true) {
    return {
      ...resolvedPr,
      alreadyDraft: true,
    };
  }
  const result = await runChild(ghCommand, [
    "api", "graphql",
    "-f", "query=" + CONVERT_TO_DRAFT_MUTATION,
    "-F", `pullRequestId=${resolvedPr.id}`,
  ], env);
  if (result.code !== 0) {
    throw new Error(
      `Failed to convert PR #${pr} to draft: ${result.stderr.trim() || `exit code ${result.code}`}`
    );
  }
  const payload = parseJsonText(result.stdout, {
    label: `gh api graphql (convertPullRequestToDraft #${pr})`,
  });
  const converted = payload?.data?.convertPullRequestToDraft?.pullRequest;
  if (converted?.isDraft !== true) {
    throw new Error(`PR #${pr} was not set to draft state after mutation`);
  }
  return {
    ...converted,
    alreadyDraft: false,
  };
}

export async function markPullRequestReady({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "pr ready", { env });
  const result = await runChild(ghCommand, [
    "pr", "ready", String(pr),
    "--repo", repo,
  ], env);
  if (result.code !== 0) {
    throw new Error(
      `Failed to mark PR #${pr} ready: ${result.stderr?.trim() || `exit code ${result.code}`}`
    );
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from gh: ${text.trim() || "<empty>"}`);
  }
}

function parseReplyPayload(payload) {
  const replyId = payload?.id;
  const replyUrl = payload?.html_url;
  if (!Number.isFinite(replyId) || typeof replyUrl !== "string" || replyUrl.trim().length === 0) {
    throw new Error("Reply payload from gh did not include both id and html_url");
  }
  return {
    replyId,
    replyUrl,
  };
}

export async function postReply(
  { repo, pr, commentId, body },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {},
) {
  assertGithubWriteStubbedInTestMode(runChild, "review thread reply", { env });
  const result = await runChild(
    ghCommand,
    [
      "api",
      "-X",
      "POST",
      `repos/${repo}/pulls/${pr}/comments/${commentId}/replies`,
      "--input",
      "-",
    ],
    env,
    `${JSON.stringify({ body })}\n`,
  );
  assertGhSuccess(result);
  return parseReplyPayload(parseJson(result.stdout));
}

const RESOLVE_REVIEW_THREAD_MUTATION = [
  "mutation($threadId: ID!) {",
  "  resolveReviewThread(input: { threadId: $threadId }) {",
  "    thread {",
  "      id",
  "      isResolved",
  "    }",
  "  }",
  "}",
].join("\n");

export async function resolveThread(threadId, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "review thread resolve", { env });
  const result = await runChild(
    ghCommand,
    [
      "api",
      "graphql",
      "--field",
      `threadId=${threadId}`,
      "--field",
      `query=${RESOLVE_REVIEW_THREAD_MUTATION}`,
    ],
    env,
  );
  assertGhSuccess(result);
  const thread = parseJson(result.stdout)?.data?.resolveReviewThread?.thread;
  if (!thread?.isResolved) {
    throw new Error(`Review thread did not resolve successfully: ${threadId}`);
  }
  return thread;
}

export async function rerunWorkflowRun({ repo, runId, failedOnly }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  assertGithubWriteStubbedInTestMode(runChild, "run rerun", { env });
  const result = await runChild(ghCommand, ["run", "rerun", String(runId), "--repo", repo, ...(failedOnly ? ["--failed"] : [])], env);
  if (result.code !== 0) throw new Error(`Failed to re-run CI run ${runId}: ${result.stderr.trim() || `exit code ${result.code}`}`);
}
