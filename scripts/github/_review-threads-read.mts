// The read of all review threads of one PR, parsed and filtered by comment trust.
import { readReviewThreads, REVIEW_THREADS_QUERY } from "@dev-loops/core/github/pr-reads";
import { parseReviewThreads } from "../_core-helpers.mts";
import { runChild } from "../_cli-primitives.mts";

// Bounds the pagination walk (10k threads at 100/page). A payload cycling
// cursors or inventing fresh ones forever must fail closed, not loop or grow
// the accumulator without ceiling.
export const MAX_REVIEW_THREAD_PAGES = 100;

export async function readParsedReviewThreads(
  target: { repo: string; pr: number },
  { env = process.env, ghCommand = "gh" }: { env?: NodeJS.ProcessEnv; ghCommand?: string } = {},
) {
  return parseReviewThreads(await readReviewThreads(target, {
    query: REVIEW_THREADS_QUERY,
    maxPages: MAX_REVIEW_THREAD_PAGES,
    env,
    ghCommand,
    runChild,
  }));
}
