/**
 * The changelog reader and the changeset fragment grammar (LIFECYCLE-CHANGELOG-COMPLETENESS in
 * skills/docs/pr-lifecycle-contract.md). Only node: builtins: the release workflows load it before
 * any install.
 */

export const FRAGMENTS_DIR = "changes";

// The one `## Unreleased` heading matcher (test it per line) and the one `## <version>` heading
// builder: "## " + exact version token (optional "v"), then whitespace or end of line, so "0.5.0"
// never matches "0.5.0-rc1" or "0.5.01".
export const UNRELEASED_HEADING_RE = /^##\s+Unreleased\b/i;
export function versionHeadingRe(version: string, flags = "") {
  return new RegExp(`^##\\s+v?${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`, flags);
}

/**
 * Extract the changelog block for a single version.
 *
 * Matches a heading line of the form "## <version>" optionally followed by
 * " - <date>" (or any trailing text), and returns everything up to but not
 * including the next "## " heading. Returns null when no matching section
 * exists (fail closed — caller must not synthesize notes).
 *
 * @param changelog - Full CHANGELOG.md contents.
 * @param version - Version without a leading "v" (e.g. "0.5.0").
 * @returns Trimmed section body (without the heading), or null.
 */
export function extractChangelogSection(changelog: string, version: string) {
  const lines = changelog.split("\n");
  // A heading is "## " followed by the exact version token, then either end of
  // line or a non-version-character (space / "-"). This avoids "0.5.0" matching
  // "0.5.0-rc1" or "0.5.01".
  const headingRe = versionHeadingRe(version);

  const start = lines.findIndex((line) => headingRe.test(line));
  if (start === -1) {
    return null;
  }

  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) {
      break;
    }
    body.push(line);
  }

  return body.join("\n").trim();
}

/**
 * Whether a fragment body would prematurely CLOSE the changelog section it is
 * spliced into. `stampChangelog`/`extractChangelogSection` treat the next line
 * matching `/^##\s/` (a level-2 heading) as the end of the `## Unreleased` /
 * `## <version>` section, so a `## Foo` line inside a fragment would drop every
 * following entry from the assembled release notes. A level-3+ heading
 * (`### Added`) is fine — only exactly `##` + whitespace closes a section. The
 * documented fragment format is Keep-a-Changelog bullet lines.
 */
export function fragmentBodyClosesSection(content: unknown) {
  return /^##\s/m.test(String(content ?? ""));
}

