#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mjs";
import { createGitClient, resolveBaseRef } from "./_doc-git-client.mjs";

const FILENAME_RE = /^\d{4}-[a-z0-9-]+\.md$/;
const TEMPLATE = "0000-template.md"; // permanently reserved template, not a record
const DECISIONS_DIR = "docs/decisions";

/**
 * Split a decision record into its Status section (lines under `## Status` up to
 * the next `## ` heading) and everything else. The Status heading stays in `rest`
 * (the heading's own text is identical in both versions, so it never affects the
 * rest-equality comparison). A benign deviating heading (e.g. trailing punctuation
 * like `## Status:`) is still recognized as the section boundary.
 */
export function splitStatus(text) {
  const lines = text.split(/\r?\n/);
  const rest = [];
  const statusLines = [];
  let inStatus = false;
  for (const line of lines) {
    // Tolerate benign trailing punctuation (e.g. `## Status:`); a deviating
    // heading must not silently fail open and disable rule 3 for the record.
    if (/^##\s+Status\s*[:;]?\s*$/.test(line)) {
      inStatus = true;
      rest.push(line);
      continue;
    }
    if (inStatus && /^##\s+\S/.test(line)) inStatus = false;
    if (inStatus) statusLines.push(line);
    else rest.push(line);
  }
  return { status: statusLines.join("\n"), rest: rest.join("\n") };
}

/** First non-empty line of the Status section, skipping any leading HTML comment
 * block (single- or multi-line, e.g. the `0000-template.md` instructional comment). */
export function firstMeaningfulLine(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  let inComment = false;
  for (const line of lines) {
    if (line.length === 0) continue;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.startsWith("<!--")) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    return line;
  }
  return "";
}

/** A record whose base Status is Accepted or Superseded must not be edited in place (ADR-SUPERSEDE-NOT-REWRITE). */
export function isAcceptedOrSuperseded(statusText) {
  const root = firstMeaningfulLine(statusText);
  return /^Accepted\b/.test(root) || /^Superseded\b/.test(root);
}

/**
 * Index checks (ADR-PATH-NUMBERING): filename shape and unique four-digit prefix.
 * Returns a list of named errors, one per violation.
 */
export function detectIndexErrors(names) {
  const errors = [];
  const seen = new Map();
  for (const name of names) {
    if (name === TEMPLATE) continue; // template is exempt, not a record
    if (!FILENAME_RE.test(name)) {
      errors.push({
        kind: "adr_filename",
        rule: "ADR-PATH-NUMBERING",
        file: name,
        message: `filename '${name}' does not match NNNN-<slug>.md (ADR-PATH-NUMBERING)`,
      });
      continue;
    }
    const prefix = name.slice(0, 4);
    if (seen.has(prefix)) {
      errors.push({
        kind: "adr_duplicate_prefix",
        rule: "ADR-PATH-NUMBERING",
        file: name,
        prefix,
        message: `duplicate record number ${prefix} in '${name}' also used by ${seen.get(prefix)} (ADR-PATH-NUMBERING)`,
      });
    } else {
      seen.set(prefix, name);
    }
  }
  return errors;
}

/**
 * Merge-time number collision check (ADR-PATH-NUMBERING): the base tip listing
 * minus removed names, plus each added name not already on the tip, must keep
 * every added record's number unique. Returns one entry per added name that
 * shares its number with another record. Filename shape and the template stay
 * with detectIndexErrors.
 */
export function findAdrNumberCollisions({ tipNames = [], addedNames = [], removedNames = [] }) {
  const removed = new Set(removedNames);
  const added = new Set(addedNames);
  const names = tipNames.filter((n) => !removed.has(n));
  for (const n of addedNames) if (!names.includes(n)) names.push(n);
  const highest = Math.max(0, ...names.filter((n) => FILENAME_RE.test(n)).map((n) => Number(n.slice(0, 4))));
  return detectIndexErrors(names)
    .filter((e) => e.kind === "adr_duplicate_prefix" && added.has(e.file))
    // Two added records sharing a number the tip lacks: test:docs on the branch owns that collision.
    .filter((e) => tipNames.some((n) => n !== e.file && n.startsWith(`${e.prefix}-`) && !removed.has(n)))
    // Each collision gets its own free number so renumbering them all cannot recreate a duplicate.
    .map((e, i) => ({ file: e.file, prefix: e.prefix, holder: names.find((n) => n !== e.file && n.startsWith(`${e.prefix}-`)), nextFree: String(highest + 1 + i).padStart(4, "0") }));
}

