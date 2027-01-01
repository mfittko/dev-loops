/**
 * The Octokit client, assembled from its plugins and its login. Octokit is loaded only when a client is
 * made, so the rest of the package runs without it (a hook, a checkout without an install).
 */

import { setTimeout as delay } from "node:timers/promises";

import { apiRoot, assertProxyUsable, githubHost, resolveToken } from "./login.ts";
import { pacing, rateLimitWait } from "./pacing-plugin.ts";

// `pacing` is listed before `retry`, so its hooks also run for each repeat. `rateLimitWait` is listed
// after it, so a request waits at most once across all repeats.
async function loadOctokit() {
  const [{ Octokit }, { paginateRest }, { retry }] = await Promise.all([
    import("@octokit/core"),
    import("@octokit/plugin-paginate-rest"),
    import("@octokit/plugin-retry"),
  ]);
  return Octokit.plugin(pacing, paginateRest, retry, rateLimitWait);
}

export type GitHubClient = InstanceType<Awaited<ReturnType<typeof loadOctokit>>>;

export interface GitHubClientOptions {
  env?: NodeJS.ProcessEnv;
  /** The checkout whose pacing slot and call log this client uses. */
  cwd?: string;
  /** Test seams: another API root, a stubbed `fetch`, the rate-limit wait and the retry delay unit. */
  baseUrl?: string;
  fetch?: (url: string, options?: any) => Promise<Response>;
  sleep?: (ms: number) => Promise<unknown>;
  retryBaseMs?: number;
  /** A deadline for all requests, pacing waits and rate-limit waits of this client. */
  signal?: AbortSignal;
}

/**
 * A test that replaces `globalThis.fetch` marks its function with this symbol. The client then sends
 * every request there, reads no login and takes no pacing slot. The mark counts only under `NODE_ENV=test`.
 */
export const FAKE_FETCH = Symbol.for("dev-loops.fake-github");

const REQUEST_TIMEOUT_MS = 60_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

// The retry plugin's default list and 429, which would repeat the call after the refusal.
const DO_NOT_RETRY = [400, 401, 403, 404, 410, 422, 429, 451];

export async function createGitHubClient({ env = process.env, cwd, baseUrl, fetch, sleep, retryBaseMs, signal: deadline }: GitHubClientOptions = {}): Promise<GitHubClient> {
  const host = githubHost(env);
  const root = baseUrl ?? apiRoot(host);
  const fake = !fetch && process.env.NODE_ENV === "test" && FAKE_FETCH in globalThis.fetch;
  if (!fetch && !fake) assertProxyUsable(new URL(root));
  const GitHubOctokit = await loadOctokit();
  const { origin, host: rootHost } = new URL(root);
  const refusal = (message: string, recovery: string) => Object.assign(new Error(`${message} ${recovery}`), { code: "GH_API_ERROR", recovery });
  // The token goes with every request, so the final URL and each redirect target must have the origin of the
  // API root. Octokit returns a text or binary body that was cut off as empty. Reading it here makes the loss
  // a failed fetch: status 500, so the retry plugin repeats a read.
  const send = async (url: string, options?: any) => {
    const own = options?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = deadline ? AbortSignal.any([own, deadline]) : own;
    let target = new URL(url);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      if (target.origin !== origin) {
        throw refusal(`A request to ${target.host} is refused: this client sends its token only to ${rootHost}.`, "Set GH_HOST to the host of the repository, then run the command again.");
      }
      const response = await (fetch ?? globalThis.fetch)(target.href, { ...options, redirect: "manual", signal });
      const location = REDIRECTS.has(response.status) && response.headers.get("location");
      // A caller of `redirect: "manual"` gets a redirect to another origin back and reads it without the token.
      if (!location || (options?.redirect === "manual" && new URL(location, target).origin !== origin)) {
        await response.clone().arrayBuffer();
        return response;
      }
      // Only 307 and 308 keep a write as it is.
      if (response.status < 307 && !["GET", "HEAD"].includes(options?.method)) break;
      target = new URL(location, target);
    }
    throw refusal("GitHub answered with a redirect that is not followed.", "Run the command with the current name of the repository.");
  };
  return new GitHubOctokit({
    auth: fake ? "fake-token" : await resolveToken(host, env),
    baseUrl: root,
    request: { fetch: send },
    retry: { doNotRetry: DO_NOT_RETRY, ...(retryBaseMs !== undefined && { retryAfterBaseValue: retryBaseMs }) },
    pacing: { env, cwd, sleep: sleep ?? (deadline && ((ms: number) => delay(ms, undefined, { signal: deadline }))), stubbed: Boolean(fetch), fake, signal: deadline },
  });
}
