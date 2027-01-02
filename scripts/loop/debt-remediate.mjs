#!/usr/bin/env node
// ============================================================================
// Debt remediation loop command
//
// Single CLI entrypoint: --input → cluster → score → shape → draft → report
//
// Usage:
//   debt-remediate.mjs --input <path> [--repo <owner/name>] [--dry-run]
//
// Takes a JSON array of debt_signal objects, runs the full remediation pipeline,
// and writes one issue draft for each remediation_item outcome. It files nothing.
// ============================================================================

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { requireTokenValue } from "../_cli-primitives.mjs";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { DebtSignalSchema } from "@dev-loops/core/debt/signal";
import { clusterSignalsEnriched } from "@dev-loops/core/debt/cluster";
import { shapeFindings } from "@dev-loops/core/debt/shape";
import { remediationToIssuePayload } from "@dev-loops/core/debt/remediation-to-issue";
import { draftDigest, parseIssueDraft } from "@dev-loops/core/loop/issue-triage";
import { renderCliText } from "@dev-loops/core/loop/cli-command";
import { resolveGateArtifactTmpRoot } from "./_repo-root-resolver.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";

const USAGE = `Usage:
  debt-remediate.mjs --input <path>
  debt-remediate.mjs --input <path> --repo <owner/name>
  debt-remediate.mjs --input <path> --dry-run

Run the debt pipeline: cluster signals → score → shape → write one
issue draft for each remediation_item. It files nothing: \`issue create\` files
a draft after the judge verdict and the operator yes.

Required:
  --input <path>          Path to a JSON file with array of debt_signal objects

Optional:
  --repo <owner/name>     Target repository (default: detected from git remote)
  --dry-run               Validate and report without writing drafts

Output (stdout, JSON):
  { "ok": true, "signals": N, "findings": N, "remediationItems": N, "drafts": [{ "findingId", "title", "draftPath", "error" }], "summary": "...", "nextStep"? }

${JQ_OUTPUT_USAGE}

Exit codes:
  0  Success (all remediation drafts were written)
  1  Argument error, input validation failure, or draft write failure
  2  Invalid --jq filter`.trim();

const parseError = buildParseError(USAGE);

// ============================================================================
// Signal validation
// ============================================================================

