// The internal-only verdict of a pull request: every changed file matches internalPathPatterns.
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { readPrFilePaths } from "@dev-loops/core/github/ci-reads";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";

interface Target { repo: string; pr: number }
export interface InternalOnlyRuntime { env?: NodeJS.ProcessEnv }

/** The valid patterns as regular expressions; an invalid one is left out. */
export function buildPatternMatchers(patterns: string[]): RegExp[] {
  return patterns.flatMap((pattern) => {
    try {
      return [new RegExp(pattern)];
    } catch {
      return [];
    }
  });
}

/** The files that match no pattern. A list with a file and no such file is internal-only. */
export function consumerFiles(files: string[], patterns: string[]): string[] {
  const matchers = buildPatternMatchers(patterns);
  return files.filter((file) => !matchers.some((matcher) => matcher.test(file)));
}

/**
 * Detect whether a PR is internal-only using a configurable whitelist.
 *
 * Single-whitelist logic:
 * - If ALL changed files match at least one internal pattern → internalOnly=true
 * - If ANY changed file doesn't match any pattern → internalOnly=false
 * - No blacklist needed — a non-matching file is consumer-facing by definition.
 */
export async function detectInternalOnly(options: Target, { env = process.env }: InternalOnlyRuntime = {}) {
  // Strict: a broken .devloops throws config_load_failed instead of falling back to the shipped patterns.
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) });
  const { owner, name } = parseRepoSlug(options.repo);
  const files = await readPrFilePaths({ owner, repo: name, pr: options.pr }, { env, cwd: process.cwd(), signal: AbortSignal.timeout(60_000) });
  const verdict = (internalOnly: boolean, reason: string) => ({ ok: true, internalOnly, files, reason, repo: options.repo, pr: options.pr });

  if (files.length === 0) return verdict(false, "No files changed; cannot determine internal-only status");

  // Single whitelist: any non-matching file → NOT internal-only
  const nonMatching = consumerFiles(files, config.internalPathPatterns ?? []);
  if (nonMatching.length > 0) return verdict(false, `Consumer-facing file(s) changed: ${nonMatching.join(", ")}`);

  return verdict(true, `All ${files.length} changed file(s) are internal tooling only (scripts/docs/tests/config)`);
}
