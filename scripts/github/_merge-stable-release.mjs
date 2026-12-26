import { extractChangelogSection } from "../release/extract-changelog-section.mjs";

/**
 * True when the head releases a stable root version: it changes the root version
 * to one without a prerelease suffix, or changes that version's CHANGELOG.md
 * section. A failed read or parse returns true, which raises the merge class.
 *
 * @param {{ repoRoot: string, base: string, head: string, readSource: typeof import("./detect-checkpoint-evidence.mjs").readHeadDevloopsSource }} input
 */
export function detectStableRelease({ repoRoot, base, head, readSource }) {
  try {
    const read = (ref, file) => {
      const source = readSource(repoRoot, ref, file);
      if (!source?.ok) throw new Error(`could not read ${file} at ${ref}`);
      return source.raw;
    };
    const [baseVersion, headVersion] = [base, head].map((ref) => {
      const raw = read(ref, "package.json");
      return raw === null ? undefined : JSON.parse(raw).version;
    });
    const [baseLog, headLog] = [base, head].map((ref) => read(ref, "CHANGELOG.md"));
    // Build metadata may hold "-", so only the part before "+" decides.
    if (typeof headVersion !== "string" || headVersion.split("+")[0].includes("-")) return false;
    if (headVersion !== baseVersion) return true;
    if (headLog === null) return false;
    return extractChangelogSection(headLog, headVersion) !== extractChangelogSection(baseLog ?? "", headVersion);
  } catch {
    return true;
  }
}
