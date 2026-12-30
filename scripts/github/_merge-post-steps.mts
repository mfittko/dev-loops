// The steps after a confirmed merge (ADR 0093). This file is a protected path, like the merge command (HOOK-DIFF-ASK-APPROVAL).
import { exec, execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flattenPaginatedSlurp, type ghJson as GhJson } from "@dev-loops/core/github/gh";
import { commentIssue } from "@dev-loops/core/github/issue-ops";
import { repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { gitEnvNoDirOverrides } from "@dev-loops/core/loop/git-env";
import { MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS, POST_MERGE_ACTIONS_TIMEOUT_MS, syncMainCheckout } from "@dev-loops/core/loop/main-checkout-ff";
import { LOGICAL_COLUMN, loadStateColumnMap, syncBoardStatus } from "@dev-loops/core/loop/queue-board-sync";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import type { runChild as RunChild } from "../_cli-primitives.mts";
import { DEFERRED_SUMMARY_MARKER, LISTED_FINGERPRINT_RE, isDeferralCommentFromPr, resolveTrustedEvidencePredicate } from "./_finding-markers.mts";

/** What each step gets. A rerun for a merged pull request passes the same values. */
export interface PostMergeContext {
  mainCheckout: string;
  cwd: string;
  repo: string;
  pr: number;
  branch: string | null;
  headSha: string;
  closingIssues: number[];
  env: NodeJS.ProcessEnv;
  ghCommand?: string;
  ghJson: typeof GhJson;
  runChild: typeof RunChild;
  rejected?: Set<string>;
  /** `cleanupWorktree` of the cleanup command; a library must not import a command. */
  cleanupWorktree: (options: { repoRoot: string; branch: string; headSha: string; protectedPaths: string[]; deleteMergedBranch: boolean }) => unknown;
}

export interface FollowUpResult {
  ok: boolean;
  releaseIssue: number | null;
  comment: string | null;
  reason: string | null;
  recovery: string | null;
}

const POST_MERGE_ACTIONS_PATH = fileURLToPath(new URL("../loop/run-post-merge-actions.mts", import.meta.url));
const SELF_PATH = fileURLToPath(import.meta.url);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function defaultFastForward({ mainCheckout, env }: PostMergeContext) {
  const run = (command: string) => new Promise<{ ok: boolean; reason?: string; stdout?: string }>((resolve) => {
    exec(command, { cwd: mainCheckout, env: gitEnvNoDirOverrides(env), timeout: MAIN_CHECKOUT_FF_MERGE_TIMEOUT_MS }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, reason: String(stderr || error.message).trim() } : { ok: true, stdout });
    });
  });
  return syncMainCheckout(mainCheckout, run);
}

function defaultWorktreeCleanup({ mainCheckout, cwd, branch, headSha, cleanupWorktree }: PostMergeContext) {
  if (!branch) return { ok: true, removed: null, reason: "skipped: the merged PR reported no head branch" };
  return cleanupWorktree({ repoRoot: mainCheckout, branch, headSha, protectedPaths: [cwd, SELF_PATH], deleteMergedBranch: true });
}

// The runner prints nothing when the repo declares no postMerge.actions, so
// empty stdout is an empty result. A non-zero exit with a JSON result (a
// failed action) is still that result.
function defaultPostMergeActions({ mainCheckout, pr, env }: PostMergeContext) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [POST_MERGE_ACTIONS_PATH, "--repo-root", mainCheckout, "--pr", String(pr)],
      { cwd: mainCheckout, env: gitEnvNoDirOverrides(env), timeout: POST_MERGE_ACTIONS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!stdout.trim()) {
          resolve(error ? { ok: false, results: [], reason: String(stderr || error.message).trim() } : { ok: true, results: [] });
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ ok: false, results: [], reason: `unreadable post-merge actions output: ${stdout.trim().slice(0, 200)}` });
        }
      },
    );
  });
}

