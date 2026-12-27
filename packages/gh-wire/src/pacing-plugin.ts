/**
 * The own Octokit plugin: when a request may be sent. Each attempt takes the shared gh slot and gets a
 * call log line. A secondary rate limit waits and repeats once; a second one and a used-up limit end
 * with `RATE_LIMITED`.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { Octokit, OctokitOptions } from "@octokit/core";

import { recordGhRequest } from "./gh-call-log.ts";
import { takeGhSlot } from "./gh-throttle.ts";
import { SECONDARY_RATE_LIMIT_BACKOFF_MS, isRateLimitError, rateLimitedError } from "./gh.ts";
import { assertGithubRequestStubbedInTestMode } from "./test-mode-write-guard.ts";

export interface PacingOptions {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  sleep?: (ms: number) => Promise<unknown>;
  /** `fetch` is a stub, so no request reaches a network. */
  stubbed?: boolean;
}

// A GraphQL answer carries its limit in `errors` with status 200.
function limitOf({ status, headers, data }: any): "secondary" | "used-up" | null {
  const errors: any[] | undefined = status === 200 ? data?.errors : undefined;
  if (status === 200 ? !errors : status !== 403 && status !== 429) return null;
  if (/secondary rate limit/iu.test(messageOf(data))) return "secondary";
  if (errors ? errors.some((error) => error.type === "RATE_LIMITED" || isRateLimitError(error.message)) : headers["x-ratelimit-remaining"] === "0") return "used-up";
  return status === 429 || (status === 403 && headers["retry-after"]) ? "secondary" : null;
}

const messageOf = (data: any): string =>
  Array.isArray(data?.errors) && !data.message ? data.errors.map((error: any) => error.message).join("; ") : String(data?.message ?? "");

function usedUp(headers: Record<string, string>) {
  const reset = new Date(Number(headers["x-ratelimit-reset"] ?? Number.NaN) * 1000);
  const resetAt = Number.isNaN(reset.getTime()) ? null : reset.toISOString();
  const recovery = `Run the command again after ${resetAt ?? "the limit resets"}.`;
  return Object.assign(new Error(`GitHub rate limit exceeded. ${recovery}`), { code: "RATE_LIMITED", resetAt, recovery });
}

export function pacing(octokit: Octokit, options: OctokitOptions): void {
  const { env, cwd, sleep = delay, stubbed = false } = options.pacing as PacingOptions;

  // Registration order is nesting order: the log is innermost, the rate-limit loop repeats slot and log.
  octokit.hook.wrap("request", async (request, sent: any) => {
    const started = Date.now();
    const record = (answer: any) => recordGhRequest({
      method: sent.method,
      url: sent.url,
      pr: sent.pull_number ?? sent.issue_number ?? sent.variables?.pr ?? sent.variables?.number,
      durationMs: Date.now() - started,
      status: answer?.status ?? null,
      rateLimited: Boolean(answer && limitOf(answer)),
    }, { cwd, env });
    let response: any;
    try {
      response = await request(sent);
    } catch (error: any) {
      record(error.response);
      throw error;
    }
    // Octokit returns a JSON body that was cut off as a string. That is a lost connection: status 500
    // lets the retry plugin repeat a read, and `request` alone keeps the token out of the error.
    if (typeof response.data === "string" && /\bjson\b/iu.test(response.headers["content-type"] ?? "")) {
      record(undefined);
      throw Object.assign(new Error("The connection to GitHub ended before the whole answer arrived."), { status: 500, request: { request: sent.request } });
    }
    record(response);
    return response;
  });
  octokit.hook.before("request", async (sent) => {
    assertGithubRequestStubbedInTestMode(new URL(sent.url, sent.baseUrl), stubbed);
    await takeGhSlot({ env, cwd });
  });
  octokit.hook.wrap("request", async (request, sent) => {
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
      if (!limit) {
        if (failure) throw failure;
        return response;
      }
      if (limit === "used-up") throw usedUp(answer.headers);
      if (repeated) throw rateLimitedError("GitHub request failed", messageOf(answer.data) || `status ${answer.status}`, failure);
      await sleep(SECONDARY_RATE_LIMIT_BACKOFF_MS);
    }
  });
}