/**
 * ADR-PATH-NUMBERING repair path: a number collision that already merged is fixed
 * by renaming one record to a free number. The deleted base record counts as that
 * rename only when another record that already held its number at the base still
 * holds it (the collision was merged, not created by this change) and exactly one
 * current record carries its slug under a new number with the base text unchanged
 * apart from the title number. The new path must be absent at the base and must not
 * use the reserved 0000 prefix.
 */
export async function isCollisionRepairRename(root, names, baseName, baseText, git, base) {
  const prefix = baseName.slice(0, 4);
  const slug = baseName.slice(5);
  const holders = names.filter((n) => n !== baseName && n.startsWith(`${prefix}-`));
  let mergedCollision = false;
  for (const n of holders) {
    if (await git.pathExistsIn(base, `${DECISIONS_DIR}/${n}`)) {
      mergedCollision = true;
      break;
    }
  }
  if (!mergedCollision) return false;
  const renamed = names.filter((n) => n !== TEMPLATE && n.slice(5) === slug && !n.startsWith(`${prefix}-`));
  if (renamed.length !== 1) return false;
  // The destination must be a free number: never the reserved 0000, never a path already present at the base.
  if (renamed[0].startsWith("0000-") || (await git.pathExistsIn(base, `${DECISIONS_DIR}/${renamed[0]}`))) return false;
  const text = await readFile(path.join(root, DECISIONS_DIR, renamed[0]), "utf8");
  return text === baseText.replace(new RegExp(`^# ${prefix}\\.`), `# ${renamed[0].slice(0, 4)}.`);
}

// createGitClient + resolveBaseRef are shared with validate-changelog-completeness.mjs
// via ./_doc-git-client.mjs so the two base-ref-dependent validators cannot
// drift. This validator scopes diffNameOnly to the decisions dir and, unlike the
// changelog one, uses newline-delimited names and never calls logSubjects.
// Re-exported here for the injected-git test suite.
export { createGitClient };

/**
 * Validate decision records under `docs/decisions`.
 *
 * Rules enforced:
 *  - ADR-PATH-NUMBERING: filename shape + unique numeric prefix (`0000-template.md` exempt).
 *  - ADR-SUPERSEDE-NOT-REWRITE: in base-ref mode, a record whose base Status is Accepted
 *    or Superseded must not change any line outside its Status section.
 *
 * Rule 3 is base-ref dependent (git merge-base origin/<default> HEAD). When the base ref
 * cannot be resolved (shallow checkout, no origin), it degrades gracefully: rule 3 is
 * skipped with a notice instead of failing every local run.
 *
 * Scope boundary: rule 3 deliberately guards only edits OUTSIDE a record's
 * Status section. Edits INSIDE the Status section of an accepted record (e.g. an appended
 * annotation beyond the sanctioned Accepted -> Superseded flip) are NOT auto-enforced here:
 * judging whether a record's Status content is correct is a declared non-goal, and the
 * pre-existing 0047 incident of that class was resolved by reverting the record, not by
 * retro-validation.
 */
