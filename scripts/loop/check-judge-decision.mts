#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { validateSpecAuthorityDecision } from "@dev-loops/core/loop/spec-authority";
import { parseCommandArgs } from "../_cli-primitives.mts";
import { isDirectCliRun } from "../_core-helpers.mts";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli } from "../lib/jq-output.mts";

const USAGE = `Usage: check-judge-decision.mjs --file <spec-authority-verdict.json> [--jq <filter>] [--silent]

Read-only. Runs the ledger writer's per-decision validator on every decision in the judge's
spec-authority verdict file. The identities come from the verdict (specDigest, headSha,
contentDigest); the criterion set is the union of the decisions' checkedCriteria. A code-change
remedy needs defectClass and siteQuery; remedyKind "evidence_only" or "pr_body" (a PR-body-only remedy) needs neither.
Exit 0 and print { ok: true, checked } when every decision is valid. Otherwise print
{ ok: false, error, decisionIndex?, code?, field? } and exit 1. decisionIndex names the failing
decision; code and field appear only when a valid_compliant decision lacks defectClass or siteQuery,
or carries a remedyKind outside evidence_only and pr_body.

${JQ_OUTPUT_USAGE}`;

const USAGE_HINT = "this checker validates the spec-authority-verdict.json outputRef, not judge-verdict.json; usage: check-judge-decision.mjs --file <spec-authority-verdict.json>";

// An option without its value counts as absent, so a call without a file prints the usage.
const OPTIONS = {
  ...COMMAND_OPTIONS,
  file: { type: "string" as const, blank: "omit" as const },
  jq: { type: "string" as const, blank: "omit" as const },
  fields: { type: "string" as const, blank: "omit" as const },
};

async function operate({ file }) {
  if (!file) return { noFile: true };
  try {
    const verdict = JSON.parse(await readFile(path.resolve(file), "utf8"));
    const decisions = verdict?.decisions;
    if (!Array.isArray(decisions)) throw new Error("verdict.decisions must be an array");
    const criterionIds = [...new Set(decisions.flatMap((d) => (Array.isArray(d?.checkedCriteria) ? d.checkedCriteria : [])))];
    for (const [i, d] of decisions.entries()) {
      try {
        validateSpecAuthorityDecision(d, { specDigest: verdict.specDigest, headSha: verdict.headSha, contentDigest: verdict.contentDigest, criterionIds });
      } catch (error) {
        error.decisionIndex ??= d?.index ?? i;
        throw error;
      }
    }
    return { ok: true, checked: decisions.length };
  } catch (error) {
    // Any failure that is not a decision-validator error is a usage mistake: name the file this checker validates.
    const wrongFile = error.decisionIndex === undefined;
    return { ok: false, error: wrongFile ? `${error.message}; ${USAGE_HINT}` : error.message, ...(error.decisionIndex !== undefined ? { decisionIndex: error.decisionIndex } : {}), ...(error.code === "spec_authority_decision_invalid" ? { code: error.code, field: error.field } : {}) };
  }
}

const SHELL = {
  usage: `${USAGE}\n`,
  parse: (argv) => parseCommandArgs(argv, OPTIONS, null, { positionalLabel: null }),
  operate,
  render: (result) => (result.noFile ? `${USAGE}\n` : undefined),
  exitCode: (result, _options, code) => (result.noFile ? 1 : code),
  strictPaths: false,
};

async function runCli(argv, io) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
