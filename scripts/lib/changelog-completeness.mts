/** The changelog completeness check of `test:docs` and of the PR creation. */
import { lstat, readdir, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

import { createGitClient as createDocGitClient, resolveBaseRef } from "./_doc-git-client.mts";
import { gitEnvNoDirOverrides } from "./repo-root.mts";
import { classifyFile } from "@dev-loops/core/analysis/diff-analyzer";
import { ConfigLoadFailedError, configLoadFailure, loadDevLoopConfig, resolveClassifyRules, selectConfigSource } from "@dev-loops/core/config";
import {
  FRAGMENTS_DIR,
  fragmentBodyClosesSection,
  fragmentFormatErrors,
  isChangelogFragmentPath,
  unreleasedFormatErrors,
} from "./release-changelog.mts";

const CHANGELOG_PATH = "CHANGELOG.md";

interface ChangeInput {
  commitSubjects: string[];
  files: string[];
  rules?: Parameters<typeof classifyFile>[1];
  prTitle?: string;
}

/**
 * Conventional-commit type vocabulary, pinned to the same set the worktree
 * commit-msg guard enforces (`packages/core/src/loop/commit-msg-guard.mts`).
 * Only the guard's TYPE vocabulary is pinned here, not its stricter subject
 * regex: the PR-seam parser below additionally accepts a scope-less subject
 * and a breaking-change `!` suffix, so `feat!: ...` classifies as notable
 * even though the commit-msg guard would refuse that subject shape.
 * A `feat` or `fix` subject marks the change as notable (user-facing), so the
 * PR must document it in the CHANGELOG.
 */
export const NOTABLE_COMMIT_TYPES = new Set(["feat", "fix"]);

/** All conventional-commit types recognized by the commit-msg guard. */
const CONVENTIONAL_TYPES = new Set([
  ...NOTABLE_COMMIT_TYPES,
  "chore",
  "docs",
  "test",
  "refactor",
  "revert",
  "perf",
  "style",
  "ci",
  "build",
]);

const CONVENTIONAL_SUBJECT_RE = /^([a-z]+)(?:\([^()\n]+\))?!?:\s+\S/u;

/**
 * Parse the conventional-commit type from a commit subject line.
 * Returns null for non-conventional subjects (same type vocabulary as the
 * commit-msg guard, reusing its existing detection rather than a new heuristic;
 * the subject shape here is looser than the guard's — scope-less subjects and
 * a breaking-change `!` suffix are accepted).
 */
export function parseConventionalType(subject: unknown) {
  const match = CONVENTIONAL_SUBJECT_RE.exec(String(subject ?? ""));
  if (!match) return null;
  const type = match[1]!;
  return CONVENTIONAL_TYPES.has(type) ? type : null;
}

/** The item texts under `## Unreleased` in a Keep-a-Changelog file (marker and leading whitespace stripped). */
export function extractUnreleasedItems(changelog: unknown) {
  const lines = String(changelog ?? "").split(/\r?\n/);
  const items: string[] = [];
  let inUnreleased = false;
  for (const line of lines) {
    if (/^##\s+Unreleased\b/i.test(line)) {
      inUnreleased = true;
      continue;
    }
    if (inUnreleased && /^##\s+\S/.test(line)) break;
    if (!inUnreleased) continue;
    const match = /^\s*[-*+]\s+(.*\S)\s*$/.exec(line);
    if (match) items.push(match[1]!);
  }
  return items;
}

/**
 * Whether the described change is "notable" and therefore must add a
 * `## Unreleased` CHANGELOG entry. Reuses the existing change classifier:
 * a conventional `feat`/`fix` commit subject, or a changed file that
 * classifies as code (`classifyFile()` from the diff analyzer — covers
 * packages/core and scripts source, excludes docs/config/test-only diffs).
 */
export function isNotableChange({ commitSubjects, files, rules, prTitle }: ChangeInput) {
  return notableTrigger({ commitSubjects, files, rules, prTitle }) !== null;
}

/**
 * Names what makes the change notable, or null. A conventional PR title is the
 * only subject input (squash merge keeps just the title); otherwise the branch
 * commit subjects decide. The code-file rule applies in every case.
 */
function notableTrigger({ commitSubjects, files, rules, prTitle }: ChangeInput) {
  const subjects = Array.isArray(commitSubjects) ? commitSubjects : [];
  const paths = Array.isArray(files) ? files : [];
  const title = typeof prTitle === "string" ? prTitle.trim() : "";
  if (title && parseConventionalType(title) !== null) {
    if (NOTABLE_COMMIT_TYPES.has(parseConventionalType(title)!)) return "feat/fix PR title";
  } else if (subjects.some((s) => NOTABLE_COMMIT_TYPES.has(parseConventionalType(s)!))) {
    return "feat/fix commit";
  }
  return paths.some((f) => classifyFile(f, rules) === "code") ? "code-file diff" : null;
}

/**
 * Core check: a notable change must add at least one list item under
 * `## Unreleased` relative to the base. "Added" is endpoint-based: the head
 * Unreleased section contains an item text absent from the base section.
 * Consequence: a reworded item (new text absent from base) satisfies the
 * requirement, while keeping the exact item text does not — intermediate
 * churn within the PR is not observed.
 *
 * A changeset fragment (a NEWLY ADDED `changes/<slug>.md` file) satisfies the
 * requirement in place of a direct `CHANGELOG.md` edit: uniquely named
 * fragments never collide, so concurrent PRs stop conflicting on the changelog.
 * The contract requires a NEW fragment, so only ADDED paths count — a modified
 * or deleted existing `changes/*.md` does not satisfy the gate. `addedFiles`
 * carries the base→HEAD `--diff-filter=A` list; it defaults to `files` only for
 * direct callers that do not separate them (the CLI always passes the added
 * list). The legacy path (an added `## Unreleased` item) still passes for
 * backward compatibility.
 */
export function validateChangelogCompleteness({
  baseChangelog,
  headChangelog,
  commitSubjects,
  files,
  addedFiles,
  rules,
  prTitle,
}: ChangeInput & { baseChangelog: string; headChangelog: string; addedFiles?: string[] }) {
  const trigger = notableTrigger({ commitSubjects, files, rules, prTitle });
  const notable = trigger !== null;
  if (!notable) return { notable, addedItems: [] as string[], addedFragment: false, errors: [] as string[] }; // cast: a bare `[]` does not name the item type.

  const addedPaths = Array.isArray(addedFiles)
    ? addedFiles
    : (Array.isArray(files) ? files : []);
  const addedFragment = addedPaths.some((f) => isChangelogFragmentPath(f));

  const baseItems = new Set(extractUnreleasedItems(baseChangelog));
  const headItems = extractUnreleasedItems(headChangelog);
  const addedItems = headItems.filter((item) => !baseItems.has(item));

  const errors: string[] = [];
  if (!addedFragment && addedItems.length === 0) {
    errors.push(
      `notable change (${trigger}) records no changelog note; the PR is blocked until it either adds a changeset fragment (a new changes/<slug>.md file) or adds a list item under '## Unreleased' in CHANGELOG.md (LIFECYCLE-CHANGELOG-COMPLETENESS, issues #1864/#2293)`,
    );
  }
  return { notable, addedItems, addedFragment, errors };
}

// Keep base resolution and existing validator operations on the shared client.
// Lifecycle preflights validate committed bodies, allowing checkout line endings.
export function createGitClient(root: string, exec = promisify(execFile)) {
  return {
    ...createDocGitClient(root, exec),
    async assertHeadInputs() {
      const bodies = new Map<string, string>();
      const { stdout } = await exec("git", ["ls-tree", "-rz", "HEAD", "--", CHANGELOG_PATH, FRAGMENTS_DIR], { cwd: root, env: gitEnvNoDirOverrides() });
      const entries = new Map(stdout.split("\0").filter(Boolean).map((row) => {
        const tab = row.indexOf("\t");
        return [row.slice(tab + 1), row.slice(0, tab).split(" ")] as const;
      }).filter(([file]) => file === CHANGELOG_PATH || isChangelogFragmentPath(file)));
      const changesStat = await lstat(path.join(root, FRAGMENTS_DIR)).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (changesStat && !changesStat.isDirectory()) throw new Error(`${FRAGMENTS_DIR}/: validation input differs from HEAD; expected a real directory`);
      const pending = changesStat ? await readdir(path.join(root, FRAGMENTS_DIR)) : [];
      const inputs = new Set([CHANGELOG_PATH, ...entries.keys(), ...pending.map((name) => `${FRAGMENTS_DIR}/${name}`).filter(isChangelogFragmentPath)]);
      for (const file of inputs) {
        const stat = await lstat(path.join(root, file)).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        const entry = entries.get(file);
        if (!entry && !stat) continue;
        const [mode, type, oid] = entry ?? [];
        if (!stat?.isFile() || type !== "blob" || !["100644", "100755"].includes(mode!)) {
          throw new Error(`${file}: validation input differs from HEAD; commit regular changelog inputs before retrying`);
        }
        const { stdout: committed } = await exec("git", ["cat-file", "blob", oid!], { cwd: root, env: gitEnvNoDirOverrides(), encoding: "buffer" });
        const body = committed.toString("utf8");
        const checkout = await readFile(path.join(root, file), "utf8");
        // Only newline conversion may differ; validation below uses the blob.
        if (checkout.replaceAll("\r\n", "\n") !== body.replaceAll("\r\n", "\n")) {
          throw new Error(`${file}: validation input differs from HEAD; commit changelog inputs before retrying`);
        }
        bodies.set(file, body);
      }
      return bodies;
    },
  };
}

/**
 * Run the validator end to end, returning the process exit code. Injectable
 * `root`/`git`/`env`/`log` keep the CLI path unit-testable (base-ref resolution
 * order, the degrade path, and exit codes), matching the sibling
 * validate-decision-records.mjs run({ root, git }) shape.
 */
export async function main({ root, base: explicitBase, env = process.env, log = console, git = createGitClient(root), requireHeadInputs = false }: {
  root: string;
  base?: string;
  env?: NodeJS.ProcessEnv;
  log?: Pick<Console, "log" | "error">;
  git?: ReturnType<typeof createGitClient>;
  requireHeadInputs?: boolean;
}) {
  // Opt-in: the rule applies only when the repo sets `changelog.required: true`.
  // A malformed value fails config load here and never enables the check.
  // With requireHeadInputs the switch comes from the committed HEAD `.devloops*` config file,
  // the same snapshot assertHeadInputs validates, so an uncommitted edit cannot
  // turn enforcement off for a head that opts in.
  // The HEAD probe follows the loader's file order (selectConfigSource), so
  // an opt-in committed as .devloops.yaml/.yml/.json is honored as on disk.
  let devloopsOverride;
  if (requireHeadInputs) {
    // Same source-selection rule as the loader's findConfigFile, read from HEAD via git.
    const found = await selectConfigSource(".devloops", async (name: string) =>
      (await git.pathExistsIn("HEAD", name)) ? git.show(`HEAD:${name}`) : null);
    devloopsOverride = found ? { raw: found.raw, path: found.path } : { raw: null };
  }
  const loaded = await loadDevLoopConfig({ repoRoot: root, ...(devloopsOverride && { devloopsOverride }) });
  const failure = configLoadFailure(loaded);
  // With a HEAD override, an uncommitted repair is not read.
  if (failure) throw new ConfigLoadFailedError(failure, devloopsOverride ? "Fix or remove the named settings file, commit a .devloops change (this check reads it from HEAD), then run the command again." : undefined);
  const { config } = loaded;
  if (config?.changelog?.required !== true) {
    log.log("changelog completeness check skipped: changelog.required is not set (LIFECYCLE-CHANGELOG-COMPLETENESS)");
    return 0;
  }

  const base = explicitBase !== undefined
    ? await git.mergeBase(explicitBase, "HEAD")
    : await resolveBaseRef(git, env).catch(() => null);
  if (!base) {
    // Legitimate no-history case (shallow checkout, no origin): degrade with a
    // notice like the decision-record validator. PR CI fetches the base branch
    // (existing test:docs step), so the PR seam still enforces.
    log.log("base ref unavailable; skipping CHANGELOG completeness check");
    return 0;
  }

  let headInputs: Map<string, string> | undefined;
  if (requireHeadInputs) {
    try {
      headInputs = await git.assertHeadInputs();
    } catch (error) {
      // The git client throws only Error.
      throw new Error(`base ${base}: ${(error as Error).message}`, { cause: error });
    }
  }
  const readInput = async (file: string) => headInputs
    ? headInputs.get(file) ?? ""
    : readFile(path.join(root, file), "utf8").catch(() => "");

  const [commitSubjects, files, addedFiles, headChangelog, baseExists] = await Promise.all([
    git.logSubjects(base, "HEAD"),
    git.diffNameOnly(base, "HEAD", { nulDelimited: true }),
    git.diffAddedFiles(base, "HEAD", { nulDelimited: true }),
    readInput(CHANGELOG_PATH),
    git.pathExistsIn(base, CHANGELOG_PATH),
  ]);
  const baseChangelog = baseExists ? await git.show(`${base}:${CHANGELOG_PATH}`) : "";

  // A fragment must be a REGULAR file carrying a real note. Two exclusions keep
  // the gate consistent with the release assembler (`readFragments`):
  //  - a symlink is rejected, never followed: an untrusted PR could point
  //    `changes/x.md` at an arbitrary host file, and reading through it would
  //    leak that file's contents into CHANGELOG.md (data disclosure).
  //  - an empty/whitespace fragment passes a path-only check but is dropped by
  //    the assembler, silently omitting the note.
  // The `changes/` parent must itself be a real directory (lstat, not followed):
  // a symlinked `changes/` would make an inner fragment resolve through an
  // external directory. When it is not a real directory, no fragment is trusted.
  const changesStat = await lstat(path.join(root, FRAGMENTS_DIR)).catch(() => null);
  const changesDirIsReal = Boolean(changesStat && changesStat.isDirectory());
  const addedFilesWithNotes: string[] = [];
  for (const f of addedFiles) {
    if (isChangelogFragmentPath(f)) {
      if (!changesDirIsReal) continue;
      const stat = await lstat(path.join(root, f)).catch(() => null);
      if (!stat || !stat.isFile()) continue; // missing, symlink, or non-regular
      const body = await readInput(f);
      // Reject an empty note, or a body with a level-2 "## " heading that would
      // truncate the release section at assembly (silently dropping later notes).
      if (body.trim() === "" || fragmentBodyClosesSection(body)) continue;
    }
    addedFilesWithNotes.push(f);
  }

  const { errors } = validateChangelogCompleteness({
    baseChangelog,
    addedFiles: addedFilesWithNotes,
    headChangelog,
    commitSubjects,
    files,
    rules: resolveClassifyRules(config),
    prTitle: env.DEVLOOPS_PR_TITLE,
  });

  // A direct `## Unreleased` edit uses the same line format assembly groups by.
  errors.push(...unreleasedFormatErrors(headChangelog).map((e) => `${CHANGELOG_PATH}: ${e}`));

  // Format rule for every pending fragment at HEAD (release assembles them all)
  // plus every fragment path in the diff (for the regular-file rule). A fragment
  // consumed into CHANGELOG.md is deleted, so history is never re-checked.
  if (changesDirIsReal) {
    // Only a missing changes/ dir means "no pending fragments"; any other read
    // failure fails closed so pending fragments are never silently unchecked.
    let names: string[] = [];
    try {
      names = await readdir(path.join(root, FRAGMENTS_DIR));
    } catch (err: any) {
      if (err?.code !== "ENOENT") errors.push(`${FRAGMENTS_DIR}/: cannot list pending fragments (${err?.code ?? err}); refusing to skip the format check`);
    }
    const pending = names.map((name) => `${FRAGMENTS_DIR}/${name}`);
    const fragmentPaths = [...new Set([...files, ...pending])].filter((file) => isChangelogFragmentPath(file)).sort();
    for (const f of fragmentPaths) {
      const stat = await lstat(path.join(root, f)).catch(() => null);
      if (!stat) continue; // deleted at HEAD
      if (!stat.isFile()) {
        errors.push(`${f}: regular-file rule: a fragment must be a regular file, not a symlink or other file type`);
        continue;
      }
      const body = await readInput(f);
      for (const error of fragmentFormatErrors(body)) errors.push(`${f}: ${error}`);
    }
  }
  if (errors.length > 0) {
    log.error(`CHANGELOG completeness check failed (base ${base.slice(0, 12)}; issue #1864):`);
    for (const error of errors) log.error(`  - ${error}`);
    return 1;
  }
  log.log(`CHANGELOG completeness check passed (base ${base.slice(0, 12)}).`);
  return 0;
}