/** Section headings a fragment may declare, in release order. */
export const FRAGMENT_SECTIONS = ["Added", "Changed", "Fixed"];
const DEFAULT_SECTION = "Changed";
const SECTION_LINE_RE = /^###\s+(Added|Changed|Fixed)\s*$/;
const HEADING_RE = /^#{1,6}\s/;
export const MAX_ENTRY_CHARS = 200;
const ENTRY_LINK_RE = /\(#\d+(?:,\s*#\d+)*\)$/;
const BOLD_LEAD_RE = /^-\s+(\*\*|__)/;

/**
 * Split a fragment into its section and its non-blank body lines. The section
 * comes from a `### Added|Changed|Fixed` first line; it defaults to `Changed`.
 */
export function parseFragment(content: unknown) {
  const lines = String(content ?? "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");
  const match = lines.length > 0 ? SECTION_LINE_RE.exec(lines[0]!) : null;
  return match
    ? { section: match[1]!, lines: lines.slice(1) }
    : { section: DEFAULT_SECTION, lines };
}

/**
 * Format violations of a fragment body. Each entry is one `- <effect> (#NNN)`
 * line of at most MAX_ENTRY_CHARS characters with no bold lead, under at most
 * one leading `### Added|Changed|Fixed` section line. Each message names its rule.
 */
export function fragmentFormatErrors(content: unknown) {
  const errors: string[] = [];
  const all = String(content ?? "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const headings = all.filter((l) => HEADING_RE.test(l));
  const { lines } = parseFragment(content);
  if (headings.length > 1) {
    errors.push("section-heading rule: more than one section heading; use one ### Added, ### Changed or ### Fixed line at the top");
  } else if (headings.length === 1 && lines.length === all.length) {
    errors.push("section-heading rule: the only allowed heading is a first-line ### Added, ### Changed or ### Fixed");
  }
  if (lines.length === 0) errors.push("one-line rule: the fragment has no entries");
  for (const line of lines) {
    if (HEADING_RE.test(line)) continue; // reported by the section-heading rule
    const excerpt = line.slice(0, 60);
    if (!line.startsWith("-")) {
      errors.push(`one-line rule: continuation or non-entry line (each entry is one "- " line): ${excerpt}`);
      continue;
    }
    if (!/^- \S/.test(line)) {
      errors.push(`entry-prefix rule: an entry starts with exactly "- " and then text: ${excerpt}`);
    } else if (line.slice(2).replace(ENTRY_LINK_RE, "").trim() === "") {
      errors.push(`entry-text rule: an entry has text before its (#NNN) link: ${excerpt}`);
    }
    if (line.length > MAX_ENTRY_CHARS) {
      errors.push(`200-character rule: entry is ${line.length} characters: ${excerpt}`);
    }
    if (BOLD_LEAD_RE.test(line)) errors.push(`no-bold-lead rule: entry opens with bold text: ${excerpt}`);
    if (!ENTRY_LINK_RE.test(line)) errors.push(`link rule: entry does not end with an (#NNN) issue or PR link: ${excerpt}`);
  }
  return errors;
}

/**
 * Whether a path is a changeset fragment: `changes/<slug>.md`, excluding the
 * convention `changes/README.md` (which documents the directory, not a change).
 *
 * @param file - A Git-reported repository-relative path (always
 *   `/`-separated; backslashes are NOT normalized and never match).
 */
export function isChangelogFragmentPath(file: unknown) {
  // Match Git's canonical path shape verbatim: Git always reports `/`-separated
  // paths on every OS. Do NOT normalize `\` to `/` — a POSIX file literally
  // named `changes\foo.md` (backslash in the basename) is a root-level file,
  // NOT `changes/foo.md`, so normalizing would let the gate accept a path the
  // assembler (which enumerates `<repoRoot>/changes/`) never sees.
  const match = /^changes\/([^/]+)\.md$/.exec(String(file ?? ""));
  if (!match) return false;
  return match[1]!.toLowerCase() !== "readme";
}

/**
 * Index of the `## Unreleased` heading (-1 when absent) and the end of its body:
 * just before the next `## ` heading (or EOF), trailing blank lines excluded.
 */
export function locateUnreleased(lines: string[]) {
  const headingIdx = lines.findIndex((l) => UNRELEASED_HEADING_RE.test(l));
  let tail = lines.length;
  if (headingIdx !== -1) {
    for (let i = headingIdx + 1; i < lines.length; i += 1) {
      if (/^##\s/.test(lines[i]!)) {
        tail = i;
        break;
      }
    }
    while (tail > headingIdx + 1 && lines[tail - 1]!.trim() === "") tail -= 1;
  }
  return { headingIdx, tail };
}

/**
 * Group `## Unreleased` body lines by section. A `### Added|Changed|Fixed` line
 * switches section; entries before any heading are `Changed`. Every other
 * non-blank, non-`- ` line is an error naming the unreleased-line rule.
 * The release fold also groups prerelease section bodies, naming them via `where`.
 *
 * @param [where] - Names the section in error messages.
 * @returns ordered = (section, entry) pairs in document order
 */
export function groupUnreleasedLines(bodyLines: string[], where = 'the existing "## Unreleased" section') {
  const bySection = new Map<string, string[]>(FRAGMENT_SECTIONS.map((name) => [name, []]));
  const ordered: [string, string][] = [];
  const errors: string[] = [];
  let section = DEFAULT_SECTION;
  for (const raw of bodyLines) {
    const line = raw.trimEnd();
    if (line === "") continue;
    const match = SECTION_LINE_RE.exec(line);
    if (match) section = match[1]!;
    else if (line.startsWith("- ")) {
      bySection.get(section)!.push(line);
      ordered.push([section, line]);
    }
    else {
      errors.push(
        `unreleased-line rule: ${where} has a line that is neither a "- " entry nor a ### Added, ### Changed or ### Fixed heading: ${line.slice(0, 60)}`,
      );
    }
  }
  return { bySection, ordered, errors };
}

/**
 * Lines in the `## Unreleased` section of a changelog that assembly cannot
 * group. The validator and `assembleFragments` share this parsing, so a
 * changelog the PR gate accepts never stops the release.
 */
export function unreleasedFormatErrors(changelog: unknown) {
  const lines = String(changelog ?? "").split("\n");
  const { headingIdx, tail } = locateUnreleased(lines);
  return headingIdx === -1 ? [] : groupUnreleasedLines(lines.slice(headingIdx + 1, tail)).errors;
}
