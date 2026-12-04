#!/usr/bin/env node
import process from "node:process";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parsePrNumber, rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import {
  loadDevLoopConfigStrict,
  resolveReviewProportionality,
  resolveLightMode,
  GATE_FULL_LABEL,
} from "@dev-loops/core/config";
import { resolveJudgeTrack } from "@dev-loops/core/config/judge-track";
import { detectScope } from "./detect-change-scope.mjs";
import { evaluatePrSizeBudget } from "./check-size-budget.mjs";
import { DIFF_ISOLATION_FLAGS, readFullLabel } from "../github/write-gate-context.mjs";
import { gitEnvNoDirOverrides } from "./_repo-root-resolver.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult } from "../lib/jq-output.mjs";
import { formatCliError } from "../_core-helpers.mjs";

const USAGE = `Usage: resolve-gate-dispatch.mjs --gate <draft|preApproval> [--base <ref>] [--head <ref>] [--full-label] [--inline-severities <csv>] [--judge-record <path>] [--labels <csv>] [--head-sha <sha>] [--repo <owner/name> --pr <number>]
Compute the gate-coordinator-owned deterministic review-proportionality plan
(GATE-EXEC-PROPORTIONALITY, resolveReviewProportionality): mode (inline vs
full fan-out) + resolved angle set + fan-out grouping, from lightMode config +
PR facts. Under the size cap, ALSO fails closed to full_fanout DISPATCH (keeping the
matched tier's reduced set, or the mandatory-floor-plus-justified-lenses best-effort
set — never the full untiered pool, except the gate:full escape hatch) when the diff
touches a risk path, its size-budget outcome is not a clean non-T1 pass, or the diff
is unclassifiable — see gate-review-sub-loop-contract.md.
Options:
  --gate <draft|preApproval>   Gate to resolve dispatch for (required)
  --base <ref>                 Base ref for scope detection (default: HEAD~1)
  --head <ref>                 Head ref; ignored unless --base is also set
  --full-label                 PR has the ${GATE_FULL_LABEL} label (forces full fan-out)
  --inline-severities <csv>    Comma-separated severities from the inline pass (escalation phase)
  --judge-record <path>        JSON judge track record; absent, unreadable or invalid routes to track full
  --labels <csv>               PR label names; ${GATE_FULL_LABEL} counts as --full-label, gate:light/gate:reduced
                               lower the track only when they match a valid judge record for --head-sha
  --head-sha <sha>             Current PR head commit SHA the judge record must match
  --repo <owner/name>          With --pr and no label flag naming ${GATE_FULL_LABEL}, read the live PR label; a failed read counts as labelled
  --pr <number>                PR number for the live label read (requires --repo)
  --help, -h                   Show this help
Output also carries "track" (light|reduced|full) and "trackReason". The judge track never changes
mode, angles, groups or floors.
The light-mode cap reads the weighted wholeLogicLoc from the size budget and the non-doc file
count. It is the shared lightModeCapState predicate, which --lightweight startup eligibility
also uses. "scope" is informational only and does not decide the outcome; the examples below
show its raw counts for illustration.
Output (stdout, JSON):
  { "ok": true, "gate": "draft", "scope": { "ok": true, "filesChanged": 1, "linesChanged": 5 }, "mode": "inline", "reason": "under_threshold", "threshold": { "maxFiles": 2, "maxLines": 20, "riskPaths": [] }, "angles": [...], "groups": [...], "floors": { "sizeCap": false, "riskPath": false, "sizeOutcome": false, "ambiguity": false, "unclassifiable": false }, "track": "full", "trackReason": "judge_record_absent" }
  { "ok": true, "gate": "draft", "scope": { "ok": true, "filesChanged": 9, "linesChanged": 300 }, "mode": "full_fanout", "reason": "over_threshold", "threshold": { "maxFiles": 2, "maxLines": 20, "riskPaths": [] }, "angles": [...], "groups": [...], "floors": {...}, "track": ..., "trackReason": ... }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "full_fanout", "reason": "risk_path_touch"|"config_source_touch", "threshold": {...}, "angles": [...], "groups": [...], "floors": {...}, "track": ..., "trackReason": ... }
  { "ok": true, "gate": "draft", "scope": { "ok": true, ... }, "mode": "full_fanout", "reason": "size_outcome_escalate"|"size_outcome_block"|"size_outcome_t1"|"size_outcome_unavailable"|"unclassifiable_diff", "threshold": {...}, "angles": [...], "groups": [...], "floors": {...}, "track": ..., "trackReason": ... }
  { "ok": true, "gate": "draft", "scope": { "ok": false, ... }, "mode": "full_fanout", "reason": "scope_detection_failed", "threshold": null, "track": "full", "trackReason": "scope_detection_failed" }
Error output (stderr, JSON, the shared CLI error format — see formatCliError):
  { "ok": false, "error": "...", "recovery"?: "...", "hint"?: "run with --help for usage" }

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Error
  2   Invalid --jq filter
`;