// Moves each same-repo closing issue, or the PR when it closes none, to the Done column. syncBoardStatus
// is fail-open: a board failure comes back as a skipped result with its reason and is never thrown. A
// missed move is repaired by the next startup self-heal or `queue reconcile`, which read the merged state
// from GitHub, so no record of it is kept. The step has one 60 s deadline: each gh call is killed at
// the time left, and no call starts after the deadline, so a hung Projects call cannot keep the CLI
// alive. Every backoff retry is refused, because its wait plus its timeout would end at or after the deadline.
// Accepted residual (operator decision, 2026-12-12): a gh call that waits for a gh-throttle slot can
// start after the deadline; it then runs for at most the time that was left when it was called.
const BOARD_MOVE_TIMEOUT_MS = 60_000;
async function defaultBoardMove({ mainCheckout, repo, pr, closingIssues, env, runChild }: PostMergeContext) {
  const done = loadStateColumnMap(mainCheckout).columnNames[LOGICAL_COLUMN.DONE]!;
  const deadline = Date.now() + BOARD_MOVE_TIMEOUT_MS;
  const timedRunChild = (command: string, args: string[], childEnv?: NodeJS.ProcessEnv, stdinText?: string, opts?: object) => {
    if (Date.now() >= deadline) throw new Error(`board move deadline of ${BOARD_MOVE_TIMEOUT_MS} ms passed`);
    const timeoutMs = Math.max(1, deadline - Date.now());
    // The gh backoff waits at least 30 s and a retry reuses this timeout, so every retry would end at or after the deadline.
    const sleep = () => Promise.reject(new Error(`gh rate limit or transport failure: the backoff retry would end after the board move deadline of ${BOARD_MOVE_TIMEOUT_MS} ms`));
    return runChild(command, args, childEnv, stdinText, { ...opts, sleep, timeoutMs });
  };
  const results = [];
  for (const target of closingIssues.length > 0 ? closingIssues : [pr]) {
    results.push({ target, ...await syncBoardStatus(repo, mainCheckout, target, done, env, { runChild: timedRunChild, log: () => {} }) });
  }
  return { ok: true, results };
}

const FOLLOW_UP_LINK_MARKER = "<!-- dev-loops:deferral-follow-up-link -->";
const FOLLOW_UP_MARKER = "<!-- dev-loops:deferral-follow-up -->";
// ADR 4122, ADR 4362: the last slice PR closes its issue at merge, so the deferred gate findings that sit on that issue are recorded on the release issue of its milestone.
// Issue N is the closing issue holding a trusted deferral comment from this PR. The bullets are the trusted deferral bullets on N posted after the newest trusted link comment, deduplicated by fingerprint.
// The release issue is the one open issue (not a PR) in N's milestone titled exactly `Release <milestone title>`.
// The link comment on N is the replacement record: it ends the bullet window, so a reopened issue that closes again records no duplicate. A failure after the release-issue comment keeps it and names it in the recovery.
// ADR 4242: `rejected` holds the fingerprints the operator rejected in the focus file passed to merge-pr; their bullets are not recorded.
// ADR 4137: a trusted `deferral-resolved` comment on the closing issue names deferred findings that a later change fixed; their bullets are not recorded.
const DEFERRAL_RESOLVED_MARKER = "<!-- dev-loops:deferral-resolved -->";

interface IssueComment { body: string; created_at?: string }

