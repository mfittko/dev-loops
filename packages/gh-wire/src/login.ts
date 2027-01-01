/**
 * Where a request goes and with which login: the host, token and proxy rules of `gh`. A token variable
 * wins, else `gh auth token` is read once for each process. No message carries a token.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isLocalHost } from "./test-mode-write-guard.ts";

const GH_TIMEOUT_MS = 10_000;
const tokens = new Map<string, Promise<string>>();

const refusal = (message: string, recovery: string) =>
  Object.assign(new Error(`${message} ${recovery}`), { code: "GH_API_ERROR", recovery });
// A refusal of the configuration, which `isConfigRefusal` tells from a missing login.
const configRefusal = (message: string, recovery: string) => Object.assign(refusal(message, recovery), { configRefusal: true });

/** The host of `GH_HOST`, as `gh` reads it. The token is sent there, so only a bare host name is accepted. */
export function githubHost(env: NodeJS.ProcessEnv): string {
  const host = env.GH_HOST?.trim().toLowerCase() || "github.com";
  // `URL.canParse` rejects a port above 65535.
  if (!/^[a-z0-9.-]+(:\d+)?$/u.test(host) || !URL.canParse(`https://${host}`)) {
    throw configRefusal("GH_HOST is not a host name.","Set GH_HOST to a name such as github.example.com, or unset it.");
  }
  if (host.endsWith(".ghe.com")) return host.split(".").slice(-3).join(".");
  return host === "www.github.com" || host === "api.github.com" ? "github.com" : host;
}

export const apiRoot = (host: string) =>
  host === "github.com" ? "https://api.github.com" : host.endsWith(".ghe.com") ? `https://api.${host}` : `https://${host}/api/v3`;

// An HTTP header rejects other characters with a message that quotes the value.
function assertHeaderSafe(token: string, source: string, recovery = `Set ${source} to the token alone.`): string {
  if (!/^[\x21-\x7e]+$/u.test(token)) throw configRefusal(`The token from ${source} has a space, a control character or a non-ASCII character.`, recovery);
  return token;
}

export async function resolveToken(host: string, env: NodeJS.ProcessEnv): Promise<string> {
  const names = host === "github.com" || host.endsWith(".ghe.com") ? ["GH_TOKEN", "GITHUB_TOKEN"] : ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const name = names.find((candidate) => env[candidate]?.trim());
  if (name) return assertHeaderSafe(env[name]!.trim(), name);
  const key = [host, env.PATH, env.GH_CONFIG_DIR, env.HOME].join("\0");
  let token = tokens.get(key);
  if (!token) {
    const login = host === "github.com" ? "gh auth login" : `gh auth login --hostname ${host}`;
    const otherHost = env.GH_HOST?.trim() ? "" : " For a login on another host, set GH_HOST.";
    const missing = () => refusal(`No GitHub login for ${host}.`, `Run \`${login}\`, or set ${names[0]}.${otherHost}`);
    token = promisify(execFile)("gh", ["auth", "token", "--hostname", host], { env, timeout: GH_TIMEOUT_MS }).then(
      ({ stdout }) => {
        if (!stdout.trim()) throw missing();
        return assertHeaderSafe(stdout.trim(), "gh auth token", `Run \`${login}\` again.`);
      },
      (error) => {
        if (error.code === "ENOENT") throw refusal("The gh program was not found.", `Install gh and run \`${login}\`, or set ${names[0]}.`);
        if (error.killed) throw refusal(`\`gh auth token\` did not answer within ${GH_TIMEOUT_MS / 1000} s.`, `Run the command again, or set ${names[0]}.`);
        throw missing();
      },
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
export function assertProxyUsable(url: URL): void {
  if (process.versions.bun || isLocalHost(url)) return;
  const lower = `${url.protocol.slice(0, -1)}_proxy`;
  const name = [lower, lower.toUpperCase()].find((candidate) => process.env[candidate]);
  if (!name) return;
  if (process.env.NODE_USE_ENV_PROXY === "1" || [...process.execArgv, process.env.NODE_OPTIONS ?? ""].join(" ").includes("--use-env-proxy")) return;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const excluded = String(process.env.no_proxy ?? process.env.NO_PROXY ?? "").split(",").map((entry) => entry.trim().toLowerCase().replace(/^\*?\./u, "")).filter(Boolean);
  const matches = (entry: string) => {
    const [, host, only] = /^(.*?)(?::(\d+))?$/u.exec(entry)!;
    return (!only || only === port) && (host === "*" || url.hostname === host || url.hostname.endsWith(`.${host}`));
  };
  if (excluded.some(matches)) return;
  throw configRefusal(`${name} is set, but this Node process does not use it.`, "Set NODE_USE_ENV_PROXY=1 and run the command again.");
}