function validateSignals(signals) {
  if (!Array.isArray(signals)) {
    return { ok: false, error: "Input must be a JSON array of debt_signal objects" };
  }
  if (signals.length === 0) {
    return { ok: false, error: "Input array must contain at least one debt_signal" };
  }

  const errors = [];
  for (let i = 0; i < signals.length; i++) {
    const result = DebtSignalSchema.safeParse(signals[i]);
    if (!result.success) {
      errors.push({
        index: i,
        id: signals[i]?.id || `index-${i}`,
        issues: result.error.issues,
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, error: "Signal validation failed", validationErrors: errors };
  }

  return { ok: true, signals };
}

// ============================================================================
// Draft file
// ============================================================================

// Named by the draft digest in the main checkout, so the same item writes the same file.
async function writeDraft(artifact, cwd) {
  const { title, body } = remediationToIssuePayload(artifact);
  const text = `${JSON.stringify({ title: title.replace(/\s+/g, " ").trim(), body }, null, 2)}\n`;
  const draftPath = path.join(resolveGateArtifactTmpRoot(cwd), "issue-drafts", `${draftDigest(parseIssueDraft(text))}.json`);
  await mkdir(path.dirname(draftPath), { recursive: true });
  await writeFile(draftPath, text, "utf8");
  return draftPath;
}

// ============================================================================
// Build summary report
// ============================================================================

function buildReport(signalsCount, findingsCount, results) {
  const remediationItems = results.filter(r => r.outcome === "remediation_item");
  const epics = results.filter(r => r.outcome === "debt_epic");
  const defers = results.filter(r => r.outcome === "defer");
  const watches = results.filter(r => r.outcome === "watch");
  const dismisses = results.filter(r => r.outcome === "dismiss");

  const written = remediationItems.filter(r => r.draftPath);
  const failed = remediationItems.filter(r => r.draftError);

  const summary = [
    `${signalsCount} signals → ${findingsCount} findings`,
    `${remediationItems.length} remediation items (${written.length} drafts written, ${failed.length} failed)`,
    `${epics.length} debt epics`,
    `${defers.length} deferred`,
    `${watches.length} watching`,
    `${dismisses.length} dismissed`,
  ].join("; ");

  return {
    signals: signalsCount,
    findings: findingsCount,
    remediationItems: remediationItems.length,
    debtEpics: epics.length,
    deferred: defers.length,
    watching: watches.length,
    dismissed: dismisses.length,
    drafts: remediationItems.map(r => ({
      findingId: r.findingId,
      title: r.artifact?.title,
      draftPath: r.draftPath || null,
      error: r.draftError || null,
    })),
    summary,
  };
}

// ============================================================================
// Run CLI (test-compatible: returns exitCode without calling process.exit)
// ============================================================================

export async function runCli(argv) {
  const options = { input: undefined, repo: undefined, dryRun: false, help: false };

  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      input: { type: "string" },
      repo: { type: "string" },
      "dry-run": { type: "boolean" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown flag: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      break;
    }
    if (token.name === "input") {
      options.input = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "dry-run") {
      options.dryRun = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown flag: ${token.rawName}`);
  }

  if (options.help) {
    process.stdout.write(USAGE + "\n");
    return { exitCode: 0 };
  }

  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent }) ?? preflightJqFilter(options.jq);
  if (outputError !== undefined) return { exitCode: outputError };

  // Every early-exit failure below reports via the shared jq/silent contract on
  // stderr (this script's existing error-output convention); `ok:false` maps to
  // the existing exit 1 by default, and an invalid --jq filter still fails
  // closed with exit 2 instead of being swallowed by this fixed exit code.
  const failEarly = (payload) => ({
    exitCode: emitResult(payload, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: process.stderr, stderr: process.stderr }),
  });

  if (!options.input) {
    throw parseError("Missing required flag: --input <path>");
  }

  // Resolve input path
  const inputPath = path.resolve(options.input);

  // Read and parse input
  let rawInput;
  try {
    rawInput = await readFile(inputPath, "utf-8");
  } catch (err) {
    return failEarly({ ok: false, error: `Cannot read input file: ${inputPath}`, detail: err.message });
  }

  let signals;
  try {
    signals = JSON.parse(rawInput);
  } catch (err) {
    return failEarly({ ok: false, error: "Input file is not valid JSON", detail: err.message });
  }

  // Validate signals
  const validation = validateSignals(signals);
  if (!validation.ok) {
    return failEarly(validation);
  }

  // Resolve repo
  let repo;
  if (options.repo) {
    try {
      repo = parseRepoSlug(options.repo);
    } catch {
      return failEarly({ ok: false, error: `Invalid repo slug: ${options.repo}` });
    }
  } else {
    const slug = detectRepoSlug(process.cwd());
    repo = slug ? parseRepoSlug(slug) : null;
  }

  if (!repo) {
    return failEarly({ ok: false, error: "Cannot detect repository. Pass --repo <owner/name>." });
  }

  // Run pipeline: cluster → score → shape
  const findings = clusterSignalsEnriched(signals);
  const shaped = shapeFindings(findings);

  // Write one draft for each remediation_item (skip in dry-run mode)
  const results = [];
  let anyDraftFailed = false;
  for (const { outcome, artifact, findingId } of shaped) {
    if (outcome !== "remediation_item" || !artifact || options.dryRun) {
      results.push({ outcome, findingId, artifact });
      continue;
    }
    try {
      results.push({ outcome, findingId, artifact, draftPath: await writeDraft(artifact, process.cwd()) });
    } catch (err) {
      anyDraftFailed = true;
      results.push({ outcome, findingId, artifact, draftError: err.message });
    }
  }

  // Build report
  const report = buildReport(signals.length, findings.length, results);
  report.ok = !anyDraftFailed;
  report.dryRun = options.dryRun;
  report.repo = `${repo.owner}/${repo.name}`;
  if (report.drafts.some((draft) => draft.draftPath)) {
    report.nextStep = renderCliText(`node <dev-loops-package-root>/cli/index.mjs issue create --repo ${report.repo} --draft <draftPath>`);
  }

  const outputTarget = report.ok ? process.stdout : process.stderr;
  return {
    exitCode: emitResult(report, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: outputTarget, stderr: process.stderr }),
  };
}

// ============================================================================
// Direct CLI entrypoint
// ============================================================================

if (isDirectCliRun(import.meta.url)) {
  runCli(process.argv.slice(2)).then(({ exitCode }) => {
    process.exitCode = exitCode;
  }).catch((err) => {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
  });
}

export { validateSignals, buildReport };
