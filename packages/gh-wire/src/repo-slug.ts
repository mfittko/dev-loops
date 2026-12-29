import { execFileSync } from "node:child_process";
import { gitEnvNoDirOverrides } from "./git-env.ts";

export interface RepoSlug {
  owner: string;
  name: string;
}

export interface RepoSlugOptions {
  errorMessage?: string;
  lowercase?: boolean;
}

export function isSafeRepoSegment(segment: unknown): boolean {
  return typeof segment === "string"
    && segment.length > 0
    && segment !== "."
    && segment !== ".."
    && !/[\\/]/.test(segment)
    && !/\s/.test(segment);
}

export function parseRepoSlug(
  repo: unknown,
  { errorMessage = "--repo must match <owner/name>", lowercase = false }: RepoSlugOptions = {},
): RepoSlug {
  return parseRepoSlugParts(repo, { errorMessage, lowercase });
}

export function parseRepoSlugParts(
  repo: unknown,
  { errorMessage = "repo must match <owner/name>", lowercase = false }: RepoSlugOptions = {},
): RepoSlug {
  if (typeof repo !== "string") {
    throw new Error(errorMessage);
  }

  const trimmed = repo.trim();
  const [rawOwner, rawName, ...rest] = trimmed.split("/");

  if (rest.length > 0 || !isSafeRepoSegment(rawOwner) || !isSafeRepoSegment(rawName)) {
    throw new Error(errorMessage);
  }

  const owner = lowercase ? rawOwner.toLowerCase() : rawOwner;
  const name = lowercase ? rawName.toLowerCase() : rawName;
  return { owner, name };
}

export function normalizeRepoSlug(
  repo: unknown,
  { errorMessage = "repo must match <owner/name>" }: { errorMessage?: string } = {},
): string {
  const { owner, name } = parseRepoSlugParts(repo, { errorMessage, lowercase: true });
  return `${owner}/${name}`;
}

/**
 * Lenient variant: trims and lowercases a slug string. Returns null for
 * non-strings, empty strings, or strings that cannot be trimmed to a
 * non-empty value. Does NOT validate owner/name structure.
 */
export function tryNormalizeRepoSlug(slug: unknown): string | null {
  if (typeof slug !== "string") {
    return null;
  }
  const trimmed = slug.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : null;
}

export function repoSlugEquals(left: unknown, right: unknown): boolean {
  const normalizedLeft = tryNormalizeRepoSlug(left);
  const normalizedRight = tryNormalizeRepoSlug(right);
  if (normalizedLeft === null || normalizedRight === null) {
    return left === right;
  }
  return normalizedLeft === normalizedRight;
}

export function dedupeRepoSlugOptions(options: Iterable<unknown>): string[] {
  const uniqueOptions: string[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    if (typeof option !== "string") {
      continue;
    }
    const trimmed = option.trim();
    const normalized = tryNormalizeRepoSlug(trimmed);
    if (normalized === null || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    uniqueOptions.push(trimmed);
  }
  return uniqueOptions;
}
// Parses a git remote URL into an <owner/name> slug, but only for github.com
// remotes. The URI form (scheme://[user@]host[:port]/path) is checked before
// the scp form (host:path), because the scp regex also matches URIs like
// https://... — checking scp first would misparse the host out of the scheme.
// A caller that also takes another host, such as an SSH alias, names it with `isGitHubHost`.
export function parseGitHubRemoteSlug(url: string, isGitHubHost: (host: string) => boolean = (name) => name === "github.com"): string | null {
  let host, path;
  const uri = url.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/);
  const scp = url.match(/^(?:[^@/]+@)?([^/:]+):(.+)$/);
  if (uri) {
    host = uri[1];
    path = uri[2];
  } else if (scp) {
    host = scp[1];
    path = scp[2];
  } else {
    return null;
  }
  if (!isGitHubHost(host.toLowerCase())) return null;
  const seg = path.match(/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!seg) return null;
  if (!isSafeRepoSegment(seg[1]) || !isSafeRepoSegment(seg[2])) return null;
  return `${seg[1]}/${seg[2]}`;
}

/**
 * Auto-detect <owner/name> from `git remote get-url origin`.
 * Returns the slug string on success, or null when detection fails
 * (no origin remote, not a git repo, non-github.com host, or unparseable URL).
 * Does NOT throw — callers should add their own context-specific error messages.
 */
export function detectRepoSlug(cwd?: string, isGitHubHost?: (host: string) => boolean): string | null {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      env: gitEnvNoDirOverrides(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return parseGitHubRemoteSlug(url, isGitHubHost);
  } catch {
    return null;
  }
}
