#!/usr/bin/env node
/**
 * resolve-angle-carry-forward.mjs — the gate carry-forward decision CLI.
 *
 * Given a PRIOR gate findings-log (verdict `clean` or `findings_present`, at
 * head A) and the delta A..B, decide per angle whether its prior clean verdict
 * may be CARRIED FORWARD to head B or the angle MUST re-run. An angle with any
 * recorded finding always re-runs and re-checks its findings at the new head.
 * The decision itself is the pure, fail-closed
 * `resolveAngleCarryForward`/`angleReviewSurface` seam in
 * @dev-loops/core/loop/gate-carry-forward; this CLI supplies its inputs and
 * shapes the output for the fan-out orchestrator (skip re-fanning carried
 * angles; write carried provenance pointing at the PRIOR head's reviewer).
 *
 * FAIL-CLOSED: only a `clean` prior angle verdict can carry forward; any
 * uncertainty (other verdict, empty/unclassifiable delta, unmapped angle,
 * always-run angle) resolves to must-re-run. See skills/docs/gate-review-sub-loop-contract.md.
 *
 * Also emits a Copilot convergence-carry-forward decision (AC2): whether a
 * post-convergence head bump is a pure doc/prose bump, so it need not force a
 * fresh blocking Copilot round.
 */
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { readSealed } from "./_gate-artifact-seal.mts";
import path from "node:path";
import { parseArgs } from "node:util";

import { isDevLoopConfigSourcePath } from "@dev-loops/core/analysis/diff-analyzer";
import { validateBaseMergeCarryEvidence } from "@dev-loops/core/loop/base-merge-verdict-carry";
import { loadDevLoopConfigStrict, resolveClassifyRules } from "@dev-loops/core/config";
import { resolveFanoutGroups, resolveGateAngleContract } from "@dev-loops/core/loop/gate-dispatch-policy";
import {
  angleReviewSurface,
  RENAME_ONLY_ANGLES,
  resolveAngleCarryForward,
  resolveConvergenceCarryForward,
} from "@dev-loops/core/loop/gate-carry-forward";
import { baseAngleName, checkFanoutAngleCoverage, ledgerAngleNames, orderAnglesByCatalog, resolveGateAngleCatalogKey } from "@dev-loops/core/loop/gate-fanin";

import { parsePrNumber, requireTokenValue, shellQuote } from "../_cli-primitives.mts";
import { readClosedPriorRoundLogs } from "./_gate-rounds.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { assertWorktreeAtHead, captureDiffFromBase, captureMainRelativeChangedFilesSince, resolveBaseBranch, runGitCommand } from "../lib/git-delta.mts";
export { runGitCommand } from "../lib/git-delta.mts";
import { normalizeFullHeadSha } from "../lib/head-sha.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { computeBaseMergeCarry } from "./_base-merge-carry.mts";
import { readSpecAuthorityIdentity, stampOptionalSpecAuthority } from "../lib/spec-authority-stamp.mts";
import { normalizeGate, normalizeHeadSha } from "./_gate-names.mts";
import { assertTmpRootOutsideLinkedWorktree, resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { COPILOT_BODY_ANGLE } from "./_copilot-body-disposition.mts";
import { SECOND_MODEL_ANGLE } from "./_second-model-review.mts";
import { buildLogPath } from "./write-gate-findings-log.mts";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mts";
import { isQuarantinedHead, latestQuarantineMs, logWrittenMs } from "./_gate-quarantine-cutoff.mts";
import { buildCarryForwardPlanPath, mapGateToConfigKey } from "./_gate-artifact-paths.mts";
import {
  readFullLabel,
  readSizeOutcome,
  resolveHeadAngles,
} from "./_gate-angles.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";

const USAGE = `Usage: resolve-angle-carry-forward.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate> --prev-head <sha> --head-sha <sha> [--tmp-root <path>] [--rerun-angle <angle>]...
Decide, per angle, whether a prior clean angle verdict (recorded at --prev-head) may be
carried forward to the current head, using the fail-closed delta<->review-surface rule.
An angle with recorded findings always re-runs.
Required:
  --repo <owner/name>
  --pr <number>
  --gate <draft_gate|pre_approval_gate>
  --prev-head <sha>              FULL head SHA the prior findings-log (clean or findings_present) was
                                 recorded on (head A); the log path is keyed by the full SHA, so a
                                 prefix refuses "not found". With no live log, a retained closed
                                 round of this head records the full-fallback plan (nothing carries)
  --head-sha <sha>              Current head SHA (head B); must be the CWD worktree HEAD
Optional:
  --rerun-angle <angle>         Repeatable. Force the named angle (a perAngle row or an orphan finding
                                 angle in the prior log) into mustRerun with reason operator_rerun; an unknown angle is refused.
                                 A carried angle whose base unit has a re-run member re-runs with reason
                                 base_unit_rerun. The resolver reads the live gate:full label from GitHub
                                 (30 s bound; a failed or timed-out read fails closed to labelled; a TypeError,
                                 ReferenceError or RangeError exits 1).
  --tmp-root <path>             Root tmp directory. Omitted, the prior findings-log ledger is read
                                 from the MAIN worktree's tmp/ (the stable per-repo ledger location)
                                 while the carry-forward plan stays worktree-local; an explicit path pins both.
                                 An explicit path inside a linked worktree is refused (exit 1).
  --spec-authority <path>       JSON { specDigest, headSha, contentDigest, checkedCriteria }
                                 (issue 2008 / ADR 0061 AC1). When supplied, stamps the plan's
                                 durable record with the pinned revision identity via the ONE
                                 shared stamp helper. Pure no-op (byte-identical output) when absent.

${JQ_OUTPUT_USAGE}
`.trim();

type CarryOptions = { repo: string; pr: number; gate: string; prevHead: string; headSha: string; tmpRoot?: string; specAuthority?: string; rerunAngles: string[]; jq?: string; silent?: boolean; fields?: string; help?: undefined };
type AngleDecision = { angle: string; reason: string };
type CarriedAngle = AngleDecision & { carriedFromHead: string; reviewer?: string; dispatchId?: string; model?: string };
type CarryForwardPlan = { prevHead: string; carried: CarriedAngle[]; mustRerun: AngleDecision[] };
type PlanInput = {
  log: any;
  changedFiles: string[];
  incrementalFiles?: string[];
  alwaysRerun?: string[];
  deltaComplete?: boolean;
  rules?: ReturnType<typeof resolveClassifyRules> | null;
  rerunAngles?: string[];
  baseUnits?: string[][];
  freshAngles?: string[];
  configuredPool?: string[];
};
type PlanKey = { repoRoot: string; repo: string; pr: number; gate: string; headSha: string; tmpRoot?: string };

function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}

