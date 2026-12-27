/**
 * The Octokit client, assembled from its plugins and its login. Octokit is loaded only when a client is
 * made, so the rest of the package runs without it (a hook, a checkout without an install).
 */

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
}

const REQUEST_TIMEOUT_MS = 60_000;

// The retry plugin's default list and 429, which would repeat the call after the refusal.
const DO_NOT_RETRY = [400, 401, 403, 404, 410, 422, 429, 451];

export async function createGitHubClient({ env = process.env, cwd, baseUrl, fetch, sleep, retryBaseMs }: GitHubClientOptions = {}): Promise<GitHubClient> {
  const host = githubHost(env);
  const root = baseUrl ?? apiRoot(host);
  if (!fetch) assertProxyUsable(new URL(root));
  const GitHubOctokit = await loadOctokit();
  // Octokit returns a text or binary body that was cut off as empty. Reading it here makes the loss a
  // failed fetch: status 500, so the retry plugin repeats a read.
  const send = async (url: string, options?: any) => {
    const response = await (fetch ?? globalThis.fetch)(url, { ...options, signal: options?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await response.clone().arrayBuffer();
    return response;
  };
  return new GitHubOctokit({
    auth: await resolveToken(host, env),
    baseUrl: root,
    request: { fetch: send },
    retry: { doNotRetry: DO_NOT_RETRY, ...(retryBaseMs !== undefined && { retryAfterBaseValue: retryBaseMs }) },
    pacing: { env, cwd, sleep, stubbed: Boolean(fetch), root },
  });
}
