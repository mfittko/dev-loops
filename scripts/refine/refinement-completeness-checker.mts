#!/usr/bin/env node
import { detectAcDodMatrix, hasNonGoalsContent } from "@dev-loops/core/loop/issue-refinement-artifact";
import {
  CHECKER_SHELL,
  DEFAULT_USAGE_SUFFIX,
  loadTreeFromInput,
  parseCheckerCliArgs,
  isDirectCliRun,
  type CheckError,
  type CheckResult,
  type CheckerOptions,
  type Tree,
} from "./_refine-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";

const USAGE = `Usage:
  refinement-completeness-checker.mjs --input <path> [--json]
Validate required refinement artifacts (#1951): the AC / DoD mapping matrix (a valid semantic table), an explicit Non-goals section, and scope-boundary ownership prose (missing_scope_boundary). Interactive issue-side Acceptance criteria / Definition of done checklists are not required — the matrix is the authoritative AC→DoD artifact.${"\n"}${DEFAULT_USAGE_SUFFIX}`;

// ponytail: distance caps ({0,200}? and {0,120}?) bound the gap between
// "owns"/"does not own"/(#N) so a single match cannot span the whole body.
// A boundary sentence exceeding these generous limits would false-negative;
// raise the caps if a real conforming boundary ever exceeds them.
const SCOPE_BOUNDARY_PATTERN = /\bowns?\b[\s\S]{0,200}?\bdoes\s+not\s+own\b[\s\S]{0,120}?\(\s*#\s*\d+\s*\)/iu;

function hasScopeBoundary(body: string) {
  if (typeof body !== "string" || body.length === 0) {
    return false;
  }
  return SCOPE_BOUNDARY_PATTERN.test(body);
}

export function runRefinementCompletenessChecker(tree: Tree): CheckResult {
  const errors: CheckError[] = [];

  for (const issue of tree.issues) {
    // The AC→DoD mapping matrix is the authoritative issue artifact for
    // AC and DoD; interactive issue-side `## Acceptance criteria` /
    // `## Definition of done` checklists are NOT required (they duplicate the
    // matrix). loop-grill synthesizes a matrix-only body, so requiring the
    // checklists here would false-block a grill-refined epic node. The floor is
    // a valid mapping matrix + explicit Non-goals + an explicit scope boundary.
    //
    // Matrix presence AND shape are resolved through the SHARED `detectAcDodMatrix`
    // (same detector the enqueue/draft gate uses), not a literal `## AC / DoD
    // matrix` heading match — so a valid matrix authored under an alternate
    // recognized heading (`## AC → DoD mapping`) or a criterion/evidence-headed
    // table is not false-rejected: `!found` → missing,
    // `found && !valid` → invalid.
    const matrix = detectAcDodMatrix(issue.body);

    if (!hasNonGoalsContent(issue.body)) {
      errors.push({ code: "missing_non_goals", issue: issue.number, message: "Missing or empty ## Non-goals section." });
    }

    if (!matrix.found) {
      errors.push({ code: "missing_ac_dod_matrix", issue: issue.number, message: "Missing AC→DoD mapping matrix (a criterion and evidence table, with a Slice column on a multi-slice issue, mapping each acceptance-criterion outcome to its required completion evidence)." });
    } else if (!matrix.valid) {
      errors.push({ code: "invalid_ac_dod_matrix", issue: issue.number, message: "AC→DoD mapping matrix must be a semantic table mapping each acceptance-criterion outcome to concrete completion evidence (an empty or identifier-only/tautological table is invalid)." });
    }

    if (!hasScopeBoundary(issue.body)) {
      errors.push({ code: "missing_scope_boundary", issue: issue.number, message: "Issue body is missing an explicit scope boundary sentence (\"This issue owns X. It does NOT own Y (#NNN).\"). Required by EPIC-REFINEMENT-REQUIRED-CONTRACTS." });
    }
  }

  return {
    checker: "refinement-completeness-checker",
    ok: errors.length === 0,
    errors,
  };
}

const SHELL: CommandShell<CheckerOptions, CheckResult> = {
  ...CHECKER_SHELL,
  usage: `${USAGE}\n`,
  parse: (argv) => parseCheckerCliArgs(argv, USAGE, "refinement-completeness-checker"),
  operate: async (options) => runRefinementCompletenessChecker(await loadTreeFromInput(options.input)),
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
