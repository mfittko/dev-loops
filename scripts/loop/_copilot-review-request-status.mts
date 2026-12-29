// Shared request-settled reconciliation for Copilot review request status.
//
// Two detectors previously derived `copilotReviewRequestStatus` from the same
// GitHub facts and disagreed: `detect-copilot-loop-state.mjs` reconciled a
// lingering `requested_reviewers` entry against the latest same-head submitted
// review (a request older than the latest review is stale → status `none`),
// while `detect-pr-gate-coordination-state.mjs` mapped `requested → "requested"`
// unconditionally. The unreconciled status caused the gate-coordination
// evaluator's `applyUnsettledCopilotReviewEntryGuard` to discard a
// `RUN_PRE_APPROVAL_GATE` grant and dead-end the loop into `stop` even though
// all pre-approval preconditions were met (clean review + 0 threads + green CI).
//
// This module is the single source of truth for that reconciliation. Every
// `copilotReviewRequestStatus` derivation routes through `resolveCopilotReviewRequestStatus`:
//   - `detect-copilot-loop-state.mjs`
//   - `detect-pr-gate-coordination-state.mjs`
//   - `request-copilot-review.mjs` (re-derivation in sameHeadCleanConvergence /
//     roundCapAutoRerequestEligibility)

import { runChild as defaultRunChild } from "../_cli-primitives.mts";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { parseJsonText } from "../_core-helpers.mts";

// GraphQL verification surface: the two REST reads go blind once a request
// transitions into an in-progress review (GET requested_reviewers empties out;
// `gh pr view --json reviews` never returns another actor's PENDING review).
// GraphQL's reviewRequests/review nodes (any state, incl. PENDING) DO observe
// both. VERIFICATION only, never a mutation path.
const COPILOT_REVIEW_GRAPHQL_QUERY = [
  "query($owner: String!, $name: String!, $pr: Int!) {",
  "  repository(owner: $owner, name: $name) {",
  "    pullRequest(number: $pr) {",
  "      reviewRequests(first: 20) {",
  "        nodes {",
  "          requestedReviewer {",
  "            __typename",
  "            ... on Bot { login }",
  "            ... on User { login }",
  "          }",
  "        }",
  "      }",
  "      reviews(last: 20) {",
  "        nodes {",
  "          state",
  "          author { login }",
  "          commit { oid }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

interface ObservableTarget {
  repo: string;
  pr: number;
  headSha?: string | null;
}

interface GhRuntime {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  runChild?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number | null; stdout: string }>;
}

interface GraphqlReviewNodes {
  reviewRequests?: { nodes?: Array<{ requestedReviewer?: { login?: string } | null } | null> };
  reviews?: { nodes?: Array<{ author?: { login?: string } | null; commit?: { oid?: string } | null } | null> };
}

// Whether a Copilot review request, or a Copilot review in any state on `headSha`, is observable.
// "unreadable" (a failed or unusable read, or no head to match a review against) is never "no";
// `recovery` names the read to run.
export async function readCopilotReviewObservable(
  { repo, pr, headSha = null }: ObservableTarget,
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild }: GhRuntime = {},
): Promise<{ answer: "yes" | "no" } | { answer: "unreadable"; recovery: string }> {
  const unreadable = {
    answer: "unreadable" as const,
    recovery: `re-run this command after \`gh pr view ${pr} --repo ${repo} --json reviewRequests,reviews\` answers`,
  };
  try {
    const { owner, name } = parseRepoSlug(repo);
    const result = await runChild(
      ghCommand,
      [
        "api",
        "graphql",
        "--field",
        `owner=${owner}`,
        "--field",
        `name=${name}`,
        "--field",
        `pr=${pr}`,
        "--field",
        `query=${COPILOT_REVIEW_GRAPHQL_QUERY}`,
      ],
      env,
    );
    if (result.code !== 0) return unreadable;
    const pullRequest: GraphqlReviewNodes | undefined = JSON.parse(result.stdout)?.data?.repository?.pullRequest;
    const requestNodes = pullRequest?.reviewRequests?.nodes;
    const reviewNodes = pullRequest?.reviews?.nodes;
    if (Array.isArray(requestNodes) && requestNodes.some((node) => isSanctionedCopilotReviewerLogin(node?.requestedReviewer?.login))) {
      return { answer: "yes" };
    }
    // Only current-head reviews count: a stale review on an old head does not cover the current
    // round.
    if (headSha !== null && Array.isArray(reviewNodes)
      && reviewNodes.some((node) => isSanctionedCopilotReviewerLogin(node?.author?.login) && node?.commit?.oid === headSha)) {
      return { answer: "yes" };
    }
    if (!Array.isArray(requestNodes) || !Array.isArray(reviewNodes)) return unreadable;
    if (headSha === null) {
      return { answer: "unreadable", recovery: `read the head with \`gh pr view ${pr} --repo ${repo} --json headRefOid\` and re-run this command with it` };
    }
    return { answer: "no" };
  } catch {
    return unreadable;
  }
}

