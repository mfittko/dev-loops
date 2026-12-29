/**
 * The own Octokit plugins: when a request may be sent. `pacing` gives each attempt the shared gh slot and
 * a call log line. `rateLimitWait` waits out a secondary rate limit and repeats once; a second one and a
 * used-up limit end with `RATE_LIMITED`.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { Octokit, OctokitOptions } from "@octokit/core";

import { RATE_LIMIT_PATTERN, recordGhRequest } from "./gh-call-log.ts";
import { takeGhSlot } from "./gh-throttle.ts";
import { SECONDARY_RATE_LIMIT_BACKOFF_MS, isRateLimitError, isSecondaryRateLimitError, rateLimitedError } from "./gh.ts";
import { assertGithubRequestStubbedInTestMode, isLocalHost } from "./test-mode-write-guard.ts";
import { holdsValue } from "./write-result.ts";

export interface PacingOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  sleep?: (ms: number) => Promise<unknown>;
  /** `fetch` is a stub, so no request reaches a network. */
  stubbed?: boolean;
  /** `globalThis.fetch` is a marked test fake. */
  fake?: boolean;
  /** The client's deadline. It also ends the wait for a pacing slot. */
  signal?: AbortSignal;
}

const SLOW_ATTEMPT_MS = 10_000;

const errorsOf = (data: any): any[] | undefined => (Array.isArray(data?.errors) ? data.errors.filter(Boolean) : undefined);

// A GraphQL answer carries its limit in `errors` with status 200.
function limitOf({ status, headers, data }: any): "secondary" | "used-up" | null {
  const errors = status === 200 ? errorsOf(data) : undefined;
  if (status === 200 ? !errors : status !== 403 && status !== 429) return null;
  if (isSecondaryRateLimitError(messageOf(data))) return "secondary";
  if (errors ? errors.some((error) => error.type === "RATE_LIMITED" || isRateLimitError(error.message)) : headers["x-ratelimit-remaining"] === "0" || isRateLimitError(messageOf(data))) return "used-up";
  return status === 429 || (status === 403 && headers["retry-after"]) ? "secondary" : null;
}

const messageOf = (data: any): string =>
  errorsOf(data) && !data.message ? errorsOf(data)!.map((error: any) => error.message).join("; ") : String(data?.message ?? "");

// The call log also counts a limit that `limitOf` does not wait for. A successful REST body can quote such text.
function namesLimit({ status, data }: any, graphql: boolean): boolean {
  if (status < 400 && !(graphql && errorsOf(data))) return false;
  return [data, ...(errorsOf(data) ?? [])].some((entry) => RATE_LIMIT_PATTERN.test(String(entry?.message ?? "")));
}

function usedUp(headers: Record<string, string>) {
  const reset = new Date(Number(headers["x-ratelimit-reset"] ?? Number.NaN) * 1000);
  const resetAt = Number.isNaN(reset.getTime()) ? null : reset.toISOString();
  const recovery = `Run the command again after ${resetAt ?? "the limit resets"}.`;
  return Object.assign(new Error(`GitHub rate limit exceeded. ${recovery}`), { code: "RATE_LIMITED", resetAt, recovery });
}

