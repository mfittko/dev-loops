#!/usr/bin/env node
import { setTimeout as delay } from "node:timers/promises";
import { isDirectCliRun, parseReviewThreads } from "../_core-helpers.mts";
import { parsePositiveInteger, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { parseCliTokens, type OptionSpec } from "@dev-loops/core/cli/primitives";
import { fetchGithubReviewThreadsPayload } from "./capture-review-threads.mts";
import { WAIT_CAP_MS, capWait, pendingFields, resolveTimeoutMs, scriptCommand } from "../lib/timeout-flag.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { isSanctionedCopilotReviewerLogin, isTrustedGraphqlComment } from "@dev-loops/core/github/comment-trust";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_REVIEW_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
import { assertWaitClaimLive, ensureAsyncRunnerOwnership } from "../loop/_pr-runner-coordination.mts";
import { resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { waitWithHeartbeat } from "./_watch-heartbeat.mts";
import { loadCommentTrustConfig, TRUST_REFUSAL }from "./_comment-trust-config.mts";
import { queryPrTextNode, readPrGateFacts } from "@dev-loops/core/github/pr-reads";
import { summarizeCopilotReviews } from "@dev-loops/core/github/copilot-helpers";
import { resolveCopilotReviewRequestStatus } from "../loop/_copilot-review-request-status.mts";

const USAGE = `Usage: probe-copilot-review.mjs --repo <owner/name> --pr <number> [--timeout <seconds>]
Poll for fresh Copilot review activity on a GitHub pull request.
Required:
  --repo <owner/name>           Repository slug (e.g. owner/repo)
  --pr <number>                 Pull request number
Options:
  --timeout <seconds>           Total watch budget in seconds (default ${COPILOT_REVIEW_WAIT_TIMEOUT_MS / 1000}, i.e. ${COPILOT_REVIEW_WAIT_TIMEOUT_MS / 60_000} min;
                                0 = single immediate check, no wait — returns "idle" if
                                no fresh activity). For a quick non-watch thread/state
                                read without entering the watch loop, pass 0 here or use
                                'dev-loops gate capture-threads'.
One call waits at most ${WAIT_CAP_MS / 1000} seconds (GATE-EXEC-BOUNDED-WAIT-CAP); a longer --timeout returns
"timeout" with outcome "pending" and a "reissue" command (carrying the internal --baseline-ids
and the remaining --timeout); run it. --concise prints the outcome and the reissue line too.
Output (stdout, JSON):
  { "ok": true, "status": "changed"|"timeout"|"idle"|"no_review_pending", "repo": "...", "pr": N,
    "attempts": N, "newComments": [...], "newReviews": [...], "newIssueComments": [...] }
Concise mode:
  --concise, --summary      Human-readable summary: status, attempts, new-activity
                            counts, AND the current round's new Copilot comment bodies.
${JQ_OUTPUT_USAGE}
Activity statuses:
  changed           Fresh Copilot review activity found (check newComments/newReviews/newIssueComments)
  timeout           Watch period elapsed with no fresh Copilot activity
  idle              Zero-timeout (--timeout 0) single check found no change
  no_review_pending On the first poll of a multi-poll watch, no Copilot review is outstanding
                     (no requested_reviewers entry, no PENDING review) and no fresh activity
                     was found: no review can arrive, so the probe returns at once, with zero
                     poll delay, instead of spending the rest of --timeout (see the
                     no_review_pending watch-status bullet in
                     skills/copilot-pr-followup/SKILL.md). Do not re-enter a wait seam;
                     refresh canonical handoff state with node <dev-loops-package-root>/cli/index.mjs
                     loop handoff --repo <owner/name> --pr <number> --watch-status changed, then
                     follow gate coordination's nextAction.
Diagnostic output (stderr):
  Progress/heartbeat (during watch, --timeout > 0):
    { "ok": true, "type": "watch_heartbeat", "elapsedMs": N, "totalBudgetMs": N, "poll": N, "maxPolls": N }
  Heartbeat contract: watch-shaped runs (--timeout > 0) emit watch_heartbeat lines to
    stderr roughly every 45s as a liveness signal. Agents MUST NOT suppress stderr
    (e.g. 2>/dev/null) on watch-shaped invocations — suppressing heartbeats makes a
    legitimate watch look like a stall. Use --timeout 0 for a non-watch single check.
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  GitHub/runtime failures:
    { "ok": false, "error": "..." }
  An expired own runner claim stops a watch (--timeout > 0, exit 1); "recovery" is the claim command:
    { "ok": false, "error": "...", "recovery": "..." }
  A claim file that cannot be read stops the watch of a caller with a run id too; "recovery" names
  the file and the claim command.
Exit codes:
  0  Success
  1  Argument error or GitHub failure
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const COPILOT_ACTIVITY_QUERY_LINES = [
  "query($owner: String!, $name: String!, $pr: Int!) {",
  "  repository(owner: $owner, name: $name) {",
  "    pullRequest(number: $pr) {",
  "      reviews(last: 100) {",
  "        nodes {",
  "          id",
  "          body",
  "          authorAssociation",
  "          viewerDidAuthor",
  "          author {",
  "            login",
  "            __typename",
  "          }",
  "        }",
  "      }",
  "      comments(last: 100) {",
  "        nodes {",
  "          id",
  "          body",
  "          authorAssociation",
  "          viewerDidAuthor",
  "          author {",
  "            login",
  "            __typename",
  "          }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
];
const COPILOT_ACTIVITY_QUERY = COPILOT_ACTIVITY_QUERY_LINES.join("\n");
const BASELINE_KINDS = ["reviewThreadComments", "reviews", "issueComments"] as const;
const OPTIONS: Record<string, OptionSpec> = {
  ...COMMAND_OPTIONS,
  repo: { type: "string" },
  pr: { type: "string" },
  timeout: { type: "string" },
  concise: { type: "boolean", inline: "ignore" },
  summary: { type: "boolean", inline: "ignore" },
  "baseline-ids": { type: "string" },
};
/** One review, issue comment or thread comment. A carried baseline holds the id only. */
interface ActivityItem { id: string; threadId?: string; authorLogin?: string; body?: string }
interface Activity { reviewThreadComments: ActivityItem[]; reviews: ActivityItem[]; issueComments: ActivityItem[] }
interface Target { repo: string; pr: number }
interface WatchInput extends Target { timeoutMs: number; pollIntervalMs: number; baseline?: Activity }
interface WatchOptions extends OutputOptions, WatchInput { help: boolean; concise: boolean }
interface OwnershipRequest extends Target { env: NodeJS.ProcessEnv; cwd: string; claimIfMissing: boolean; requireExisting: boolean }
interface Runtime { env: NodeJS.ProcessEnv; ghCommand: string; runChild: typeof defaultRunChild }
interface WatchDeps extends Partial<Runtime> {
  delayImpl?: (ms: number) => Promise<unknown>;
  now?: () => number;
  ensureOwnershipImpl?: (request: OwnershipRequest) => Promise<unknown>;
  onBaseline?: (baseline: Activity) => void;
}
interface ProbeResult extends Target {
  ok: boolean;
  status: string;
  attempts: number;
  newComments: ActivityItem[];
  newReviews: ActivityItem[];
  newIssueComments: ActivityItem[];
  outcome?: string;
  remainingTimeoutSeconds?: number;
  reissue?: string;
}
export function parseWatchCliArgs(argv: string[]): WatchOptions {
  const badBaseline = `--baseline-ids must be a JSON object of id arrays (${BASELINE_KINDS.join(", ")})`;
  // A --baseline-ids without its value gets the same text as a malformed one.
  const parseError = (message: string) => Object.assign(new Error(message === "Missing value for --baseline-ids" ? badBaseline : message), { usage: USAGE });
  // A removed flag has its own text; a --help before it still wins.
  if (argv.find((arg) => /^(?:--help|-h|--poll-interval-ms(?:=.*)?)$/su.test(arg))?.startsWith("--poll")) {
    throw parseError("--poll-interval-ms has been removed. The poll interval is a centralized policy constant. Omit the flag.");
  }
  // parseCliTokens keeps the `^--` value check, so `--timeout -1` still reaches the timeout refusal.
  const { values } = parseCliTokens(argv, OPTIONS, parseError, { help: true });
  const options: Omit<WatchOptions, "repo" | "pr"> & { repo?: string; pr?: number } = {
    help: values.get("help") === true,
    repo: values.get("repo")?.trim(),
    pr: undefined,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: COPILOT_REVIEW_WAIT_TIMEOUT_MS,
    concise: values.has("concise") || values.has("summary"),
    jq: values.get("jq"),
    silent: values.has("silent"),
    fields: values.get("fields"),
  };
  // cast: a help run reads no repository and no PR number; every other run has both after the checks below.
  if (options.help) return options as WatchOptions;
  if (values.has("pr")) options.pr = parsePositiveInteger(values.get("pr"), "--pr", parseError);
  if (values.has("baseline-ids")) {
    // Internal: a re-issued capped wait carries the first call's baseline activity ids.
    try {
      const ids = JSON.parse(values.get("baseline-ids"));
      const items = (kind: keyof Activity): ActivityItem[] => ids[kind].map((id: unknown) => {
        if (typeof id !== "string" || id === "") throw new TypeError("baseline id must be a non-empty string");
        return { id };
      });
      options.baseline = { reviewThreadComments: items("reviewThreadComments"), reviews: items("reviews"), issueComments: items("issueComments") };
    } catch {
      throw parseError(badBaseline);
    }
  }
  try {
    options.timeoutMs = resolveTimeoutMs({ timeout: values.get("timeout") }) ?? options.timeoutMs;
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("Watching Copilot review requires both --repo <owner/name> and --pr <number>");
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return { ...options, repo: options.repo, pr: options.pr };
}
async function fetchGithubCopilotActivityPayload({ repo, pr }: Target, { env, runChild }: Runtime): Promise<ActivityPayload> {
  const pullRequest = await queryPrTextNode({ repo, pr, query: COPILOT_ACTIVITY_QUERY }, { env, runChild });
  return { data: { repository: { pullRequest } } };
}
interface ActivityNode { id?: unknown; body?: unknown; author?: { login?: unknown } | null }
interface ActivityPayload { data?: { repository?: { pullRequest?: Partial<Record<"reviews" | "comments", { nodes?: ActivityNode[] }>> | null } | null } | null }
function normalizeAuthorLogin(author: ActivityNode["author"]) {
  return typeof author?.login === "string" ? author.login : "";
}
function normalizeBody(body: unknown) {
  return typeof body === "string" ? body.trim() : "";
}
// The trusted sanctioned-Copilot nodes (reviews or issue comments) of one pull request connection.
function extractCopilotNodes(payload: ActivityPayload, connection: "reviews" | "comments") {
  const nodes = payload?.data?.repository?.pullRequest?.[connection]?.nodes;
  if (!Array.isArray(nodes)) {
    throw new Error(`The Copilot activity payload holds no ${connection} nodes`);
  }
  return nodes
    .filter((node) => isSanctionedCopilotReviewerLogin(normalizeAuthorLogin(node?.author)) && isTrustedGraphqlComment(node, { allowCopilot: true }))
    .map((node) => ({
      id: String(node?.id ?? ""),
      authorLogin: normalizeAuthorLogin(node?.author),
      body: normalizeBody(node?.body),
    }))
    .filter((node) => node.id.length > 0);
}
function parseCopilotActivity(payload: ActivityPayload, threadNodes: unknown): Activity {
  const pullRequest = payload?.data?.repository?.pullRequest;
  if (!pullRequest || typeof pullRequest !== "object") {
    throw new Error("The Copilot activity payload holds no pull request");
  }
  const parsedThreads = parseReviewThreads(threadNodes);
  const newComments = (parsedThreads?.comments ?? [])
    .filter((comment) => isSanctionedCopilotReviewerLogin(comment.author?.login) && comment.trusted === true)
    .map((comment) => ({
      id: comment.id,
      threadId: comment.threadId,
      authorLogin: comment.author?.login ?? "",
      body: comment.body,
    }));
  return {
    reviewThreadComments: newComments,
    reviews: extractCopilotNodes(payload, "reviews"),
    issueComments: extractCopilotNodes(payload, "comments"),
  };
}
export function findFreshCopilotActivity(baseline?: Partial<Activity>, current?: Partial<Activity>) {
  const baselineCommentIds = new Set((baseline?.reviewThreadComments ?? []).map((comment) => comment.id));
  const baselineReviewIds = new Set((baseline?.reviews ?? []).map((review) => review.id));
  const baselineIssueCommentIds = new Set((baseline?.issueComments ?? []).map((comment) => comment.id));
  return {
    newComments: (current?.reviewThreadComments ?? []).filter((comment) => !baselineCommentIds.has(comment.id)),
    newReviews: (current?.reviews ?? []).filter((review) => !baselineReviewIds.has(review.id)),
    newIssueComments: (current?.issueComments ?? []).filter((comment) => !baselineIssueCommentIds.has(comment.id)),
  };
}
// Whether the current head's Copilot review request has already settled: no
// outstanding formal request, no PENDING review. When true, no further poll
// can turn up a Copilot review, so the watch can return at once instead of
// spending its remaining budget. Best-effort: any read failure here is
// swallowed and reported as "a request may still be outstanding" (false),
// never short-circuiting on an unverifiable read (fail-closed).
async function resolveNoReviewCanArrive({ repo, pr }: Target, deps: Runtime) {
  const { env, runChild } = deps;
  try {
    const payload = await readPrGateFacts({ repo, pr, fields: ["headRefOid", "reviews"] }, { env, runChild });
    const headSha = typeof payload?.headRefOid === "string" ? payload.headRefOid : null;
    const reviewSummary = summarizeCopilotReviews(payload?.reviews, { headSha });
    const status = await resolveCopilotReviewRequestStatus({ repo, pr, reviewSummary }, deps);
    return status === "none";
  } catch {
    return false;
  }
}
function buildNoChangePayload(status: string, repo: string, pr: number, attempts: number): ProbeResult {
  return {
    ok: true,
    status,
    repo,
    pr,
    attempts,
    newComments: [],
    newReviews: [],
    newIssueComments: [],
  };
}
export async function watchCopilotReview(
  options: WatchInput,
  {
    env = process.env,
    ghCommand = "gh",
    runChild = defaultRunChild,
    delayImpl = delay,
    now = Date.now,
    ensureOwnershipImpl = undefined,
    onBaseline = undefined,
  }: WatchDeps = {},
): Promise<ProbeResult> {
  const leaseCwd = resolveRepoRoot(process.cwd());
  // Only a command that owns a run passes the renewal of its claim; its wait stops on an expired claim.
  if (ensureOwnershipImpl && options.timeoutMs > 0) {
    await assertWaitClaimLive({ repo: options.repo, pr: options.pr, env, cwd: leaseCwd });
  }
  const readActivity = async () => {
    const target = { repo: options.repo, pr: options.pr };
    const deps = { env, ghCommand, runChild };
    const payload = await fetchGithubCopilotActivityPayload(target, deps);
    return parseCopilotActivity(payload, await fetchGithubReviewThreadsPayload(target, deps));
  };
  // options.baseline lets a re-issued capped wait keep the first call's baseline, so activity between calls is reported.
  const baseline = options.baseline ?? await readActivity();
  onBaseline?.(baseline);
  const attemptBudget = buildAttemptBudget(options.timeoutMs, options.pollIntervalMs);
  const watchStartedAtMs = now();
  const changedResult = (activity: ReturnType<typeof findFreshCopilotActivity>, attempt: number) => ({
    ok: true,
    status: "changed",
    repo: options.repo,
    pr: options.pr,
    attempts: attempt,
    ...activity,
  });
  for (let attempt = 1; attempt <= attemptBudget; attempt += 1) {
    // On the first poll of a multi-poll watch, check whether a Copilot review
    // can still arrive BEFORE the poll delay: a settled request (no
    // outstanding request, no PENDING review) means no further poll can turn
    // up a Copilot review, so read activity at once (zero poll delay) and
    // return no_review_pending instead of waiting a full poll interval
    // (see the no_review_pending watch-status bullet in
    // skills/copilot-pr-followup/SKILL.md). No benefit to this check on the
    // last attempt or on a single-attempt (--timeout 0 or budget-of-1) watch,
    // so it runs only here.
    if (attempt === 1 && attemptBudget > 1 && await resolveNoReviewCanArrive(
      { repo: options.repo, pr: options.pr },
      { env, ghCommand, runChild },
    )) {
      const activity = findFreshCopilotActivity(baseline, await readActivity());
      if (activity.newComments.length > 0 || activity.newReviews.length > 0 || activity.newIssueComments.length > 0) {
        return changedResult(activity, attempt);
      }
      return buildNoChangePayload("no_review_pending", options.repo, options.pr, attempt);
    }
    if (!(options.timeoutMs === 0 && attempt === 1)) {
      const pollDelayMs = buildPollDelayMs(
        watchStartedAtMs,
        options.timeoutMs,
        options.pollIntervalMs,
        attempt,
        now(),
      );
      await waitWithHeartbeat(pollDelayMs, {
        attempt,
        attemptBudget,
        watchStartedAtMs,
        timeoutMs: options.timeoutMs,
        now,
        delayImpl,
        // The blocking review wait can span the full watch budget, which equals
        // the runner-coordination stale window; an owner passes the renewal of
        // its claim so that the claim stays fresh. waitWithHeartbeat swallows
        // any throw, so a lease-refresh failure here never affects the watch.
        onHeartbeat: ensureOwnershipImpl && (() =>
          ensureOwnershipImpl({
            repo: options.repo,
            pr: options.pr,
            env,
            cwd: leaseCwd,
            claimIfMissing: true,
            requireExisting: false,
          })),
      });
    }
    const activity = findFreshCopilotActivity(baseline, await readActivity());
    if (activity.newComments.length > 0 || activity.newReviews.length > 0 || activity.newIssueComments.length > 0) {
      return changedResult(activity, attempt);
    }
  }
  const status = options.timeoutMs === 0 ? "idle" : "timeout";
  return buildNoChangePayload(status, options.repo, options.pr, attemptBudget);
}
export function buildAttemptBudget(timeoutMs: number, pollIntervalMs: number) {
  if (timeoutMs === 0) {
    return 1;
  }
  return Math.max(1, Math.ceil(timeoutMs / pollIntervalMs));
}
export function buildPollDelayMs(watchStartedAtMs: number, timeoutMs: number, pollIntervalMs: number, attempt: number, nowMs = Date.now()) {
  if (timeoutMs === 0) {
    return 0;
  }
  const scheduledAtMs = watchStartedAtMs + Math.min(timeoutMs, attempt * pollIntervalMs);
  return Math.max(0, scheduledAtMs - nowMs);
}
// Human-readable concise summary of a probe result, including the current
// round's new Copilot comment bodies (the field `loop info --pr` omits).
export function formatProbeConcise(result: Omit<ProbeResult, "ok">) {
  const newComments = result.newComments ?? [];
  const newReviews = result.newReviews ?? [];
  const newIssueComments = result.newIssueComments ?? [];
  const lines = [
    `Copilot probe: PR #${result.pr} (${result.repo})`,
    `  status:        ${result.status}`,
    `  attempts:      ${result.attempts}`,
    ...(result.outcome === undefined ? [] : [`  outcome:       ${result.outcome} (${result.remainingTimeoutSeconds} s left)`, `  reissue:       ${result.reissue}`]),
    `  new threadComments: ${newComments.length}`,
    `  new reviews:        ${newReviews.length}`,
    `  new issueComments:  ${newIssueComments.length}`,
  ];
  const bodies = [
    ...newReviews.map((r) => ({ kind: "review", body: r.body })),
    ...newComments.map((c) => ({ kind: "threadComment", body: c.body })),
    ...newIssueComments.map((c) => ({ kind: "issueComment", body: c.body })),
  ].flatMap(({ kind, body }) => (typeof body === "string" && body.trim().length > 0 ? [{ kind, body }] : []));
  if (bodies.length > 0) {
    lines.push("  new Copilot comment bodies this round:");
    for (const entry of bodies) {
      const indented = entry.body.trim().split("\n").map((l) => `      ${l}`).join("\n");
      lines.push(`    [${entry.kind}]`);
      lines.push(indented);
    }
  } else {
    lines.push("  new Copilot comment bodies this round: (none)");
  }
  return lines.join("\n");
}
type ProbeOptions = WatchOptions & { argv: string[] };
async function main({ argv, ...requested }: ProbeOptions, context: CommandContext & WatchDeps): Promise<ProbeResult> {
  // GATE-EXEC-BOUNDED-WAIT-CAP: one call waits at most the cap; a longer request returns a pending result.
  const { timeoutMs, remainingMs } = capWait(requested.timeoutMs);
  let baseline: Activity | undefined;
  const result = await watchCopilotReview({ ...requested, timeoutMs }, { ensureOwnershipImpl: ensureAsyncRunnerOwnership, ...context, onBaseline: (b) => { baseline = b; } });
  if (result.status !== "timeout" || remainingMs === 0) return result;
  const ids = Object.fromEntries(BASELINE_KINDS.map((kind) => [kind, baseline?.[kind].map((item) => item.id)]));
  return { ...result, ...pendingFields({ remainingMs, command: scriptCommand(import.meta.url), argv, carry: { "--baseline-ids": JSON.stringify(ids) } }) };
}
const SHELL: CommandShell<ProbeOptions, ProbeResult, WatchDeps> = {
  ...TRUST_REFUSAL,
  loadTrust: () => loadCommentTrustConfig(),
  usage: `${USAGE}\n`,
  parse: (argv) => ({ ...parseWatchCliArgs(argv), argv }),
  operate: main,
  render: (result, options) => (options.concise && options.jq === undefined && !options.silent ? `${formatProbeConcise(result)}\n` : undefined),
  strictPaths: false,
};
export async function runCli(argv: string[], io?: CommandIo & WatchDeps) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