export function parseResolveAngleCarryForwardCliArgs(argv: string[]): { help: true } | CarryOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "prev-head": { type: "string" },
      "head-sha": { type: "string" },
      "tmp-root": { type: "string" },
      "spec-authority": { type: "string" },
      "rerun-angle": { type: "string", multiple: true },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: Partial<CarryOptions> & { rerunAngles: string[] } = {
    repo: undefined,
    pr: undefined,
    gate: undefined,
    prevHead: undefined,
    headSha: undefined,
    // Default undefined (not "tmp") so an OMITTED --tmp-root reaches the
    // main-worktree ledger anchor at the prior-ledger read; the worktree-local
    // carry-forward-plan sites keep their own `|| "tmp"` fallback, and an
    // explicit --tmp-root still overrides. A literal "tmp" default would make the
    // ledger-read fallback dead for the normal CLI path (a re-gate from a linked
    // worktree would then hard-fail "prior gate findings-log not found").
    tmpRoot: undefined,
    specAuthority: undefined,
    rerunAngles: [],
  };
  for (const token of tokens) {
    if (token.kind === "positional") throw unknownArgumentError(token.value, parseError, { help: true });
    if (token.kind !== "option") continue;
    if (token.name === "help") return { help: true };
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "pr") { options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError); continue; }
    if (token.name === "gate") {
      const gate = normalizeGate(requireTokenValue(token, parseError));
      if (!gate) throw parseError("--gate must be draft_gate or pre_approval_gate");
      options.gate = gate;
      continue;
    }
    if (token.name === "prev-head") {
      // FULL SHA only: buildLogPath keys the prior log's path on --prev-head
      // verbatim (every sanctioned writer keys by the full SHA). A prefix would
      // resolve a path that can never exist, refusing as a misleading "log not
      // found" — read as "no prior round", silently disabling carry-forward.
      const sha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!sha) {
        throw parseError(
          "--prev-head must be the FULL head commit SHA (40 or 64 hex chars), not a short prefix — " +
          "the prior findings-log path is keyed by the full SHA, so a prefix resolves a path that can " +
          "never exist and refuses with a misleading \"log not found\", silently disabling carry-forward",
        );
      }
      options.prevHead = sha;
      continue;
    }
    if (token.name === "head-sha") {
      // FULL SHA only: the resolver now writes a path-KEYED plan artifact
      // (buildCarryForwardPlanPath) at --head-sha, and the fan-out emitter looks
      // that artifact up by the FULL current head SHA. An abbreviated spelling
      // would key a file the emitter can never find, refusing a re-gate that
      // actually ran the resolver. head-sha.mjs's contract also requires a
      // path-key writer to take the full SHA.
      const sha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError("--head-sha must be the FULL head commit SHA (40 or 64 hex chars), not a short prefix — the resolver keys its carry-forward plan artifact by the full SHA");
      options.headSha = sha;
      continue;
    }
    if (token.name === "tmp-root") { options.tmpRoot = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "rerun-angle") { options.rerunAngles.push(requireTokenValue(token, parseError).trim()); continue; }
    if (token.name === "spec-authority") { options.specAuthority = requireTokenValue(token, parseError).trim(); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw unknownArgumentError(token.rawName, parseError, { help: true });
  }
  const missing = (["repo", "pr", "gate", "prevHead", "headSha"] as const).filter((k) => options[k] === undefined);
  if (missing.length > 0) throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  // FAIL-CLOSED: a same-head "carry" would re-seed the CURRENT round from its
  // own (possibly retired) verdict — the exact case round retirement
  // (GATE-EXEC-ROUND-RETIREMENT) discards; a fresh fan-out at the same head
  // must re-review every angle. Both --prev-head and --head-sha are now FULL
  // SHAs, so an exact compare is correct (a mixed 40/64 spelling of one commit
  // does not occur within a single repo's object format).
  if (options.prevHead === options.headSha) {
    throw parseError("--prev-head equals --head-sha — a same-head carry-forward would re-seed the round from its own prior verdict (retired rounds included); re-review the angles instead");
  }
  return options as CarryOptions; // cast: the `missing` check above refused each missing required key.
}

