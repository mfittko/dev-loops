/**
 * The one wait for a used-up GraphQL limit. It reads the reset with the client, so it is a module of its own:
 * the client loads `gh.ts`.
 */

import { createGitHubClient } from "./client.ts";
import { isRateLimitError } from "./gh.ts";
import { getRateLimit } from "./rest-reads.ts";
import type { RunChild } from "./run-child.ts";

// Sanity bound: a GraphQL reset further ahead than this is a bogus reading.
const GRAPHQL_RATE_LIMIT_MAX_RESET_AHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * Run `operation`; on a rate-limit error, read the GraphQL reset from `GET /rate_limit` (a REST read that
 * spends no GraphQL points), sleep until that reset, and retry once. Fails closed with `code: "RATE_LIMITED"`
 * and `resetAt` (ISO 8601, or null when unknown) when GraphQL budget remains (`remaining` is not 0), when the
 * reset is unknown, in the past, more than 24h ahead, or beyond `maxWaitMs`, or when the retry is rate
 * limited again (then `resetAt` is null). Every other error is rethrown unchanged.
 *
 * @param opts.maxWaitMs - evaluated at failure time.
 * @param opts.ghCommand - ignored, as `opts.runChild`: callers pass their command runtime.
 */
export async function withGraphqlRateLimitWait<T>(
  operation: () => Promise<T>,
  { maxWaitMs, sleep, now = Date.now, env }: { maxWaitMs: number | (() => number); sleep: (ms: number) => Promise<unknown>; now?: () => number; env?: NodeJS.ProcessEnv; ghCommand?: string; runChild?: RunChild },
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isRateLimitError(error)) throw error;
  }
  let graphql: any = null;
  try {
    graphql = (await getRateLimit(await createGitHubClient({ env })))?.resources?.graphql ?? null;
  } catch {
    // unreadable reset: fail closed below with resetAt null
  }
  // A rate-limit error while GraphQL budget remains came from a REST core,
  // search, or secondary limit; waiting for the GraphQL reset cannot help.
  const reset = graphql?.remaining === 0 ? graphql.reset : null;
  const waitMs = Number.isFinite(reset) ? reset * 1000 - now() : Number.NaN;
  const capMs = typeof maxWaitMs === "function" ? maxWaitMs() : maxWaitMs;
  const usable = waitMs > 0 && waitMs <= GRAPHQL_RATE_LIMIT_MAX_RESET_AHEAD_MS && waitMs <= capMs;
  // An absurd finite reset is an invalid Date; report it as unknown instead of letting toISOString throw.
  const resetDate = new Date(Number.isFinite(reset) ? reset * 1000 : Number.NaN);
  const resetAt = Number.isNaN(resetDate.getTime()) ? null : resetDate.toISOString();
  const graphqlBudgetLeft = Number.isFinite(graphql?.remaining) && graphql.remaining > 0;
  const rateLimited = (reportedResetAt: string | null) => Object.assign(
    new Error(graphqlBudgetLeft
      ? "GitHub rate limit hit on a non-GraphQL budget; no reset wait"
      : `GitHub GraphQL rate limit exhausted; retry after ${reportedResetAt ?? "unknown reset"}`),
    { code: "RATE_LIMITED", resetAt: reportedResetAt },
  );
  if (!usable) throw rateLimited(resetAt);
  await sleep(waitMs);
  try {
    return await operation();
  } catch (error) {
    // The pre-sleep reset has already passed; report it as unknown rather than stale.
    throw isRateLimitError(error) ? rateLimited(null) : error;
  }
}