const VALID_GATES = new Set(["draft", "preApproval"]);

/** Parse a comma-separated severity list. Returns `undefined` when the flag is absent, otherwise a trimmed array (which may be empty `[]` for empty/whitespace-only input). */
export function parseSeverities(csv) {
  if (csv == null) return undefined;
  const list = String(csv)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : [];
}

function parseCliArgs(argv) {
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
        "judge-record": { type: "string" },
        labels: { type: "string" },
        repo: { type: "string" },
        pr: { type: "string" },
        "head-sha": { type: "string" },
        help: { type: "boolean", short: "h" },
        ...JQ_OUTPUT_PARSE_OPTIONS,
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (!values.gate || !VALID_GATES.has(values.gate)) {
    throw new Error("--gate must be one of: draft, preApproval");
  }
  if ((values.repo == null) !== (values.pr == null)) {
    throw new Error("--repo and --pr must be passed together");
  }
  if (values.repo != null && values.repo.trim() === "") throw new Error("--repo must not be empty");
  const pr = values.pr != null ? parsePrNumber(values.pr) : null;
  const labels = parseSeverities(values.labels) ?? [];
  return {
    repo: values.repo ?? null,
    pr,
    gate: values.gate,
    base: values.base ?? null,
    head: values.head ?? null,
    hasFullLabel: Boolean(values["full-label"]) || labels.some((l) => l.toLowerCase() === GATE_FULL_LABEL),
    labels,
    judgeRecordPath: values["judge-record"] ?? null,
    headSha: values["head-sha"] ?? null,
    inlineFindingSeverities: parseSeverities(values["inline-severities"]),
    jq: values.jq,
    fields: values.fields,
    silent: values.silent === true,
  };
}

// Mirrors detectScope's own two-dot range construction (detect-change-scope.mjs)
// so the changed-file list this resolver evaluates the risk-path floor against
// is the SAME diff detectScope already measured the informational scope from
// — never a different (e.g. three-dot merge-base) range that could silently
// disagree with the scope this round already committed to.
function diffRange(base, head) {
  if (base && head) return `${base}..${head}`;
  if (base) return base;
  return "HEAD~1..HEAD";
}

/** Read the judge record file. Only an omitted flag is absent (null); a missing, unreadable, non-JSON or JSON-null file is invalid (never throws). */
function readJudgeRecord(path) {
  if (path == null) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? { unreadable: true };
  } catch {
    return { unreadable: true }; // schema-invalid, so it routes to full
  }
}

