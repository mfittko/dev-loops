import { execFileSync } from "node:child_process";
import { gitEnvNoDirOverrides } from "../loop/_repo-root-resolver.mts";
import { extractChangelogSection } from "../lib/release-changelog.mts";

const defaultMergeBase = ({ base, head, repoRoot }: { base: string; head: string; repoRoot: string }) =>
  execFileSync("git", ["merge-base", base, head], { cwd: repoRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();

/**
 * True when the head releases a stable root version: since its merge base with
 * `base` it changes the root version to one without a prerelease suffix, or
 * changes that version's CHANGELOG.md section. A failed merge-base, read or
 * parse returns true, which raises the merge class.
 *
 * @param {{ repoRoot: string, base: string, head: string, readSource: typeof import("./detect-checkpoint-evidence.mts").readHeadDevloopsSource, mergeBase?: typeof defaultMergeBase }} input
 */
export function detectStableRelease({ repoRoot, base, head, readSource, mergeBase = defaultMergeBase }: { repoRoot: string; base: string; head: string; readSource: (repoRoot: string, ref: string, file: string) => { ok: boolean; raw?: string | null }; mergeBase?: typeof defaultMergeBase }) {
  try {
    const read = (ref: string, file: string) => {
      const source = readSource(repoRoot, ref, file);
      if (!source?.ok) throw new Error(`could not read ${file} at ${ref}`);
      return source.raw as string | null; // cast: a successful read always sets `raw`.
    };
    const versionOf = (raw: string | null) => (raw === null ? undefined : JSON.parse(raw).version);
    const headPackage = read(head, "package.json");
    const headLog = read(head, "CHANGELOG.md");
    // A head without a root package.json releases nothing, so it needs no base.
    if (headPackage === null) return false;
    const headVersion = versionOf(headPackage);
    // The base tip can move past the branch point, so compare with what the head started from.
    const from = mergeBase({ base, head, repoRoot });
    const baseVersion = versionOf(read(from, "package.json"));
    const baseLog = read(from, "CHANGELOG.md");
    // Build metadata may hold "-", so only the part before "+" decides.
    if (typeof headVersion !== "string" || headVersion.split("+")[0].includes("-")) return false;
    if (baseVersion === undefined) return false;
    if (headVersion !== baseVersion) return true;
    if (headLog === null || baseLog === null) return false;
    // A heading may omit the "v" that the root version holds.
    const bare = headVersion.replace(/^v/, "");
    return extractChangelogSection(headLog, bare) !== extractChangelogSection(baseLog, bare);
  } catch {
    return true;
  }
}