export async function runDeferralFollowUp(
  { repo, pr, closingIssues, env, ghCommand = "gh", runChild, ghJson, rejected = new Set() }: Pick<PostMergeContext, "repo" | "pr" | "closingIssues" | "env" | "ghCommand" | "runChild" | "ghJson" | "rejected">,
): Promise<FollowUpResult> {
  const skipped = (reason: string, recovery: string | null = null): FollowUpResult => ({ ok: true, releaseIssue: null, comment: null, reason: `skipped: ${reason}`, recovery });
  let droppedRejected = false;
  let droppedResolved = false;
  let releaseIssue: number | null = null;
  let comment: string | null = null;
  let issue: number | null = null;
  try {
    const bullets: string[] = [];
    for (const candidate of closingIssues) {
      const comments = flattenPaginatedSlurp(await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues/${candidate}/comments?per_page=100`], { env, ghCommand, runChild }));
      const isTrusted = await resolveTrustedEvidencePredicate(comments, { env, ghCommand, runChild });
      const trusted: IssueComment[] = comments.filter((entry) => isTrusted(entry) && typeof entry?.body === "string");
      if (!trusted.some((entry) => isDeferralCommentFromPr(entry.body, { repo, pr }))) continue;
      issue = candidate;
      const cutoff = Math.max(0, ...trusted.filter((entry) => entry.body.startsWith(FOLLOW_UP_LINK_MARKER)).map((entry) => Date.parse(entry.created_at ?? "") || 0));
      const windowed = trusted.filter((c) => (Date.parse(c.created_at ?? "") || 0) > cutoff);
      const resolved = new Set(windowed.filter((c) => c.body.startsWith(DEFERRAL_RESOLVED_MARKER)).flatMap((c) => [...c.body.matchAll(LISTED_FINGERPRINT_RE)].map((m) => m[1])));
      const seen = new Set<string>();
      for (const entry of windowed.filter((c) => c.body.startsWith(DEFERRED_SUMMARY_MARKER))) {
        // A bullet runs from its fingerprint line to the next bullet or the end of the comment, so a multi-line summary stays whole.
        const matches = [...entry.body.matchAll(LISTED_FINGERPRINT_RE)];
        matches.forEach((match, i) => {
          const fingerprint = match[1]!;
          if (seen.has(fingerprint)) return;
          seen.add(fingerprint);
          if (resolved.has(fingerprint)) { droppedResolved = true; return; }
          if (rejected.has(fingerprint)) { droppedRejected = true; return; }
          bullets.push(entry.body.slice(match.index, matches[i + 1]?.index).trimEnd());
        });
      }
      break;
    }
    if (issue === null) return skipped("no closing issue holds a trusted deferral comment from this PR");
    if (bullets.length === 0 && droppedResolved) return skipped(`every remaining deferred finding on issue ${issue} is resolved or rejected by the operator`);
    if (bullets.length === 0 && droppedRejected) return skipped(`the operator rejected every remaining deferred finding on issue ${issue}`);
    if (bullets.length === 0) return skipped(`no deferred finding on issue ${issue} is newer than its last follow-up link comment`);

    const milestone = ((await ghJson(["api", `repos/${repo}/issues/${issue}`], { env, ghCommand, runChild })) as { milestone?: { number: number; title?: string } } | null)?.milestone;
    const manual = (target: string) => `post the deferral bullets of issue ${issue} on ${target} with scripts/github/comment-issue.mjs (first line ${FOLLOW_UP_MARKER}), then post the link comment on issue ${issue} (first line ${FOLLOW_UP_LINK_MARKER}); the combined retro also reads them on issue ${issue}`;
    if (!milestone?.title) return skipped(`issue ${issue} has no milestone`, manual("the release issue of milestone <title>"));
    const title = `Release ${milestone.title}`;
    const open = flattenPaginatedSlurp(await ghJson(["api", "--paginate", "--slurp", `repos/${repo}/issues?milestone=${milestone.number}&state=open&per_page=100`], { env, ghCommand, runChild }));
    const matches = open.filter((entry) => !entry?.pull_request && entry?.title === title);
    if (matches.length !== 1) return skipped(`milestone ${milestone.title} holds ${matches.length} open issues titled "${title}"`, manual(`the release issue of milestone ${milestone.title}`));
    const release: number = matches[0].number;
    releaseIssue = release;
    const prUrl = `https://github.com/${repo}/pull/${pr}`;
    const issueUrl = `https://github.com/${repo}/issues/${issue}`;
    ({ commentUrl: comment } = await commentIssue({ repo, issue: release, body: [FOLLOW_UP_MARKER, `Deferred gate findings from ${prUrl}, which closed ${issueUrl}:`, "", ...bullets].join("\n") }, { env, ghCommand, run: runChild }));
    await commentIssue({ repo, issue, body: `${FOLLOW_UP_LINK_MARKER}\nDeferred gate findings recorded on ${comment} when ${prUrl} closed this issue.` }, { env, ghCommand, run: runChild });
    return { ok: true, releaseIssue, comment, reason: null, recovery: null };
  } catch (error) {
    // A failed post can still have landed, so a resolved release issue is checked before a manual repost.
    const check = releaseIssue === null ? "" : `check release issue ${releaseIssue} for a ${FOLLOW_UP_MARKER} comment that names https://github.com/${repo}/pull/${pr}; if none exists, `;
    const link = releaseIssue === null ? ", then" : "; in both cases";
    const recovery = comment === null
      ? `${check}post the deferral bullets of issue ${issue ?? "<closing issue>"} on the release issue ${releaseIssue ?? "<release issue>"} with scripts/github/comment-issue.mjs (first line ${FOLLOW_UP_MARKER})${link} post the link comment on issue ${issue ?? "<closing issue>"} (first line ${FOLLOW_UP_LINK_MARKER})`
      : `the release-issue comment ${comment} exists; post the link comment on issue ${issue} (first line ${FOLLOW_UP_LINK_MARKER})`;
    return { ok: false, releaseIssue, comment, reason: messageOf(error), recovery };
  }
}

type StepName = "fastForward" | "worktreeCleanup" | "deferralFollowUp" | "board" | "actions";
export type PostMergeSteps = Record<StepName, (context: PostMergeContext) => unknown>;

const DEFAULT_POST_MERGE_STEPS: PostMergeSteps = {
  fastForward: defaultFastForward,
  worktreeCleanup: defaultWorktreeCleanup,
  deferralFollowUp: (context) => runDeferralFollowUp(context),
  board: defaultBoardMove,
  actions: defaultPostMergeActions,
};

// Result shape of a skipped (ok true) or thrown (ok false) step.
const STEP_RESULT: Record<StepName, (reason: string, ok: boolean) => object> = {
  fastForward: (reason) => ({ status: "skipped", reason }),
  worktreeCleanup: (reason, ok) => ({ ok, removed: null, reason }),
  deferralFollowUp: (reason, ok) => ({ ok, releaseIssue: null, comment: null, reason, recovery: null }),
  board: (reason, ok) => ({ ok, results: [], reason }),
  actions: (reason, ok) => ({ ok, results: [], reason }),
};

// The configured origin URL, read before any insteadOf rewrite, names the repo.
// Only its trailing owner/name path is compared, so SSH host aliases and
// GitHub Enterprise hosts match too.
function originMismatchReason({ mainCheckout, repo, env }: PostMergeContext) {
  let slug: string | null = null;
  try {
    const url = execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: mainCheckout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
      env: gitEnvNoDirOverrides(env),
    }).trim();
    const seg = url.match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
    slug = seg ? `${seg[1]}/${seg[2]}` : null;
  } catch { /* no origin or not a git repo: slug stays null */ }
  if (slug === null) return `skipped: the main checkout ${mainCheckout} has no readable origin remote to match --repo ${repo}`;
  if (!repoSlugEquals(slug, repo)) return `skipped: the main checkout ${mainCheckout} has origin ${slug}, not --repo ${repo}`;
  return null;
}