/**
 * Pure carry-forward plan from a prior gate findings-log + the delta A..B.
 * FAIL-CLOSED: throws when the prior log is missing or its verdict is not
 * carry-forward-eligible (clean or findings_present) — carry-forward has no
 * prior verdict to reuse. Carried angles are annotated with the prior head's
 * reviewer identity (every recorded reviewer/dispatchId/model field from the
 * log's provenance) and `carriedFromHead` so the caller can write honest,
 * non-fabricated carried provenance. Only a clean angle carries: an angle
 * with any recorded finding re-runs (GATE-EXEC-ANGLE-CARRY-FORWARD).
 *
 * @param {object} input
 * @param {object|null} input.log — the prior findings-log JSON (verdict must be
 *   "clean" or "findings_present")
 * @param {string[]} input.changedFiles — the MAIN-RELATIVE incremental delta
 *   (files changed since head A whose head-B content is genuinely PR-own), NOT
 *   the raw two-dot A..B delta.
 * @param {string[]} [input.incrementalFiles] — unreduced A..B paths, including rename/copy sources.
 * @param {Iterable<string>} [input.alwaysRerun] — angles that must NEVER carry
 *   forward regardless of the delta (the gate's configured mandatory angles, plus
 *   the RENAME_ONLY-mapped angles when the delta contains any rename). Each
 *   resolves to an always-rerun surface so it lands in `mustRerun`, not `carried`.
 * @param {boolean} [input.deltaComplete=false] — proof the main-relative reduction
 *   ran, so an EMPTY delta carries every eligible angle (integrate-only base-move)
 *   instead of failing closed. Threaded to {@link resolveAngleCarryForward}.
 * @param {import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules|null} [input.rules] — repository `classify` rules from resolveClassifyRules
 * @param {string[]} [input.freshAngles] — the angles this head resolves (the context builder's resolution: live gate:full label, size budget, base diff); one with no prior row is a re-run member of its base unit
 * @param {string[][]} [input.baseUnits] — the base units over the set the writer will see (the head-resolved and always-re-run angles plus the prior angles that carry; the writer's `resolveFanoutGroups` derivation, see {@link planOverWriterUnits}); a carried angle whose unit has a re-run member re-runs with reason `base_unit_rerun`
 * @returns {{ prevHead: string, carried: Array<{angle: string, carriedFromHead: string, reviewer?: string, dispatchId?: string, model?: string, reason: string}>, mustRerun: Array<{angle: string, reason: string}> }}
 */
