#!/usr/bin/env node
import process from "node:process";
import { parseArgs } from "node:util";
import { parsePrNumber, rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { loadDevLoopConfigStrict } from "@dev-loops/core/config";
import { resolveRepoRoot } from "./_repo-root-resolver.mts";
import {
  resolveReviewProportionality,
  resolveLightMode,
  GATE_FULL_LABEL,
} from "@dev-loops/core/loop/gate-dispatch-policy";
import { detectMergeBaseChangedFiles, detectScope, detectVersionOnlyManifests, detectWorkingTreeChangedFiles } from "./detect-change-scope.mts";
import { evaluatePrSizeBudget } from "./check-size-budget.mts";
import { readFullLabel } from "../github/write-gate-context.mts";
import { readLightTrack } from "../github/_gate-light-track-grant.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandContext, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { LIFECYCLE_SETTINGS_KEYS } from "@dev-loops/core/loop/gates";

const USAGE = `Usage: resolve-gate-dispatch.mjs --gate <draft|preApproval> [--base <ref>] [--head <ref>] [--full-label] [--inline-severities <csv>] [--repo <owner/name> --pr <number>]
Compute the gate-coordinator-owned deterministic review-proportionality plan
(GATE-EXEC-PROPORTIONALITY, resolveReviewProportionality): mode (inline vs
full fan-out), its reason and the fired floors, from lightMode config + PR facts.
The round's angle set and grouping are resolvedAngles and fanout.groups of the gate
context (write-gate-context.mjs). Under the size cap, ALSO fails closed to
full_fanout DISPATCH when the diff touches a risk path, its size-budget outcome is
not a clean non-T1 pass, or the diff is unclassifiable — see
gate-coordinator-fanout-contract.md. With --base and --head the diff is base...head.
Options:
  --gate <draft|preApproval>   Gate to resolve dispatch for (required)
  --base <ref>                 Base ref for scope detection (default: HEAD~1)
  --head <ref>                 Head ref; ignored unless --base is also set
  --full-label                 PR has the ${GATE_FULL_LABEL} label (forces full fan-out)
  --inline-severities <csv>    Comma-separated severities from the inline pass (escalation phase)
  --repo <owner/name>          With --pr and without --full-label, read the live PR label; a failed read counts as labelled.
                               A live gate:adversarial label resolves the draft gate to full_fanout (reason adversarial_label unless another reason already did)
                               With --pr, an over_threshold result that a grant could lift to inline also reads the operator's light-track grant (keyed hosts only)
  --pr <number>                PR number for the live label and grant reads (requires --repo)
  --help, -h                   Show this help
The light-mode cap reads the weighted wholeLogicLoc from the size budget and the non-doc file
count. It is the shared lightModeCapState predicate, which --lightweight startup eligibility
also uses. "scope" is informational only and does not decide the outcome.
Output (stdout, JSON):
  { "ok": true, "gate": "draft", "scope": { "ok": true, "filesChanged": 1, "linesChanged": 5 }, "mode": "inline", "reason": "under_threshold", "threshold": { "maxFiles": 2, "maxLines": 20, "riskPaths": [] }, "floors": { "sizeCap": false, "riskPath": false, "sizeOutcome": false, "ambiguity": false, "unclassifiable": false } }
  { "ok": true, "gate": "draft", "scope": { "ok": true, "filesChanged": 9, "linesChanged": 300 }, "mode": "full_fanout", "reason": "over_threshold", "threshold": { "maxFiles": 2, "maxLines": 20, "riskPaths": [] }, "floors": {...} }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "full_fanout", "reason": "risk_path_touch"|"config_source_touch", "threshold": {...}, "floors": {...} }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "full_fanout", "reason": "size_outcome_escalate"|"size_outcome_block"|"size_outcome_t1"|"size_outcome_unavailable"|"unclassifiable_diff", "threshold": {...}, "floors": {...} }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "inline", "reason": "operator_light_track", "source": "issue #42"|"PR #7", "threshold": {...}, "floors": {...}, "lightTrack": { "granted": true, "source": "issue #42", "recovery": null } }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "full_fanout", "reason": "over_threshold", "threshold": {...}, "floors": {...}, "lightTrack": { "granted": false, "source": null, "recovery": "ask the light-track question for ..." } }
  { "ok": true, "gate": "draft", "scope": { "ok": false, ... }, "mode": "full_fanout", "reason": "scope_detection_failed", "threshold": null }
The "lightTrack" key appears only when the grant was read (an over_threshold result with --repo and --pr that a grant could lift to inline).
An operator_light_track result changes the gate execution mode only: pass no --lightweight flag downstream.
Error output (stderr, JSON, the shared CLI error format — see formatCliError):
  { "ok": false, "error": "...", "recovery"?: "...", "hint"?: "run with --help for usage" }

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;

const VALID_GATES = new Set<string>(LIFECYCLE_SETTINGS_KEYS);

/** Parse a comma-separated severity list. Returns `undefined` when the flag is absent, otherwise a trimmed array (which may be empty `[]` for empty/whitespace-only input). */
export function parseSeverities(csv: string | null | undefined) {
  if (csv == null) return undefined;
  const list = String(csv)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : [];
}

interface Options extends OutputOptions {
  repo: string | null;
  pr: number | null;
  gate: string;
  base: string | null;
  head: string | null;
  hasFullLabel: boolean;
  inlineFindingSeverities?: string[];
}

function parseCliArgs(argv: string[]): Options {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        gate: { type: "string" },
        base: { type: "string" },
        head: { type: "string" },
        "full-label": { type: "boolean", default: false },
        "inline-severities": { type: "string" },
        repo: { type: "string" },
        pr: { type: "string" },
        help: { type: "boolean", short: "h" },
        ...JQ_OUTPUT_PARSE_OPTIONS,
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) return { help: true, repo: null, pr: null, gate: "", base: null, head: null, hasFullLabel: false };
  if (!values.gate || !VALID_GATES.has(values.gate)) {
    throw new Error("--gate must be one of: draft, preApproval");
  }
  if ((values.repo == null) !== (values.pr == null)) {
    throw new Error("--repo and --pr must be passed together");
  }
  if (values.repo != null && values.repo.trim() === "") throw new Error("--repo must not be empty");
  const pr = values.pr != null ? parsePrNumber(values.pr) : null;
  return {
    repo: values.repo ?? null,
    pr,
    gate: values.gate,
    base: values.base ?? null,
    head: values.head ?? null,
    hasFullLabel: Boolean(values["full-label"]),
    inlineFindingSeverities: parseSeverities(values["inline-severities"]),
    jq: values.jq,
    fields: values.fields,
    silent: values.silent === true,
  };
}

async function resolveDispatch(opts: Options, { env, run: runner, stderr }: CommandContext) {
    const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) });
    // The live PR label wins; a failed read fails closed to labelled (readFullLabel).
    // gate:adversarial forces the draft round to fan out, so the judge sees the second-model findings. A failed read is full_fanout already.
    let adversarial = false;
    if (!opts.hasFullLabel && opts.repo != null) {
      // cast: the parser passes --repo and --pr together.
      const { fullLabel, secondModelLabel, error } = await readFullLabel({ repo: opts.repo, pr: opts.pr as number });
      opts.hasFullLabel = fullLabel;
      adversarial = opts.gate === "draft" && secondModelLabel === true;
      if (error) {
        // cast: a caught value; the optional read falls back to the value itself.
        stderr.write(
          `[resolve-gate-dispatch] warning: could not read PR labels to check for ${GATE_FULL_LABEL} (${(error as Error)?.message ?? error}); failing closed to full_fanout.\n`,
        );
      }
    }
    const scope = detectScope({ base: opts.base, head: opts.head });
    // Fail CLOSED on unmeasurable scope: a broken/failed diff must route to the
    // full gate, never silently collapse to inline (which would bypass review).
    if (scope.ok === false) {
      return {
        ok: true,
        gate: opts.gate,
        scope,
        mode: "full_fanout",
        reason: "scope_detection_failed",
        threshold: null,
      };
    }
    const threshold = !opts.hasFullLabel ? resolveLightMode(config) : null;
    // The changed-file list feeds the risk-path floor and the unclassifiable-file
    // check, so it is always read. A failed read gives `files: null`, which
    // fails closed. Same range as detectScope.
    const { files: changedFiles } = opts.base && !opts.head
      ? detectWorkingTreeChangedFiles({ base: opts.base, cwd: process.cwd() })
      : detectMergeBaseChangedFiles({ base: opts.base ?? "HEAD~1", head: opts.base ? opts.head : "HEAD", cwd: process.cwd() });
    // Invariant: the size-budget outcome supplies the weighted-LOC cap, so it is
    // read whenever light mode is on. The disabled path skips this heavier read.
    let sizeOutcome = null;
    // Base without head diffs the working tree, which the three-dot size reader cannot
    // measure: leave the outcome null so it fails closed.
    const sizeMeasurable = !(opts.base && !opts.head);
    if (sizeMeasurable && threshold != null) {
      try {
        sizeOutcome = await evaluatePrSizeBudget({
          base: opts.base ?? "HEAD~1",
          head: (opts.base && opts.head) ? opts.head : "HEAD",
          repoRoot: process.cwd(),
        });
      } catch {
        sizeOutcome = null; // fails CLOSED — the composer treats null as ambiguous
      }
    }
    // GATE-EXEC-PROPORTIONALITY: the composer owns mode and floors, shared with
    // write-gate-context.mjs's angle resolution.
    const facts = {
      scope,
      changedFiles,
      sizeOutcome,
      hasFullLabel: opts.hasFullLabel,
      inlineFindingSeverities: opts.inlineFindingSeverities,
      versionOnlyManifests: detectVersionOnlyManifests({ base: opts.base, head: opts.head, cwd: process.cwd() }),
    };
    let decision = resolveReviewProportionality(config, opts.gate, facts);
    // Lazy grant read: only an over-threshold PR with a known repo and number reads it, and only when the lifted predicate (the grant assumed)
    // returns inline. Otherwise the over_threshold decision stands and nothing is read, as before the light track.
    let lightTrack = null;
    if (adversarial && decision.mode !== "full_fanout") decision = { ...decision, mode: "full_fanout", reason: "adversarial_label" };
    if (!adversarial && decision.reason === "over_threshold" && opts.repo != null
      && resolveReviewProportionality(config, opts.gate, { ...facts, hasLightTrack: true }).mode === "inline") {
      // cast: the parser passes --repo and --pr together, and the runner's `run` seam is a runChild.
      lightTrack = await readLightTrack({ repo: opts.repo, pr: opts.pr as number, boundary: "dispatch", env, runChild: runner as Parameters<typeof readLightTrack>[0]["runChild"] });
      if (lightTrack.granted) decision = resolveReviewProportionality(config, opts.gate, { ...facts, hasLightTrack: true, lightTrackSource: lightTrack.source });
    }
    return { ok: true, gate: opts.gate, scope, mode: decision.mode, reason: decision.reason, ...(decision.source ? { source: decision.source } : {}), threshold, floors: decision.floors, ...(lightTrack ? { lightTrack } : {}) };
}

const SHELL: CommandShell<Options, unknown> = {
  usage: USAGE,
  parse: parseCliArgs,
  operate: resolveDispatch,
  formatArgumentError: (error) => formatCliError(error, { usage: USAGE }),
  formatError: formatCliError,
  strictPaths: false,
};

export async function runCli(argv: string[], io?: CommandIo) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
