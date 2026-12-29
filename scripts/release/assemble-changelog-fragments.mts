import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  FRAGMENTS_DIR,
  FRAGMENT_SECTIONS,
  fragmentBodyClosesSection,
  fragmentFormatErrors,
  groupUnreleasedLines,
  isChangelogFragmentPath,
  locateUnreleased,
  parseFragment,
} from "../lib/release-changelog.mts";

/**
 * Changeset-fragment CHANGELOG (LIFECYCLE-CHANGELOG-COMPLETENESS in
 * skills/docs/pr-lifecycle-contract.md).
 *
 * Each PR records its changelog note as a NEW, uniquely named fragment file
 * under `changes/` instead of editing the shared `CHANGELOG.md` Unreleased
 * section. Uniquely named fragments never collide, so concurrent PRs stop
 * conflicting on the changelog. At release, `assembleFragments` splices every
 * pending fragment into the `## Unreleased` section and the fragments are
 * removed; the existing bump stamp (`stampChangelog`) then promotes Unreleased
 * to the version heading unchanged.
 */

export interface Fragment {
  name: string;
  content: string;
}

/**
 * Read every pending fragment under `<repoRoot>/changes/`, filename-sorted for a
 * deterministic assembly order. README and non-`.md` files are skipped. A
 * genuinely absent directory (`ENOENT`) yields an empty list (fail soft: no
 * fragments to assemble). Any OTHER read failure — `changes/` unreadable or not
 * a directory (`ENOTDIR`) — is rethrown, so the release never SILENTLY omits
 * pending notes it could not read.
 */
export function readFragments(repoRoot: string): Fragment[] {
  const dir = path.join(repoRoot, FRAGMENTS_DIR);
  // The `changes/` directory itself must be a REAL directory, checked with lstat
  // (which does NOT follow a final symlink) before enumeration. A commit could
  // replace `changes/` with a symlink to an external directory; following it
  // would read external `*.md` files into CHANGELOG.md and later rmSync-delete
  // those host paths at release. Reject a symlinked/non-directory `changes/`.
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  if (!dirStat.isDirectory()) {
    throw new Error(
      `${FRAGMENTS_DIR}/ must be a real directory, not a ${dirStat.isSymbolicLink() ? "symlink" : "non-directory"}; refusing to enumerate it`,
    );
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        // REGULAR files only. A symlink is deliberately excluded (not followed):
        // an untrusted PR could add `changes/x.md` symlinked to an arbitrary host
        // file, and following it would copy that file's contents into CHANGELOG.md
        // (data disclosure). The gate applies the same regular-file-only policy,
        // so a symlinked fragment is rejected by both — never accepted-then-dropped.
        e.isFile() &&
        isChangelogFragmentPath(`${FRAGMENTS_DIR}/${e.name}`),
    )
    .map((e) => {
      const content = readFileSync(path.join(dir, e.name), "utf8");
      // Fail closed on a malformed body that would truncate the release section
      // (a `## ` heading). The PR gate rejects this too, so at release it should
      // never occur — but a silent drop of consumed notes must never happen.
      if (fragmentBodyClosesSection(content)) {
        throw new Error(
          `changeset fragment ${FRAGMENTS_DIR}/${e.name} contains a level-2 "## " heading, which would truncate the assembled release section; fragments must be bullet lines (level-3 "### " is allowed)`,
        );
      }
      const formatErrors = fragmentFormatErrors(content);
      if (formatErrors.length > 0) {
        throw new Error(
          `changeset fragment ${FRAGMENTS_DIR}/${e.name} breaks the fragment format: ${formatErrors.join("; ")}`,
        );
      }
      return { name: e.name.replace(/\.md$/, ""), content };
    })
    // Byte-wise name sort (not localeCompare): a locale-independent order so the
    // assembled bullet order is reproducible across environments.
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Merge pending fragment bodies into the `## Unreleased` section, preserving
 * any existing Unreleased entries and the rest of the file. Existing entries are
 * grouped like fragments (a `### Added|Changed|Fixed` line switches section;
 * entries before any heading are `Changed`) and precede fragment entries. An
 * existing line that cannot be grouped throws instead of being guessed. Fragments with
 * empty content are ignored (an empty fragment documents nothing). When no
 * `## Unreleased` section exists it is created above the first version heading.
 *
 * Pure: no I/O. Deterministic filename order (caller sorts, e.g. readFragments).
 *
 * @returns New changelog text and the names of the fragments that were
 *   assembled (empty when none applied).
 */
export function assembleFragments({ changelog, fragments }: { changelog: string; fragments: Fragment[] }) {
  const frags = (Array.isArray(fragments) ? fragments : [])
    .filter((f) => f && typeof f.content === "string" && f.content.trim() !== "");
  if (frags.length === 0) return { changelog: String(changelog ?? ""), consumed: [] as string[] };

  const consumed = frags.map((f) => f.name);
  const lines = String(changelog ?? "").split("\n");
  const { headingIdx, tail } = locateUnreleased(lines);

  // One heading per section, in FRAGMENT_SECTIONS order; empty sections omitted.
  // Existing Unreleased entries come first, then fragment entries.
  const { bySection, errors } = groupUnreleasedLines(headingIdx === -1 ? [] : lines.slice(headingIdx + 1, tail));
  if (errors.length > 0) {
    throw new Error(`${errors[0]}; fold it by hand before assembling fragments`);
  }
  for (const f of frags) {
    const formatErrors = fragmentFormatErrors(f.content);
    if (formatErrors.length > 0) {
      throw new Error(`changeset fragment ${f.name} breaks the fragment format: ${formatErrors.join("; ")}`);
    }
    const { section, lines: body } = parseFragment(f.content);
    bySection.get(section)!.push(...body);
  }
  const block = FRAGMENT_SECTIONS
    .filter((name) => bySection.get(name)!.length > 0)
    .map((name) => `### ${name}\n\n${bySection.get(name)!.join("\n")}`)
    .join("\n\n");

  if (headingIdx === -1) {
    // No Unreleased section: create one above the first version heading (or at
    // EOF when the file has no `## ` heading yet).
    const firstSection = lines.findIndex((l) => /^##\s/.test(l));
    const insertAt = firstSection === -1 ? lines.length : firstSection;
    lines.splice(insertAt, 0, "## Unreleased", "", block, "");
    return { changelog: lines.join("\n"), consumed };
  }

  // Replace the Unreleased body with the merged block.
  lines.splice(headingIdx + 1, tail - headingIdx - 1, "", block);
  return { changelog: lines.join("\n"), consumed };
}