export function buildCarryForwardPlan({ log, changedFiles, incrementalFiles = [], alwaysRerun = [], deltaComplete = false, rules = null, rerunAngles = [], baseUnits = [], freshAngles = [], configuredPool = [] }: PlanInput): CarryForwardPlan {
  if (!log || typeof log !== "object") {
    throw new Error("prior gate findings-log not found or unreadable — cannot carry forward (fail-closed)");
  }
  // Refusal precedence (GATE-EXEC-RERUN-ANGLE): an unknown --rerun-angle name is refused before the
  // eligibility refusal below, so no fallback plan is written for a typo.
  const perAngleRows: unknown[] = Array.isArray(log.provenance?.perAngle) ? log.provenance.perAngle.map((a: any) => a?.angle) : [];
  const rowBases = new Set(perAngleRows.filter((a): a is string => typeof a === "string").map((a) => baseAngleName(a).toLowerCase()));
  // Only a real orphan (no perAngle row by base name, not a synthetic skip) is a known rerun angle.
  // A finding whose angle has no perAngle row cannot be proved clean, so that angle re-runs (never carried).
  // A configured angle with the second-model name is a real reviewer angle.
  const secondModelConfigured = configuredPool.some((name) => String(name).toLowerCase() === SECOND_MODEL_ANGLE);
  const orphanAngles = new Set<string>((Array.isArray(log.findings) ? log.findings : [])
    .map((f: any): string => (typeof f?.angle === "string" ? f.angle.trim() : ""))
    .filter((a: string) => a.length > 0 && !rowBases.has(baseAngleName(a).toLowerCase()) && a !== COPILOT_BODY_ANGLE && (a !== SECOND_MODEL_ANGLE || secondModelConfigured)));
  const knownAngles = [...perAngleRows, ...orphanAngles];
  const unknownRerun = rerunAngles.filter((a) => !knownAngles.includes(a));
  if (unknownRerun.length > 0) {
    throw Object.assign(new Error(`--rerun-angle names no angle in the prior findings-log: ${unknownRerun.join(", ")}`), { code: "unknown_rerun_angle" });
  }
  if (log.verdict !== "clean" && log.verdict !== "findings_present") {
    // A carry-forward ELIGIBILITY refusal (`carryForwardRefusal`): a readable,
    // well-formed prior log that simply offers nothing to carry. An inline prior
    // round (below) is one too. Its contract outcome is a safe full re-dispatch,
    // so the CLI records a fallback marker for it. An untagged throw below is a
    // log INTEGRITY failure (corrupt/truncated/inconsistent ledger), which is not
    // a carry-forward decision — the CLI leaves NO marker for those, so the
    // emitter fails closed on the re-gate rather than silently dispatching off an
    // untrustworthy ledger.
    // cast: the next line sets the field.
    const refusal = new Error(`prior gate findings-log verdict is ${JSON.stringify(log.verdict ?? null)}, not carry-forward-eligible (clean or findings_present) — nothing to carry forward (fail-closed)`) as Error & { carryForwardRefusal?: boolean };
    refusal.carryForwardRefusal = true;
    throw refusal;
  }
  // FAIL-CLOSED: a "findings_present" overall verdict is only
  // meaningful if `findings` is a non-empty array — a missing/empty/non-array
  // value is indistinguishable from a truncated log and would fall through to
  // the per-angle loop as all-clean, silently dropping whatever the round
  // actually raised. Refuse the whole plan so the round re-fans instead.
  if (log.verdict === "findings_present" && !(Array.isArray(log.findings) && log.findings.length > 0)) {
    throw new Error(`prior gate findings-log verdict is "findings_present" but its findings field is ${JSON.stringify(log.findings ?? null)} (missing/empty/non-array) — a findings_present round implies at least one finding; cannot carry forward without proof of which angle(s) are still open (fail-closed)`);
  }
  // FAIL-CLOSED: a carried entry stamps `carriedFromHead`/`prevHead` with the
  // prior log's headSha; downstream write-gate-findings-log requires a 7-64 hex
  // SHA there. A malformed headSha must not yield a plan with a bad provenance
  // stamp — reject it here so every angle re-runs from scratch.
  const headSha = typeof log.headSha === "string" ? normalizeHeadSha(log.headSha) : null;
  if (!headSha) {
    throw new Error(`prior gate findings-log headSha is ${JSON.stringify(log.headSha ?? null)}, not a 7-64 char hex SHA — cannot carry forward (fail-closed)`);
  }
  // An inline round records no reviewer rows by design, so nothing can carry.
  if (log.executionMode === "inline_single_agent") {
    throw Object.assign(new Error("prior gate findings-log is an inline_single_agent round — nothing to carry forward (fail-closed)"), { carryForwardRefusal: true });
  }
  const perAngle = Array.isArray(log.provenance?.perAngle) ? log.provenance.perAngle : [];
  if (perAngle.length === 0) {
    throw new Error("prior gate findings-log has no provenance.perAngle reviewers to carry forward (fail-closed)");
  }
  // FAIL-CLOSED: a duplicate angle row makes reviewer attribution ambiguous.
  // identityByAngle below keeps only the LAST row for an angle, while prevAngles
  // keeps both — so both carried entries would be stamped with one reviewer and
  // the other reviewer's identity would vanish. Reject the log rather than
  // silently misattribute a carried verdict.
  const duplicateAngle = perAngle
    .map((entry: any): string | null => (entry && typeof entry.angle === "string" ? entry.angle : null))
    .find((angle: string | null, index: number, all: unknown[]) => angle !== null && all.indexOf(angle) !== index);
  if (duplicateAngle !== undefined) {
    throw new Error(`prior gate findings-log records angle ${JSON.stringify(duplicateAngle)} more than once — reviewer attribution is ambiguous (fail-closed)`);
  }
  // Preserve the FULL reviewer identity per angle: the provenance contract
  // (write-gate-findings-log / fanout-provenance.countDistinctReviewers) counts an
  // angle's identity via `reviewer` OR `dispatchId`, so carrying only `reviewer`
  // would drop a `dispatchId`-recorded identity and break distinctReviewers or
  // the new head's provenance-consistency check.
  const identityByAngle = new Map();
  for (const entry of perAngle) {
    if (!entry || typeof entry.angle !== "string") continue;
    const identity: Record<string, string> = {};
    for (const key of ["reviewer", "dispatchId", "model"]) {
      if (typeof entry[key] === "string" && entry[key].length > 0) identity[key] = entry[key];
    }
    identityByAngle.set(entry.angle, identity);
  }
  const prevAngles: string[] = perAngle.map((a: any) => a.angle).filter((a: unknown): a is string => typeof a === "string" && a.length > 0);
  // FAIL-CLOSED, per-angle: an angle's PRIOR verdict is derived from its OWN
  // findings, never from the log's overall verdict — a clean/findings_present
  // overall log can still carry a per-angle non-blocking finding. ANY recorded
  // finding against an angle makes it "findings_present" for carry-forward, so
  // that angle re-runs at the new head and re-checks the finding there; only a
  // clean angle carries.
  //
  // Attribution: `log.findings` must be an array, and each finding is matched
  // to a prevAngles entry via {@link baseAngleName} (a `<angle>-delta-at-...`
  // re-review entry counts toward its base angle, per gate-fanin's own coverage
  // check) case-insensitively. A finding whose angle matches no row is an orphan:
  // that angle re-runs and never carries. Only an angle-less finding refuses the
  // whole plan (the synthetic `copilot-body` finding is skipped before attribution
  // when no perAngle row carries that name).
  if (log.findings !== undefined && !Array.isArray(log.findings)) {
    throw new Error("prior gate findings-log's findings field is not an array — cannot verify which angles are clean (fail-closed)");
  }
  // MANY-TO-ONE, not last-wins: a base+lowercase key can legitimately collect
  // MORE THAN ONE prevAngles entry — a base angle and its `-delta-at-...`
  // re-review sibling are both legal, independently-carry-forward-eligible rows
  // (per the contract doc and gate-fanin's coverage check), and the exact-string
  // duplicate guard above doesn't catch a base/case collision. A last-wins Map
  // would silently drop the other row from attribution, so bucket every match.
  const prevAnglesByLowerBase = new Map();
  for (const angle of prevAngles) {
    const key = baseAngleName(angle).toLowerCase();
    const bucket = prevAnglesByLowerBase.get(key);
    if (bucket) bucket.push(angle);
    else prevAnglesByLowerBase.set(key, [angle]);
  }
  // An angle with any recorded finding re-runs (only a clean angle carries). A finding that matches
  // more than one row (a base angle plus its `-delta-at-...` sibling) marks every matching row.
  const anglesWithFindings = new Set();
  for (const finding of Array.isArray(log.findings) ? log.findings : []) {
    const rawAngle = finding && typeof finding.angle === "string" ? finding.angle.trim() : "";
    if (rawAngle.length === 0) {
      throw new Error("prior gate findings-log has a finding with no angle — cannot attribute it to a carried angle (fail-closed)");
    }
    // The synthetic Copilot body finding has no perAngle row by design; an unmatched angle is an orphan (orphanAngles above).
    if (rawAngle === COPILOT_BODY_ANGLE && !prevAnglesByLowerBase.has(COPILOT_BODY_ANGLE)) continue;
    const matches = prevAnglesByLowerBase.get(baseAngleName(rawAngle).toLowerCase());
    if (!matches || matches.length === 0) continue;
    for (const angle of matches) anglesWithFindings.add(angle);
  }

  const orphanRerun = [...orphanAngles].map((angle) => ({
    angle,
    reason: rerunAngles.includes(angle) ? "operator_rerun" : "angle returned a finding at the prior head but has no provenance.perAngle entry, so it cannot be proved clean and re-runs (fail-closed)",
  }));

  if (incrementalFiles.some(isDevLoopConfigSourcePath)) {
    return {
      prevHead: headSha,
      carried: [],
      mustRerun: [
        ...prevAngles.map((angle) => ({ angle, reason: rerunAngles.includes(angle) ? "operator_rerun" : "incremental delta changed a dev-loop config source; every angle must re-run" })),
        ...orphanRerun,
      ],
    };
  }

  const carried: CarriedAngle[] = [];
  const mustRerun: AngleDecision[] = [...orphanRerun];
  for (const angle of prevAngles) {
    if (rerunAngles.includes(angle)) {
      mustRerun.push({ angle, reason: "operator_rerun" });
      continue;
    }
    const prevVerdict = anglesWithFindings.has(angle) ? "findings_present" : "clean";
    const angleSurface = angleReviewSurface(angle, { alwaysRerun });
    const decision = resolveAngleCarryForward({ angle, angleSurface, changedFiles, prevVerdict, deltaComplete, rules });
    if (decision.carryForward) {
      carried.push({
        angle,
        carriedFromHead: headSha,
        ...(identityByAngle.get(angle) ?? {}),
        reason: decision.reason,
      });
    } else {
      mustRerun.push({ angle, reason: decision.reason });
    }
  }
  // A base unit carries whole or not at all: the findings-log writer re-derives units from fresh plus carried angles,
  // and a dispatch unit that splits a base unit is refused. Units are disjoint, so one pass is enough.
  // An always-re-run or resolved angle with no prior row is fresh at this head, so it is a re-run member of its unit too.
  const priorBases = new Set(prevAngles.map(baseAngleName));
  const rerunBases = new Set([...mustRerun.map((m) => baseAngleName(m.angle)), ...[...alwaysRerun, ...freshAngles].map(baseAngleName).filter((a) => !priorBases.has(a))]);
  const wholeCarried = [];
  for (const entry of carried) {
    const unit = baseUnits.find((u) => u.includes(baseAngleName(entry.angle)));
    if (unit && unit.some((a) => rerunBases.has(a))) mustRerun.push({ angle: entry.angle, reason: "base_unit_rerun" });
    else wholeCarried.push(entry);
  }
  return { prevHead: headSha, carried: wholeCarried, mustRerun };
}

