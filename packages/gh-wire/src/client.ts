/**
 * The Octokit client and its login. `gh` stays the source of the login: a token variable wins,
 * else `gh auth token` is read once for each process. No message carries a token.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { retry } from "@octokit/plugin-retry";

import { pacing } from "./pacing-plugin.ts";

// `pacing` is listed before `retry`, so its hooks also run for each repeat.
const GitHubOctokit = Octokit.plugin(pacing, paginateRest, retry);

export type GitHubClient = InstanceType<typeof GitHubOctokit>;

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

const GH_TIMEOUT_MS = 10_000;
// The retry plugin's default list and 429, which would repeat the call after the refusal.
const DO_NOT_RETRY = [400, 401, 403, 404, 410, 422, 429, 451];
const tokens = new Map<string, Promise<string>>();

const refusal = (message: string, recovery: string) =>
  Object.assign(new Error(`${message} ${recovery}`), { code: "GH_API_ERROR", recovery });

/** The host of `GH_HOST`, as `gh` reads it. The token is sent there, so only a bare host name is accepted. */
function githubHost(env: NodeJS.ProcessEnv): string {
  const host = env.GH_HOST?.trim().toLowerCase() || "github.com";
  if (!/^[a-z0-9.-]+(:\d+)?$/u.test(host)) throw refusal("GH_HOST is not a host name.", "Set GH_HOST to a name such as github.example.com, or unset it.");
  return host;
}

const apiRoot = (host: string) =>
  host === "github.com" ? "https://api.github.com" : host.endsWith(".ghe.com") ? `https://api.${host}` : `https://${host}/api/v3`;

function resolveToken(host: string, env: NodeJS.ProcessEnv): Promise<string> {
  const names = host === "github.com" || host.endsWith(".ghe.com") ? ["GH_TOKEN", "GITHUB_TOKEN"] : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const fromVariable = names.map((name) => env[name]?.trim()).find(Boolean);
  if (fromVariable) return Promise.resolve(fromVariable);
  const key = [host, env.PATH, env.GH_CONFIG_DIR, env.HOME].join("\0");
  let token = tokens.get(key);
  if (!token) {
    const login = host === "github.com" ? "gh auth login" : `gh auth login --hostname ${host}`;
    const missing = () => refusal(`No GitHub login for ${host}.`, `Run \`${login}\`, or set ${names[0]}.`);
    token = promisify(execFile)("gh", ["auth", "token", "--hostname", host], { env, timeout: GH_TIMEOUT_MS }).then(
      ({ stdout }) => {
        if (!stdout.trim()) throw missing();
        return stdout.trim();
      },
      () => { throw missing(); },
    );
    tokens.set(key, token);
    token.catch(() => tokens.delete(key));
  }
  return token;
}

/**
 * Node's `fetch` reads the proxy variables only when the process started with `NODE_USE_ENV_PROXY=1`
 * or `--use-env-proxy`; Bun always reads them. Refuse instead of going around a configured proxy.
 */
function assertProxyUsable(url: URL): void {
  if (process.versions.bun || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
  const lower = `${url.protocol.slice(0, -1)}_proxy`;
  const name = [lower, lower.toUpperCase()].find((candidate) => process.env[candidate]);
  if (!name) return;
  if (process.env.NODE_USE_ENV_PROXY === "1" || [...process.execArgv, process.env.NODE_OPTIONS ?? ""].join(" ").includes("--use-env-proxy")) return;
  const excluded = String(process.env.no_proxy ?? process.env.NO_PROXY ?? "").split(",").map((entry) => entry.trim().replace(/^\*?\./u, "").replace(/:\d+$/u, "")).filter(Boolean);
  if (excluded.some((entry) => entry === "*" || url.hostname === entry || url.hostname.endsWith(`.${entry}`))) return;
  throw refusal(`${name} is set, but this Node process does not use it.`, "Set NODE_USE_ENV_PROXY=1 and run the command again.");
}

export async function createGitHubClient({ env = process.env, cwd, baseUrl, fetch, sleep, retryBaseMs }: GitHubClientOptions = {}): Promise<GitHubClient> {
  const host = githubHost(env);
  const root = baseUrl ?? apiRoot(host);
  if (!fetch) assertProxyUsable(new URL(root));
  return new GitHubOctokit({
    auth: await resolveToken(host, env),
    baseUrl: root,
    ...(fetch && { request: { fetch } }),
    retry: { doNotRetry: DO_NOT_RETRY, ...(retryBaseMs !== undefined && { retryAfterBaseValue: retryBaseMs }) },
    pacing: { env, cwd, sleep, stubbed: Boolean(fetch) },
  });
}