// In test mode the default steps only touch a main checkout under the OS tmp dir.
function testModeSkipReason(mainCheckout: string) {
  if (process.env.NODE_ENV !== "test") return null;
  const tmp = realpathNearestExisting(tmpdir());
  if (realpathNearestExisting(mainCheckout).startsWith(tmp + path.sep)) return null;
  return `skipped: test mode and the main checkout ${mainCheckout} is outside ${tmp}`;
}

// Post-merge steps, in the harness hooks' order: fast-forward the main
// checkout, remove the merged branch's linked worktree, record the deferred
// findings on the release issue (ADR 4122, ADR 4362), move the board card to
// Done, run the repo's postMerge.actions. Each step resolves its own result; a thrown step is recorded as a
// failed result, so every step is fail-soft and independent of the others.
// No step runs when the main checkout's origin is not --repo. In test mode a
// default (non-injected) step also refuses a main checkout outside the tmp dir.
export async function runPostMergeSteps(context: PostMergeContext, injected: Partial<PostMergeSteps> = {}) {
  const steps = { ...DEFAULT_POST_MERGE_STEPS, ...injected };
  const originSkip = originMismatchReason(context);
  const testModeSkip = testModeSkipReason(context.mainCheckout);
  const result: Partial<Record<StepName, unknown>> = {};
  for (const name of ["fastForward", "worktreeCleanup", "deferralFollowUp", "board", "actions"] as const) {
    const skip = originSkip ?? (name in injected ? null : testModeSkip);
    if (skip !== null) {
      result[name] = STEP_RESULT[name](skip, true);
      continue;
    }
    try {
      result[name] = await steps[name](context);
    } catch (error) {
      result[name] = STEP_RESULT[name](messageOf(error), false);
    }
  }
  return result;
}