/** The findings-log writer's unit derivation over `angles`: the catalog-ordered angle set, grouped by `resolveFanoutGroups`. */
export function deriveBaseUnits(config: Parameters<typeof resolveFanoutGroups>[0], catalogKey: string, pool: string[], angles: string[]): string[][] {
  return resolveFanoutGroups(config, catalogKey, orderAnglesByCatalog([...new Set(angles)], pool)).map((g) => g.angles);
}

/**
 * Plan the carry over the base units the findings-log writer will derive. The writer sees the angles this head resolves plus the carried ones,
 * and positional auto-chunking depends on that set, so a prior angle that neither re-runs at this head nor carries must not shape the units.
 * Shrink the unit angle set to the fixed (re-run or resolved) angles plus the carried ones until it stops changing; an angle never re-enters, so this ends.
 * An angle that falls out of the set has no unit to carry in: it re-runs with `base_unit_rerun`.
 * `buildPlan(baseUnits)` is {@link buildCarryForwardPlan} bound to this head's inputs; `deriveUnits(angles)` is the writer's `resolveFanoutGroups` derivation.
 */
export function planOverWriterUnits({ priorAngles, fixedAngles, deriveUnits, buildPlan }: { priorAngles: string[]; fixedAngles: string[]; deriveUnits: (angles: string[]) => string[][]; buildPlan: (baseUnits: string[][]) => CarryForwardPlan }) {
  let unitAngles = [...new Set([...priorAngles, ...fixedAngles])];
  let plan: CarryForwardPlan;
  for (;;) {
    plan = buildPlan(deriveUnits(unitAngles));
    const next = [...new Set([...fixedAngles, ...plan.carried.map((c) => baseAngleName(c.angle)).filter((a) => unitAngles.includes(a))])];
    if (next.length === unitAngles.length) break;
    unitAngles = next;
  }
  const outside = plan.carried.filter((c) => !unitAngles.includes(baseAngleName(c.angle)));
  if (outside.length === 0) return plan;
  return { ...plan, carried: plan.carried.filter((c) => !outside.includes(c)), mustRerun: [...plan.mustRerun, ...outside.map((c) => ({ angle: c.angle, reason: "base_unit_rerun" }))] };
}

/**
 * Persist the resolver's plan (or a fail-closed full-fallback marker) as the
 * keyed carry-forward plan artifact at the CURRENT head (head B). Its mere
 * presence is the deterministic proof that carry-forward was consulted before
 * dispatch — `emit-fanout-dispatch.mjs` refuses to spawn a reviewer on a
 * re-gate head without it (GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED). Written for
 * BOTH outcomes: the success path (ok: true, with carried/mustRerun) and the
 * fail-closed refusal path (ok: false, fallback: true — the resolver ran and
 * decided full re-dispatch, which is safe), so the artifact records "the
 * resolver ran" regardless of whether anything carried. Keyed by --head-sha,
 * so a stale plan sits at a different filename and can never be mistaken for
 * this head's.
 */