// Whether Copilot is currently listed in the PR's `requested_reviewers`.
export async function fetchCopilotRequested({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const result = await runChild(
    ghCommand,
    ["api", `repos/${repo}/pulls/${pr}/requested_reviewers`],
    env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    throw new Error(`gh command failed: ${detail}`);
  }
  const payload = parseJsonText(result.stdout, { label: "gh requested reviewers" });
  const users = payload?.users;
  if (!Array.isArray(users)) {
    throw Object.assign(new Error("gh requested reviewers payload has no users array"), {
      recovery: `re-run this command after \`gh api repos/${repo}/pulls/${pr}/requested_reviewers\` returns a \`users\` array`,
    });
  }
  return users.some((user) => isSanctionedCopilotReviewerLogin(user?.login));
}

// Latest `review_requested` timeline event timestamp for Copilot, or null when
// the timeline is unavailable / no Copilot request event exists. Used by the
// reconciliation to decide whether a lingering `requested_reviewers` entry is
// stale (predates the latest same-head submitted review) or genuinely active.
export async function fetchLatestCopilotReviewRequestAt({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  const result = await runChild(
    ghCommand,
    ["api", `repos/${repo}/issues/${pr}/timeline`, "--paginate", "--jq",
      '.[] | select(.event == "review_requested") | select(.requested_reviewer.login != null) | {login: .requested_reviewer.login, created_at: .created_at}'],
    env,
  );
  if (result.code !== 0) {
    return null;
  }
  let latestAt = null;
  for (const line of result.stdout.trim().split("\n")) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (isSanctionedCopilotReviewerLogin(event?.login)) {
        if (latestAt === null || event.created_at > latestAt) {
          latestAt = event.created_at;
        }
      }
    } catch {
      // skip unparseable timeline lines
    }
  }
  return latestAt;
}

// Resolve the reconciled Copilot review request status.
//
// Reconciliation rule: a submitted clean review on the current head
// satisfies an outstanding formal request when the request is not newer than
// the latest submitted review timestamp. A request newer than the latest
// review is genuinely outstanding (re-requested after convergence). An
// unknown request timestamp fails closed to "requested" (never silently
// settle an unverifiable request).
//
// @param {object} params
// @param {string} params.repo - "owner/name"
// @param {number} params.pr
// @param {object} params.reviewSummary - from summarizeCopilotReviews()
// @param {boolean} [params.copilotRequested] - pre-fetched requested_reviewers result (avoids duplicate API call)
// @param {object} runtime - { env, ghCommand, runChild }
// @returns {Promise<"none"|"requested"|"already-requested"|"unavailable"|"failed">}
export async function resolveCopilotReviewRequestStatus(
  { repo, pr, reviewSummary, copilotRequested },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {},
) {
  // A PENDING review on the current head is genuinely unsettled (Copilot is
  // actively reviewing); do not reconcile it away.
  if (reviewSummary?.hasPendingReviewOnCurrentHead) {
    return "requested";
  }
  if (copilotRequested === undefined) {
    copilotRequested = await fetchCopilotRequested({ repo, pr }, { env, ghCommand, runChild });
  }
  if (!copilotRequested) {
    return "none";
  }
  // Copilot is formally requested but has not submitted a review on the current
  // head — the request is genuinely outstanding.
  // An error review (ADR 0114) is no submitted review, but it still answers the
  // request, so latestCopilotReviewOnCurrentHeadAt (which includes it) settles it.
  const latestReviewAt = reviewSummary?.latestCopilotReviewOnCurrentHeadAt
    ?? reviewSummary?.latestSubmittedReviewOnCurrentHeadAt ?? null;
  if (!reviewSummary?.hasSubmittedReviewOnCurrentHead && latestReviewAt === null) {
    return "requested";
  }
  // Convergence reconciliation: a submitted clean review on the
  // current head satisfies an outstanding formal request when the request is
  // not newer than the latest submitted review. A request newer than the
  // latest review is genuinely outstanding (re-requested after convergence).
  // An unknown request OR review timestamp fails closed to "requested".
  const latestRequestAt = await fetchLatestCopilotReviewRequestAt({ repo, pr }, { env, ghCommand, runChild });
  if (latestRequestAt === null || latestReviewAt === null) {
    return "requested";
  }
  if (latestRequestAt > latestReviewAt) {
    return "requested";
  }
  return "none";
}
