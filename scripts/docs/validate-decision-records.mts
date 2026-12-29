#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDirectCliRun } from "../_core-helpers.mts";
import { createGitClient, resolveBaseRef } from "../lib/_doc-git-client.mts";
import { isAcceptedOrSuperseded, splitStatus } from "../lib/decision-record-status.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions, type Sink } from "../lib/jq-output.mts";
import { collectReport, REPORT_SHELL, type Report } from "../lib/report-shell.mts";

const FILENAME_RE = /^\d{4}-[a-z0-9-]+\.md$/;
const TEMPLATE = "0000-template.md"; // permanently reserved template, not a record
const DECISIONS_DIR = "docs/decisions";

interface RecordError {
  kind: string;
  rule: string;
  file: string;
  prefix?: string;
  message: string;
}

type GitClient = ReturnType<typeof createGitClient>;

/**
 * Index checks (ADR-PATH-NUMBERING): filename shape and unique four-digit prefix.
 * Returns a list of named errors, one per violation.
 */
export function detectIndexErrors(names: readonly string[]) {
  const errors: RecordError[] = [];
  const seen = new Map<string, string>();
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

/** Drop each `(as amended by ...)` qualifier up to its matching parenthesis; link parentheses nest inside it. */
function dropQualifiers(text: string) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (depth === 0 && text.startsWith("(as amended by ", i)) depth = 1;
    else if (depth === 0) out += text[i];
    else if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
  }
  return out;
}

/**
 * Record numbers linked by the Status clauses that start with `prefix`, up to the first ` for `, `: ` or `. `.
 * Links of an `as amended by` qualifier do not count.
 */
function linkedNumbers(status: string, prefix: string) {
  const numbers = new Set<string | undefined>();
  for (const line of status.split("\n")) {
    // Both clauses are also written inline, as a later sentence of the Status line.
    for (const clause of line.split(/\. (?=Amend(?:s|ed by) )/)) {
      if (!clause.startsWith(prefix)) continue;
      // `split` returns at least one part.
      const head = dropQualifiers(clause).split(/ for |: |\. /)[0]!.split(/,? as amended by /)[0]!;
      for (const [, number] of head.matchAll(/\]\((?:[^)]*\/)?(\d{4})-[^)/]*\)/g)) numbers.add(number);
    }
  }
  return numbers;
}

/** An `Amends` link that the diff adds needs an `Amended by` line in the amended record. Older links are not checked. */
async function missingBackrefs({ dir, names, rel, baseStatus, status }: { dir: string; names: string[]; rel: string; baseStatus: string; status: string }) {
  const amender = path.posix.basename(rel).slice(0, 4);
  const known = linkedNumbers(baseStatus, "Amends ");
  const errors: RecordError[] = [];
  for (const number of linkedNumbers(status, "Amends ")) {
    if (known.has(number)) continue;
    const target = names.find((name) => name.startsWith(`${number}-`));
    const text = target ? await readFile(path.join(dir, target), "utf8") : "";
    if (linkedNumbers(splitStatus(text).status, "Amended by [").has(amender)) continue;
    errors.push({
      kind: "adr_amends_backref_missing",
      rule: "ADR-SUPERSEDE-NOT-REWRITE",
      file: rel,
      message: `'${rel}' adds an Amends link to record ${number} without a back-reference; recovery: add the line 'Amended by [${amender}](./${path.posix.basename(rel)}): <clause>' to the Status section of record ${number} (ADR-SUPERSEDE-NOT-REWRITE)`,
    });
  }
  return errors;
}

// createGitClient + resolveBaseRef are shared with validate-changelog-completeness.mjs
// via ../lib/_doc-git-client.mts so the two base-ref-dependent validators cannot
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
 *    or Superseded must not change any line outside its Status section. In the same mode,
 *    an `Amends` link that the diff adds needs an `Amended by` line in the amended record.
 *
 * Rule 3 is base-ref dependent (git merge-base origin/<default> HEAD). When the base ref
 * cannot be resolved (shallow checkout, no origin), it degrades gracefully: rule 3 is
 * skipped with a notice instead of failing every local run.
 *
 * Scope boundary: apart from the added-`Amends` back-reference, rule 3 guards only edits
 * OUTSIDE a record's Status section. Other edits INSIDE the Status section of an accepted record (e.g. an appended
 * annotation beyond the sanctioned Accepted -> Superseded flip) are NOT auto-enforced here:
 * judging whether a record's Status content is correct is a declared non-goal, and the
 * pre-existing 0047 incident of that class was resolved by reverting the record, not by
 * retro-validation.
 */
export async function validateDecisionRecords({ root, git = createGitClient(root) }: { root: string; git?: GitClient }) {
  const dir = path.join(root, DECISIONS_DIR);
  const errors: RecordError[] = [];
  let names: string[];
  try {
    const entries = await readdir(dir);
    names = entries.filter((e) => e.endsWith(".md")).sort();
  } catch (err: any) {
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

  let rule3: { state: string; notice?: string | null; base?: string } = { state: "not_run", notice: null };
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
      // Only a genuinely absent base path (a newly added record) skips the
      // post-acceptance edit check; the `Amends` back-reference check still runs.
      // Any other git failure (corrupt object, invalid rev) must surface (fail
      // closed) rather than silently disabling the guard for the record — see
      // the fail-closed invariant above.
      const inBase = await git.pathExistsIn(base, rel);
      const { status: baseStatus, rest: baseRest } = splitStatus(inBase ? await git.show(`${base}:${rel}`) : "");
      let currentText = null;
      try {
        currentText = await readFile(path.join(root, rel), "utf8");
      } catch (err: any) {
        if (err.code !== "ENOENT") throw err; // real read error surfaces (fail closed)
      }
      if (currentText !== null) {
        errors.push(...await missingBackrefs({ dir, names, rel, baseStatus, status: splitStatus(currentText).status }));
      }
      if (!inBase || !isAcceptedOrSuperseded(baseStatus)) continue; // Proposed records may still change
      if (currentText === null) {
        // Deleting an Accepted/Superseded record is itself a post-acceptance
        // rewrite; refuse it instead of passing silently.
        errors.push({
          kind: "adr_post_acceptance_rewrite",
          rule: "ADR-SUPERSEDE-NOT-REWRITE",
          file: rel,
          message: `accepted/superseded record '${rel}' was deleted (ADR-SUPERSEDE-NOT-REWRITE)`,
        });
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
export async function run({ root = resolveDefaultRepoRoot(), git = createGitClient(root), env = process.env, out }: { root?: string; git?: GitClient; env?: NodeJS.ProcessEnv; out: Sink }) {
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

const SHELL: CommandShell<OutputOptions, Report> = {
  ...REPORT_SHELL,
  usage: "Usage: validate-decision-records.mjs\nCheck the records under docs/decisions; exit 1 on a broken rule.\n",
  operate: (_options, { env }) => collectReport((out) => run({ env, out })),
};

async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