/** Resolve the diffed head ref to a commit sha, or null when it cannot be resolved or the diff includes the working tree (--base without --head). */
function resolveHeadSha({ base, head, cwd }) {
  if (base && !head) return null; // base-vs-working-tree diff: no commit the judge could have seen
  try {
    return execFileSync(
      "git",
      [...DIFF_ISOLATION_FLAGS, "rev-parse", "--verify", `${(base && head) ? head : "HEAD"}^{commit}`],
      { cwd: cwd || undefined, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
  } catch {
    return null;
  }
}

/**
 * List changed files for the same range detectScope measures, isolated from
 * ambient git config the same way write-gate-context.mjs's diff capture is.
 * Returns `null` (never throws) on any git failure — a caller-side ambiguity
 * signal, not a crash: resolveGateDispatchMode fails CLOSED on a non-array
 * changedFiles.
 */
function detectChangedFiles({ base, head, cwd }) {
  try {
    const output = execFileSync(
      "git",
      [...DIFF_ISOLATION_FLAGS, "diff", "--no-ext-diff", "--name-only", "--no-renames", diffRange(base, head)],
      { cwd: cwd || undefined, encoding: "utf8", maxBuffer: 10 * 1024 * 1024, env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"] },
    );
    return output.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  } catch {
    return null;
  }
}

export async function run(argv, { run: runner } = {}) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${formatCliError(err, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const { config } = await loadDevLoopConfigStrict({ repoRoot: process.cwd() });
    // The live PR label wins; a failed read fails closed to labelled (readFullLabel).
    if (!opts.hasFullLabel && opts.repo != null) {
      const { fullLabel, error } = await readFullLabel({ repo: opts.repo, pr: opts.pr }, runner ? { run: runner } : {});
      opts.hasFullLabel = fullLabel;
      if (error) {
        process.stderr.write(
          `[resolve-gate-dispatch] warning: could not read PR labels to check for ${GATE_FULL_LABEL} (${error?.message ?? error}); failing closed to full_fanout.\n`,
        );
      }
    }
    const scope = detectScope({ base: opts.base, head: opts.head });
    // Fail CLOSED on unmeasurable scope: a broken/failed diff must route to the
    // full gate, never silently collapse to inline (which would bypass review).
    if (scope.ok === false) {
      process.exitCode = emitResult({
        ok: true,
        gate: opts.gate,
        scope,
        mode: "full_fanout",
        reason: "scope_detection_failed",
        threshold: null,
        track: "full",
        trackReason: "scope_detection_failed",
      }, { jq: opts.jq, silent: opts.silent, fields: opts.fields });
      return;
    }
    const threshold = !opts.hasFullLabel ? resolveLightMode(config) : null;
    // The changed-file list feeds BOTH the risk-path floor AND resolveGateTier's
    // diff-classification (which the composer needs for its angle set — an
    // over-cap diff can still legitimately match a reduced tier, and an
    // unclassifiable diff must force full_fanout DISPATCH while keeping the
    // mandatory-floor best-effort angle set, never the full untiered pool) —
    // so it is always read, unlike the heavier size-budget evaluation below.
    const changedFiles = detectChangedFiles({ base: opts.base, head: opts.head, cwd: process.cwd() });
    // Invariant: the size-budget outcome supplies the weighted-LOC cap, so it is
    // read whenever light mode is on or a lowering judge track needs the size
    // floor re-checked. The disabled path skips this heavier read.
    // KNOWN, bounded range asymmetry: `changedFiles` above is the two-dot
    // `base..head` diff (diffRange, matching the scope facts exactly).
    // evaluatePrSizeBudget below is the SHARED size-budget reader
    // (check-size-budget.mjs) and always diffs `base...head` (the three-dot
    // merge-base form) — its own contract, reused as-is everywhere else it is
    // called (never re-derived here) rather than duplicating its diff-capture
    // internals for a narrower two-dot variant. When `base` has moved forward
    // independently of `head` (commits landed on base's branch after this
    // round's diff started), the two ranges genuinely describe different
    // diffs and this round's plan CAN disagree with itself (e.g. angles
    // resolved against one range, mode against the other). This is bounded,
    // not fail-open: the merge-gate re-verify (detect-checkpoint-evidence.mjs)
    // NEVER trusts this round's recorded plan — it independently RECOMPUTES
    // every floor from its OWN merge-base diff at merge time — so a
    // coordinator/merge-gate range mismatch here can only cost an extra
    // reject-and-redo round-trip, never let a genuinely risky diff merge on a
    // stale or lenient coordinator decision. A future unification would read both
    // facts from ONE captured diff object (mirroring write-gate-context.mjs's
    // build-once bundle) rather than two independent git reads.
    // The judge track needs the size outcome even over the cap, so a lowering
    // track can re-check the size floor there.
    const suppliedHeadSha = typeof opts.headSha === "string" ? opts.headSha.trim().toLowerCase() : null;
    const resolvedHeadSha = resolveHeadSha({ base: opts.base, head: opts.head, cwd: process.cwd() });
    const judge = resolveJudgeTrack({
      record: readJudgeRecord(opts.judgeRecordPath),
      labels: opts.labels,
      headSha: resolvedHeadSha != null && resolvedHeadSha.toLowerCase() === suppliedHeadSha ? resolvedHeadSha : undefined,
    });
    let sizeOutcome = null;
    // Base without head diffs the working tree, which the three-dot size reader cannot
    // measure: leave the outcome null so it fails closed.
    const sizeMeasurable = !(opts.base && !opts.head);
    if (sizeMeasurable && (threshold != null || judge.track !== "full")) {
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
    // GATE-EXEC-PROPORTIONALITY: the composer is the ONE place mode, the
    // provisional angle set, and grouping are combined. Its no-tier set is a
    // file-kind-based lower bound of write-gate-context.mjs's authoritative
    // category-aware set, except that gate:full returns the full static pool
    // here. Both entry points still share this composer's floor determination.
    const decision = resolveReviewProportionality(config, opts.gate, {
      scope,
      changedFiles,
      sizeOutcome,
      hasFullLabel: opts.hasFullLabel,
      inlineFindingSeverities: opts.inlineFindingSeverities,
      judgeTrack: judge.track,
      judgeTrackReason: judge.reason,
    });
    process.exitCode = emitResult(
      { ok: true, gate: opts.gate, scope, mode: decision.mode, reason: decision.reason, threshold, angles: decision.angles, groups: decision.groups, floors: decision.floors, track: decision.track, trackReason: decision.trackReason },
      { jq: opts.jq, silent: opts.silent, fields: opts.fields },
    );
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] && process.argv[1].includes("resolve-gate-dispatch.mjs");
if (isDirectRun) {
  run(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
  });
}
