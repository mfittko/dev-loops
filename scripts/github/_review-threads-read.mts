// The read of all review threads of one PR, parsed and filtered by comment trust.
import { readReviewThreads, REVIEW_THREADS_QUERY } from "@dev-loops/core/github/pr-reads";
import { parseReviewThreads } from "../_core-helpers.mts";
import { runChild as defaultRunChild } from "../_cli-primitives.mts";

// Bounds the pagination walk (10k threads at 100/page). A payload cycling
// cursors or inventing fresh ones forever must fail closed, not loop or grow
// the accumulator without ceiling.
const MAX_REVIEW_THREAD_PAGES = 100;

// A session without the `gh` program reads with GH_TOKEN or GITHUB_TOKEN. A failed,
// cut or refused read is an error.
//
// Paginates past 100 threads (resolved threads consume the same page budget, so
// the working-set view must walk every page to honor "exactly the unresolved
// threads"). Returns the merged raw thread-node array, which the parsers accept
// directly.
export async function fetchGithubReviewThreadsPayload(
  // The parsed CLI options of a caller type both fields as optional; the core read refuses a missing one.
  target: { repo?: string; pr?: number | string },
  { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {},
) {
  return readReviewThreads(target as Parameters<typeof readReviewThreads>[0], {
    query: REVIEW_THREADS_QUERY,
    maxPages: MAX_REVIEW_THREAD_PAGES,
    env,
    ghCommand,
    runChild,
  });
}

export async function readParsedReviewThreads(
  target: { repo: string; pr: number },
  options: { env?: NodeJS.ProcessEnv; ghCommand?: string } = {},
) {
  return parseReviewThreads(await fetchGithubReviewThreadsPayload(target, options));
}