export async function validateDecisionRecords({ root, git = createGitClient(root) }) {
  const dir = path.join(root, DECISIONS_DIR);
  const errors = [];
  let names;
  try {
    const entries = await readdir(dir);
    names = entries.filter((e) => e.endsWith(".md")).sort();
  } catch (err) {
    // docs/decisions is an internal path that is always expected to exist;
    // a genuine readdir failure must fail closed, not silently skip ALL index
    // checks while reporting a successful '0 records scanned'.
    throw new Error(`unable to read ${DECISIONS_DIR}: ${err.message}`);
  }

  errors.push(...detectIndexErrors(names));

  // ADR-TEMPLATE-SECTIONS: every record carries a Status and a Context section. Decision and
  // Consequences stay unchecked here: accepted record 0089 has no Consequences section and an
  // accepted record may only change inside Status (ADR-SUPERSEDE-NOT-REWRITE).
  for (const name of names) {
    if (name === TEMPLATE || !FILENAME_RE.test(name)) continue;
    const text = await readFile(path.join(dir, name), "utf8");
    for (const section of ["Status", "Context"]) {
      if (!new RegExp(`^##\\s+${section}\\s*[:;]?\\s*$`, "m").test(text)) {
        errors.push({
          kind: "adr_missing_section",
          rule: "ADR-TEMPLATE-SECTIONS",
          file: `${DECISIONS_DIR}/${name}`,
          message: `record '${name}' has no '## ${section}' section; recovery: add a '## ${section}' heading (ADR-TEMPLATE-SECTIONS)`,
        });
      }
    }
  }

  let rule3 = { state: "not_run", notice: null };
  // Only base-resolution failures degrade rule 3 (the legitimate no-history case).
  // Any error inside the per-record loop is a real failure and must surface
  // (fail closed) rather than silently disabling the guard.
  let base = null;
  try {
    base = await resolveBaseRef(git);
  } catch {
    base = null;
  }
  if (!base) {
    rule3 = { state: "degraded", notice: "base ref unavailable; skipping ADR-SUPERSEDE-NOT-REWRITE post-acceptance edit check" };
  } else {
    const changed = await git.diffNameOnly(base, "HEAD", { dir: DECISIONS_DIR });
    for (const rel of changed) {
      const baseName = path.posix.basename(rel);
      if (baseName === TEMPLATE || !rel.endsWith(".md")) continue;
      // Only a genuinely absent base path (a newly added record) skips rule 3.
      // Any other git failure (corrupt object, invalid rev) must surface (fail
      // closed) rather than silently disabling the guard for the record — see
      // the fail-closed invariant above.
      if (!(await git.pathExistsIn(base, rel))) continue;
      const baseText = await git.show(`${base}:${rel}`);
      const { status: baseStatus, rest: baseRest } = splitStatus(baseText);
      if (!isAcceptedOrSuperseded(baseStatus)) continue; // Proposed records may still change
      let currentText;
      try {
        currentText = await readFile(path.join(root, rel), "utf8");
      } catch (err) {
        if (err.code === "ENOENT") {
          if (await isCollisionRepairRename(root, names, baseName, baseText, git, base)) continue;
          // Deleting an Accepted/Superseded record is itself a post-acceptance
          // rewrite; refuse it instead of passing silently.
          errors.push({
            kind: "adr_post_acceptance_rewrite",
            rule: "ADR-SUPERSEDE-NOT-REWRITE",
            file: rel,
            message: `accepted/superseded record '${rel}' was deleted (ADR-SUPERSEDE-NOT-REWRITE)`,
          });
        } else {
          throw err; // real read error surfaces (fail closed)
        }
        continue;
      }
      if (splitStatus(currentText).rest !== baseRest) {
        errors.push({
          kind: "adr_post_acceptance_rewrite",
          rule: "ADR-SUPERSEDE-NOT-REWRITE",
          file: rel,
          message: `accepted/superseded record '${rel}' was edited outside its Status section (ADR-SUPERSEDE-NOT-REWRITE)`,
        });
      }
    }
    rule3 = { state: "ran", base };
  }

  return { ok: errors.length === 0, errors, filesScanned: names.length, rule3 };
}

function resolveDefaultRepoRoot() {
  return fileURLToPath(new URL("../../", import.meta.url));
}

/**
 * Run the validator end to end, returning the process exit code. Injectable
 * `root`/`git`/`env`/`out` keep the CLI path unit-testable (so the CI-degrade
 * fail-closed guard is mutation-anchored rather than only reachable through a
 * real CI run).
 */
export async function run({ root = resolveDefaultRepoRoot(), git = createGitClient(root), env = process.env, out = process.stdout } = {}) {
  const result = await validateDecisionRecords({ root, git });
  if (result.rule3.notice) out.write(`${result.rule3.notice}\n`);
  if (result.ok) {
    // In CI, rule 3 must actually have run: a silent degrade must not report
    // green without the post-acceptance-edit guard executing (ci-guard).
    if (result.rule3.state === "degraded" && env.CI) {
      out.write("Decision record validation failed: rule 3 degraded in CI (base ref unavailable); it must run to enforce ADR-SUPERSEDE-NOT-REWRITE.\n");
      return 1;
    }
    out.write(`Decision record validation passed: ${result.filesScanned} records; rule 3 ${result.rule3.state}${result.rule3.base ? ` (base ${result.rule3.base.slice(0, 12)})` : ""}.\n`);
    return 0;
  }
  out.write(`Decision record validation failed (${result.errors.length}):\n`);
  // error.message already embeds the rule (and, where relevant, the file).
  for (const error of result.errors) out.write(`- ${error.message}\n`);
  return 1;
}

if (isDirectCliRun(import.meta.url)) {
  process.exitCode = await run();
}
