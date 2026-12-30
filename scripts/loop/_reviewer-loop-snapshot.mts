// The live read of the reviewer loop snapshot of one PR.
import { readFile } from "node:fs/promises";
import { runChild } from "../_cli-primitives.mts";
import { parseJsonText } from "../_core-helpers.mts";
import { SUBMITTED_REVIEW_STATES } from "@dev-loops/core/github/copilot-helpers";
import { matchGateReviewCommentHeader } from "@dev-loops/core/github/gate-verdict-comment";
import { isSanctionedCopilotReviewerLogin } from "@dev-loops/core/github/comment-trust";
import { flattenPaginatedSlurp, ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { normalizeReviewerSnapshot } from "@dev-loops/core/loop/reviewer-loop-state";

interface Deps {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
}

export interface ReviewerTarget {
  repo: string;
  pr: number;
  reviewerLogin?: string;
  reviewRequestedOverride?: boolean;
  localStatePath?: string;
}

/** The fields of a REST or GraphQL review that the loop reads. */
interface Review {
  id?: number;
  state?: string;
  body?: string;
  commit_id?: string;
  html_url?: string;
  user?: { login?: string };
  author?: { login?: string };
}

interface RequestedReviewers {
  users?: Array<{ login?: string }>;
}

async function fetchPrView({ repo, pr }: ReviewerTarget, deps: Deps) {
  const result = await runChild(
    deps.ghCommand,
    ["pr", "view", String(pr), "--repo", repo, "--json", "isDraft,state,number,headRefOid"],
    deps.env,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.code}`;
    if (/no pull requests found/i.test(detail) || /could not find pull request/i.test(detail)) {
      return null;
    }
    throw new Error(`gh command failed: ${detail}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`Invalid JSON from gh: ${result.stdout.trim() || "<empty>"}`);
  }
}
function reviewAuthorLogin(review: Review) {
  return typeof review?.user?.login === "string"
    ? review.user.login
    : (typeof review?.author?.login === "string" ? review.author.login : "");
}
function isReviewInScope(review: Review, reviewerLogin: string | undefined) {
  if (!reviewerLogin) return true;
  return reviewAuthorLogin(review).toLowerCase() === reviewerLogin.toLowerCase();
}
// Copilot reviews, gate verdicts and the empty review of a thread reply are no review by a person.
function isNonHumanReview(review: Review) {
  if (isSanctionedCopilotReviewerLogin(reviewAuthorLogin(review))) return true;
  if (String(review?.state || "").toUpperCase() !== "COMMENTED") return false;
  return !review.body || matchGateReviewCommentHeader(review.body) !== null;
}
function pickLatestById(items: Review[]) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return items.filter(Boolean).slice().sort((a, b) => {
    const aid = typeof a.id === "number" ? a.id : -1;
    const bid = typeof b.id === "number" ? b.id : -1;
    return bid - aid;
  })[0] ?? null;
}
async function fetchReviewRequested({ repo, pr, reviewerLogin, reviewRequestedOverride, requestedPayload }: ReviewerTarget & { requestedPayload?: RequestedReviewers }, deps: Deps) {
  if (typeof reviewRequestedOverride === "boolean") return reviewRequestedOverride;
  const payload: RequestedReviewers = requestedPayload ?? await runGhJson(["api", `repos/${repo}/pulls/${pr}/requested_reviewers`], deps);
  const users = Array.isArray(payload?.users) ? payload.users : [];
  if (reviewerLogin) {
    return users.some((user) => {
      const login = typeof user?.login === "string" ? user.login : "";
      return login.toLowerCase() === reviewerLogin.toLowerCase();
    });
  }
  return users.some((user) => !isSanctionedCopilotReviewerLogin(user?.login));
}
async function fetchReviewState({ repo, pr, reviewerLogin }: ReviewerTarget, deps: Deps) {
  const reviews: Review[] = flattenPaginatedSlurp(await runGhJson(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${pr}/reviews`], deps));
  const scoped = reviews.filter((review) => isReviewInScope(review, reviewerLogin));
  const pendingReview = pickLatestById(
    scoped.filter((review) => String(review?.state || "").toUpperCase() === "PENDING"),
  );
  const submittedReview = pickLatestById(
    scoped.filter((review) => SUBMITTED_REVIEW_STATES.has(String(review?.state || "").toUpperCase())
      && (reviewerLogin || !isNonHumanReview(review))),
  );
  return {
    draftReviewPosted: Boolean(pendingReview),
    draftReviewId: typeof pendingReview?.id === "number" ? pendingReview.id : null,
    draftReviewUrl: typeof pendingReview?.html_url === "string" ? pendingReview.html_url : null,
    draftReviewCommitSha: typeof pendingReview?.commit_id === "string" ? pendingReview.commit_id : null,
    submittedReviewPresent: Boolean(submittedReview),
    submittedReviewCommitSha: typeof submittedReview?.commit_id === "string" ? submittedReview.commit_id : null,
    submittedReviewState: typeof submittedReview?.state === "string" ? submittedReview.state.toUpperCase() : null,
  };
}
async function readLocalState(pathname: string | undefined) {
  if (!pathname) return {};
  let text;
  try { text = await readFile(pathname, "utf8"); }
  catch (error) { if (error && (error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  const parsed = parseJsonText(text);
  if (!parsed || typeof parsed !== "object") throw new Error("Local state file must contain a JSON object");
  return parsed;
}
export async function autoDetectReviewerSnapshot(
  { repo, pr, reviewerLogin, reviewRequestedOverride, localStatePath }: ReviewerTarget, deps: Deps,
) {
  const prView = await fetchPrView({ repo, pr }, deps);
  if (prView === null) return normalizeReviewerSnapshot({ prExists: false, reviewerLogin });
  let effectiveReviewerLogin = reviewerLogin;
  let requestedPayload;
  if (effectiveReviewerLogin === undefined) {
    try {
      requestedPayload = await runGhJson(["api", `repos/${repo}/pulls/${pr}/requested_reviewers`], deps);
      const users = Array.isArray(requestedPayload?.users) ? requestedPayload.users : [];
      const humanReviewers = users.filter((user: { login?: string }) => {
        const login = typeof user?.login === "string" ? user.login : "";
        return login.length > 0 && !isSanctionedCopilotReviewerLogin(login);
      });
      if (humanReviewers.length === 1) {
        effectiveReviewerLogin = humanReviewers[0].login;
      }
    } catch {
    }
  }
  const localState = await readLocalState(localStatePath);
  const prState = typeof prView.state === "string" ? prView.state.toUpperCase() : "OPEN";
  const prMerged = prState === "MERGED";
  const prClosed = prState === "CLOSED";
  if (prMerged || prClosed) {
    return normalizeReviewerSnapshot({ ...localState, prExists: true, prNumber: typeof prView.number === "number" ? prView.number : pr, prMerged, prClosed, prHeadSha: typeof prView.headRefOid === "string" ? prView.headRefOid : null, reviewerLogin: effectiveReviewerLogin });
  }
  const reviewRequested = await fetchReviewRequested({ repo, pr, reviewerLogin: effectiveReviewerLogin, reviewRequestedOverride, requestedPayload }, deps);
  const reviewState = await fetchReviewState({ repo, pr, reviewerLogin: effectiveReviewerLogin }, deps);
  return normalizeReviewerSnapshot({ ...localState, prExists: true, prNumber: typeof prView.number === "number" ? prView.number : pr, prDraft: Boolean(prView.isDraft), prMerged: false, prClosed: false, prHeadSha: typeof prView.headRefOid === "string" ? prView.headRefOid : null, reviewerLogin: effectiveReviewerLogin, reviewRequested, ...reviewState });
}