async function persistCarryForwardPlan(planBody: unknown, { repoRoot, repo, pr, gate, headSha, tmpRoot }: PlanKey) {
  const planPath = path.resolve(repoRoot, buildCarryForwardPlanPath({ repo, pr, gate, headSha, tmpRoot: tmpRoot || "tmp" }));
  await mkdir(path.dirname(planPath), { recursive: true });
  await writeFile(planPath, `${JSON.stringify(planBody, null, 2)}\n`, "utf8");
  return planPath;
}

// The base-merge classifier (computeBaseMergeCarry) always runs git through the pinned runner and ignores the injected runGit.
// Tests stub the gate:full label read through the GitHub bridge and the size-budget read through `evaluateSize`, so no CLI test spawns gh.
export async function main(argv = process.argv.slice(2), { repoRoot = process.cwd(), runGit = runGitCommand, evaluateSize = evaluatePrSizeBudget } = {}) {
  let options: ReturnType<typeof parseResolveAngleCarryForwardCliArgs>;
  try {
    options = parseResolveAngleCarryForwardCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    if (options.tmpRoot) assertTmpRootOutsideLinkedWorktree(path.resolve(repoRoot, options.tmpRoot), repoRoot);
    // Remove any stale plan artifact for this exact (repo, pr, gate, headSha)
    // BEFORE doing any work, so EVERY invocation's outcome is authoritative and
    // a run that fails operationally (or on an integrity error) leaves NO plan
    // behind — a prior successful run's artifact must never be laundered into
    // "this resolver run succeeded". Mirrors emit-fanout-dispatch.mjs's
    // start-of-flow emit-plan removal. The success and eligibility-refusal paths
    // below re-write the artifact; every other exit leaves it absent. ENOENT is
    // fine (nothing to remove).
    await rm(
      path.resolve(repoRoot, buildCarryForwardPlanPath({
        repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp",
      })),
      { force: true },
    );
    // After the removal, so a refused filter leaves no plan at this key.
    const preflightError = preflightJqFilter(options.jq) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
    if (preflightError !== undefined) {
      process.exitCode = preflightError;
      return;
    }
    // Load the gate's CONFIGURED mandatory angles so any repo-configured
    // mandatory angle (even a CATEGORY_ANGLE_MAP-mapped one) is NEVER carried
    // forward — without this the "mandatory always re-runs" promise would only
    // cover the hardcoded ALWAYS_INCLUDE set. A config load error throws
    // config_load_failed AFTER the stale-plan removal above, so it leaves no
    // plan behind.
    const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
    const { mandatoryAngles } = resolveGateAngleContract(config, mapGateToConfigKey(options.gate));
    const rules = resolveClassifyRules(config);
    // The prior findings-log ledger is written under the MAIN worktree tmp
    //; resolve the read there too so a re-gate running inside a linked
    // worktree still finds the prior round's ledger to carry forward from
    // (a miss would hard-fail below). An explicit --tmp-root still overrides.
    const tmpRootForLog = options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot);
    const logPath = buildLogPath({
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.prevHead,
      tmpRoot: tmpRootForLog,
    });
    let log: any = null;
    try {
      log = JSON.parse(await readSealed(path.resolve(repoRoot, logPath)));
    } catch (err: any) {
      if (err && err.code === "ENOENT") {
        // A matching quarantine audit means the log was moved on purpose: record the fresh fallback
        // plan (GATE-EXEC-FINDINGS-LOG-QUARANTINE).
        if (await isQuarantinedHead({ repo: options.repo, pr: options.pr, gate: options.gate, tmpRoot: path.resolve(repoRoot, tmpRootForLog), prevHead: options.prevHead })) {
          throw Object.assign(
            new Error(`prior gate findings-log at ${logPath} was quarantined — nothing to carry forward (fail-closed)`),
            { carryForwardRefusal: true },
          );
        }
        // A retirement followed by an early stop leaves only the retained copy of a closed round (the set
        // `gate prior-heads` prints): record the fresh fallback plan, so nothing carries.
        const closed = await readClosedPriorRoundLogs({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: tmpRootForLog }, { repoRoot });
        if (closed.some((round) => round.headSha.trim().toLowerCase() === options.prevHead)) {
          throw Object.assign(
            new Error(`prior gate findings-log at ${logPath} has only a retained closed round — nothing to carry forward (fail-closed)`),
            { carryForwardRefusal: true },
          );
        }
        const tmpRootFlag = options.tmpRoot ? ` --tmp-root ${shellQuote(options.tmpRoot)}` : "";
        throw Object.assign(new Error(`prior gate findings-log not found at ${logPath} — cannot carry forward (fail-closed)`), {
          recovery: `run \`gate prior-heads\` for the new head (dev-loops-run scripts/loop/gate-prior-heads.mjs --repo ${shellQuote(options.repo)} --pr ${options.pr} --gate ${options.gate} --head-sha ${options.headSha}${tmpRootFlag}) and pass its last entry as --prev-head; with an empty list, skip the resolver`,
        });
      }
      throw err;
    }
    // FAIL-CLOSED: the log path is keyed by --prev-head, but `carriedFromHead` is
    // stamped from the log's OWN headSha and the delta is diffed from --prev-head.
    // A log whose internal head disagrees with the path it sits at would stamp a
    // provenance head that was never diffed — reject rather than reconcile.
    const recordedHead = typeof log?.headSha === "string" ? log.headSha.trim().toLowerCase() : null;
    if (recordedHead !== options.prevHead) {
      throw new Error(`prior gate findings-log at ${logPath} records headSha ${JSON.stringify(log?.headSha ?? null)}, which is not --prev-head ${options.prevHead} — cannot carry forward (fail-closed)`);
    }
    // A log written at or before the latest quarantine of this PR+gate is not a prior round
    // (GATE-EXEC-FINDINGS-LOG-QUARANTINE): refuse as an eligibility refusal, so the full fresh
    // fallback plan is recorded and nothing carries.
    const cutoff = await latestQuarantineMs({ repo: options.repo, pr: options.pr, gate: options.gate, tmpRoot: path.resolve(repoRoot, tmpRootForLog) });
    if (cutoff !== null && logWrittenMs(log, (await stat(path.resolve(repoRoot, logPath))).mtimeMs) <= cutoff) {
      throw Object.assign(
        new Error(`prior gate findings-log at ${logPath} was written at or before the latest quarantine of this PR and gate — nothing to carry forward (fail-closed)`),
        { carryForwardRefusal: true },
      );
    }
    // FAIL-CLOSED: the delta is computed against the CWD worktree HEAD, but the
    // plan is LABELED with --head-sha. A worktree checked out at a different
    // head would compute every decision against the wrong head; abort before
    // capturing the delta so no mislabeled plan is emitted.
    assertWorktreeAtHead(options.headSha, { repoRoot });
    // MAIN-RELATIVE incremental delta: files changed since the prior reviewed
    // head (prev-head..HEAD) MINUS files already on the PR's base branch at HEAD.
    // A base-move re-gate that only integrates already-merged base commits then
    // contributes NO touched surface, so every eligible angle (and Copilot
    // convergence) carries forward instead of deadlocking against the round cap.
    // The exclusion ref is the CONFIGURED base branch (workflow.baseBranch, else
    // the auto-detected default), never a hardcoded origin/main: a repo whose
    // base is e.g. release-x must exclude against origin/release-x, or a stale
    // origin/main could exclude files that still differ from the true base and
    // permit an UNSAFE carry (fail-open). resolveBaseBranch returns a bare branch
    // name, so origin/ is prepended for the remote-tracking ref.
    const mainRef = `origin/${resolveBaseBranch(config, { cwd: repoRoot })}`;
    // `reduced` is true only when the base-relative exclusion actually ran; it
    // becomes `deltaComplete` below so an EMPTY reduced delta carries (proven
    // "nothing PR-own changed") while an unreduced/unavailable delta still fails
    // closed.
    const { changedFiles, incrementalFiles, hasRename, reduced } = await captureMainRelativeChangedFilesSince({ base: options.prevHead, mainRef, repoRoot, runGit });
    // A rename anywhere in the delta forces the RENAME_ONLY-mapped angles to
    // re-run: parseChangedFiles keeps only a rename's destination path, so
    // classifying that path alone misses what the rename itself implicates.
    const alwaysRerun = [...mandatoryAngles, ...(hasRename ? RENAME_ONLY_ANGLES : [])];
    // buildCarryForwardPlan tags ONLY the genuine eligibility refusals (an
    // ineligible prior verdict, an inline prior round) with `carryForwardRefusal`; a log INTEGRITY
    // failure (corrupt/truncated/inconsistent ledger — missing provenance on a non-inline log,
    // malformed headSha, angle-less finding, findings_present with no
    // findings, duplicate angle) throws UNTAGGED and is treated like an
    // operational failure below: no marker, emitter refuses. So the catch never
    // blanket-tags — it trusts the tag the pure seam set.
    // Same-file base merge or resolved conflicts (issue 3284): when validated evidence names the files to
    // re-run, only angles meeting those files re-run; the rest carry. Any other decision keeps the delta above.
    const baseMerge = await computeBaseMergeCarry({ prevHead: options.prevHead, headSha: options.headSha, baseRef: mainRef, repoRoot });
    const partial = (baseMerge.decision === "partial_carry" || baseMerge.decision === "resolution_delta")
      && validateBaseMergeCarryEvidence(baseMerge, { expectedSourceHead: options.prevHead, expectedNewHead: options.headSha }).ok;
    // A resolution file that a PR-own commit also edited in the window needs a full PR-hunk review: the --cc hunks hide that edit.
    let resolutionScopePaths: string[] = [];
    if (partial && baseMerge.decision === "resolution_delta") {
      const own = await runGit(["log", "--first-parent", "--no-merges", "-z", "--name-only", "--format=", `${options.prevHead}..${options.headSha}`], { repoRoot });
      if (own.code !== 0) throw new Error(`git log failed while listing PR-own edits: ${own.stderr.trim() || `exit ${own.code}`}`);
      const ownEdited = new Set(own.stdout.split("\0").filter(Boolean));
      // cast (the `!` here and on `rerunPaths` below): `partial` means the evidence passed validateBaseMergeCarryEvidence.
      resolutionScopePaths = baseMerge.resolutionPaths!.filter((p) => !ownEdited.has(p));
    }
    const catalogKey = resolveGateAngleCatalogKey(options.gate);
    // The writer derives units over the angles it sees: the ones this head resolves (dispatched or carried) plus the carried ones.
    // Head angles resolve only when `reduced` (the base ref resolves and gives a reduced delta); otherwise no head angle is resolved, a prior angle that the plain prevHead..head delta does not touch still carries, an empty unreduced delta carries nothing, and the units cover the always-re-run and carried prior angles, with the writer's split refusal as the backstop.
    // The resolution takes the context builder's inputs, so a head resolved with --angles or --full-label can differ (the contract names that limit).
    // It also resolves from the configured base ref and the full diff, while the builder uses the PR base after its freshness fetch and, in a closure round, the PR-own delta; auto-chunk boundaries can then differ. Recover with --rerun-angle for each carried angle of the split base unit.
    const pool = resolveGateAngleContract(config, catalogKey).pool ?? [];
    let resolvedAngles: string[] = [];
    if (reduced) {
      const { fullLabel } = await readFullLabel({ repo: options.repo, pr: options.pr });
      resolvedAngles = (await resolveHeadAngles(config, options.gate, {
        diff: captureDiffFromBase(mainRef, { repoRoot }), fullLabel, sizeOutcome: await readSizeOutcome({ base: mainRef, repoRoot }, { evaluateSize }), checkFloors: true, seamInput: options,
      }, repoRoot)).recommendedAngles ?? [];
    }
    const fixedAngles = [...alwaysRerun, ...resolvedAngles].map(baseAngleName);
    const deriveUnits = (angles: string[]) => deriveBaseUnits(config, catalogKey, pool, angles);
    // ADR 3977: the plan stays inside the gate's contract pool, the pool the findings-log writer checks (an empty pool skips the check, as in the writer).
    const inGatePool = (angle: string) => checkFanoutAngleCoverage([{ angle }], { pool }).foreignAngles.length === 0;
    const poolPlan = planOverWriterUnits({
      priorAngles: ledgerAngleNames(log.provenance?.perAngle, pool).filter(inGatePool), fixedAngles, deriveUnits,
      buildPlan: (baseUnits) => buildCarryForwardPlan({
        log, changedFiles: partial ? baseMerge.rerunPaths! : changedFiles, incrementalFiles, alwaysRerun,
        deltaComplete: partial || reduced, rules, rerunAngles: options.rerunAngles, baseUnits, freshAngles: resolvedAngles, configuredPool: pool,
      }),
    });
    const rawPlan = { ...poolPlan, carried: poolPlan.carried.filter((c) => inGatePool(c.angle)), mustRerun: poolPlan.mustRerun.filter((m) => inGatePool(m.angle)) };
    // AC1 (ADR 0061): optional --spec-authority stamps the pinned revision
    // identity onto the plan via the ONE shared helper. Pure no-op when absent.
    // Resolved against `repoRoot` (default process.cwd()) — matching every
    // other writer's path resolution, not read cwd-relative-only.
    const specAuthorityIdentity = await readSpecAuthorityIdentity(
      options.specAuthority !== undefined ? path.resolve(repoRoot, options.specAuthority) : undefined,
      parseError,
    );
    // cast: the stamp spreads the plan it gets.
    const plan = stampOptionalSpecAuthority(rawPlan, specAuthorityIdentity) as typeof rawPlan & { specAuthority?: unknown };
    const copilotConvergence = resolveConvergenceCarryForward({ changedFiles, deltaComplete: reduced, rules });
    const result = {
      ok: true,
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      prevHead: options.prevHead,
      headSha: options.headSha,
      deltaChangedFiles: changedFiles,
      carried: plan.carried,
      mustRerun: plan.mustRerun,
      copilotConvergence,
      ...(partial ? { baseMergeCarry: baseMerge.decision, rerunPaths: baseMerge.rerunPaths } : {}),
      // AC2: the delta review of a conflict-resolution merge covers these resolution files only.
      ...(partial && baseMerge.decision === "resolution_delta" ? { resolutionDeltaPaths: resolutionScopePaths, resolutionDeltaFullPaths: baseMerge.rerunPaths!.filter((p) => !resolutionScopePaths.includes(p)), resolutionDeltaMerges: baseMerge.resolutionMerges ?? [] } : {}),
      ...(plan.specAuthority !== undefined ? { specAuthority: plan.specAuthority } : {}),
    };
    // Persist the keyed plan artifact BEFORE emitting to stdout, so the proof
    // that carry-forward ran at head B is durable on disk regardless of how the
    // stdout emit is shaped (--jq/--silent) or whether the caller captures it.
    const carryForwardPlanPath = await persistCarryForwardPlan(result, {
      repoRoot, repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot,
    });
    // Report the written absolute path so the coordinator passes it to --carry-forward-plan-file instead of rebuilding it by convention.
    process.exitCode = emitResult({ ...result, carryForwardPlanPath }, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error: any) {
    const message = error instanceof Error ? error.message : String(error);
    // FAIL-CLOSED full-fallback: record a marker ONLY for a genuine carry-forward
    // ELIGIBILITY refusal (tagged above). The resolver consulted carry-forward and
    // decided nothing carries — a full re-dispatch, which is safe — so the emitter's
    // re-gate guard proceeds instead of deadlocking against a missing plan. An
    // OPERATIONAL failure (missing/mismatched prior log, wrong worktree, git error,
    // spec-authority/IO) is NOT a decision that carry-forward ran, so it leaves NO
    // marker and the emitter keeps refusing (a wrong --prev-head that resolves no
    // log must never be laundered into "resolver ran"). Best-effort persist; never
    // masks the original refusal.
    if (error instanceof Error && (error as any).carryForwardRefusal === true) {
      try {
        await persistCarryForwardPlan({
          ok: false, fallback: true, reason: message,
          repo: options.repo, pr: options.pr, gate: options.gate,
          prevHead: options.prevHead, headSha: options.headSha,
          carried: [], mustRerun: [],
        }, { repoRoot, repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot });
      } catch {
        // Best-effort only — the original refusal below is authoritative.
      }
    }
    // The shared formatter drops the typed code; keep it for the unknown-angle refusal (GATE-EXEC-RERUN-ANGLE).
    const rendered = error instanceof Error && (error as any).code === "unknown_rerun_angle"
      ? JSON.stringify({ ...JSON.parse(formatCliError(error)), code: (error as any).code })
      : formatCliError(error);
    process.stderr.write(`${rendered}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseResolveAngleCarryForwardCliArgs(process.argv.slice(2)).help);
  await main();
}