export function pacing(octokit: Octokit, options: OctokitOptions): void {
  const { env, cwd, stubbed = false, fake = false, signal } = options.pacing as PacingOptions;
  const slotSleep = signal && ((ms: number) => delay(ms, undefined, { signal }));

  // Registration order is nesting order: the log is innermost, inside the slot.
  octokit.hook.wrap("request", async (request, sent: any) => {
    const started = Date.now();
    const record = (answer: any) => recordGhRequest({
      method: sent.method,
      url: sent.url,
      pr: sent.pull_number ?? sent.issue_number ?? sent.variables?.pr ?? sent.variables?.number,
      durationMs: Date.now() - started,
      status: answer?.status ?? null,
      rateLimited: Boolean(answer && (limitOf(answer) || namesLimit(answer, sent.url.endsWith("/graphql")))),
    }, { cwd, env });
    // A repeat of a slow or timed-out attempt would wait that long again, past the 120 s limit of a tool call.
    const stopSlowRepeat = (timedOut = false) => {
      if (timedOut || Date.now() - started > SLOW_ATTEMPT_MS) sent.request = { ...sent.request, retries: 0 };
    };
    let response: any;
    try {
      response = await request(sent);
    } catch (error: any) {
      record(error.response);
      // A refusal of the client's own fetch arrives wrapped.
      if (error.cause?.code === "GH_API_ERROR") throw error.cause;
      // A passed deadline fails each repeat too, after the backoff delays of the retry plugin.
      stopSlowRepeat(signal?.aborted || error.cause?.name === "TimeoutError");
      throw error;
    }
    record(response);
    // A status 200 page of a proxy is no answer of GitHub. Status 500 lets the retry plugin repeat a
    // read and leaves a write `unknown`; `request` alone keeps the token out of the error.
    // A GraphQL answer has an error list with an entry, or no `errors` and a `data` object.
    // A null entry would make `@octokit/graphql` throw a TypeError.
    const { data, headers, status } = response;
    // A redirect that the caller reads itself: GitHub answers the artifact zip with 302 and `text/html`.
    const redirect = status >= 300 && status < 400 && Boolean(headers.location);
    const unusable = !redirect && (sent.url.endsWith("/graphql")
      ? (data?.errors == null ? typeof data?.data !== "object" || data.data === null : !errorsOf(data)?.length || data.errors.includes(null))
      : /^text\/html\b/iu.test(headers["content-type"] ?? "") || (sent.request?.retries === 0 && typeof data === "string" && data !== ""));
    if (unusable) {
      stopSlowRepeat();
      throw Object.assign(new Error("The answer is not an answer of GitHub."), { status: 500, request: { request: sent.request } });
    }
    return response;
  });
  octokit.hook.before("request", async (sent) => {
    const url = new URL(sent.url, sent.baseUrl);
    if (fake) return;
    assertGithubRequestStubbedInTestMode(url, stubbed);
    // A gh stub attests no HTTP traffic: it skips the slot only for a request that reaches no network.
    await takeGhSlot({ env, cwd, ignoreStub: !(stubbed || isLocalHost(url)), ...(slotSleep && { sleep: slotSleep }) });
  });
}

/** Registered after the retry plugin, so one loop covers all attempts of a request. */
export function rateLimitWait(octokit: Octokit, options: OctokitOptions): void {
  const { sleep = delay } = options.pacing as PacingOptions;

  octokit.hook.wrap("request", async (request, sent: any) => {
    // The retry plugin writes `retryCount` here, and the default object is shared by all requests.
    sent.request = { ...sent.request, retryCount: 0 };
    // `pacing` sets `retries: 0` after a slow attempt, so the caller's value marks a write.
    const { retries } = sent.request;
    for (let repeated = false; ; repeated = true) {
      let response: any;
      let failure: any;
      try {
        response = await request(sent);
      } catch (error) {
        failure = error;
      }
      const answer = response ?? failure.response;
      const limit = answer && limitOf(answer);
      // A write (`retries: 0`) whose mutation ran is never sent again: `sendWrite` reports it `unknown`.
      const ran = retries === 0 && answer?.status === 200
        && (holdsValue(answer.data?.data) || errorsOf(answer.data)?.some((entry: any) => entry.path?.length > 1));
      if (!limit || ran) {
        if (failure) throw failure;
        return response;
      }
      if (limit === "used-up") throw usedUp(answer.headers);
      if (repeated) throw rateLimitedError("GitHub request failed", messageOf(answer.data) || `status ${answer.status}`, failure);
      await sleep(SECONDARY_RATE_LIMIT_BACKOFF_MS);
      sent.request = { ...sent.request, retries };
    }
  });
}
