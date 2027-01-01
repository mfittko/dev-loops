#!/usr/bin/env node
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { isWithinDirectory } from "../lib/checkpoint-sentinel.mts";
import { requireAbsolutePlanFilePath, validateCarryForwardPlanShape, validateZeroUnitCarryProof, verifyCarryForwardPlanIdentity } from "./_carried-angles.mts";
import { angleReviewSurface } from "@dev-loops/core/loop/gate-carry-forward";
import { VERIFIED_ITEMS_ANGLES, baseAngleName } from "@dev-loops/core/loop/gate-fanin";
import { gatePolicyKey } from "@dev-loops/core/loop/gates";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { parseCliTokens, runChild as defaultRunChild, shellQuote } from "../_cli-primitives.mts";
import { fileURLToPath } from "node:url";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mts";
import { gateScopePrefix, LIFECYCLE_GATES, normalizeGate } from "./_gate-names.mts";
import { HEAD_SHA_RE, VALID_SCOPE_RE, dispatchPromptLayoutRecordPath } from "./record-dispatch-prompt-layout.mts";
import { REVIEWER_WORK_ORDER_MAX_BYTES, WorkOrderRefusal, materializationHash, publishExecution, renderTemplatePullRead, unitDelivery, workOrderDigest } from "./_work-order-protocol.mts";
import { assertContextReads, assertPinnedKeys, pinRoleTemplate } from "./_role-template.mts";
import { buildCarryForwardPlanPath, buildGateContextPath, buildGateEmitPlanPath, buildGateReviewsDir, mapGateToConfigKey } from "./_gate-artifact-paths.mts";
import { readCompletedAnglesForHead, readsPrBody, renderRequiredReadLine } from "./_gate-context-reader.mts";
import { isBodyOnlyRerun, listPriorFindingsLogHeads, readClosedPriorRoundLogs } from "./_gate-rounds.mts";
import { classifyFile, parseDiffFileBlocks } from "@dev-loops/core/analysis/diff-analyzer";
import { isQuarantinedHead, latestQuarantineMs } from "./_gate-quarantine-cutoff.mts";
import { mtimeOf, retireStaleRound } from "./_stale-round-retirement.mts";
import { resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { composeAndRecordReviewerPrompt } from "./compose-reviewer-prompt.mts";
import { loadDevLoopConfigStrict, resolveClassifyRules, resolveGateConfig } from "@dev-loops/core/config";
import { resolveReviewerRole } from "@dev-loops/core/config/role-routing";
import { resolveFanoutEffectiveConcurrency, resolveFanoutSequential, resolveGateAngleContract } from "@dev-loops/core/loop/gate-dispatch-policy";
import { PROHIBITED_REVIEWER_OPERATIONS, REVIEWER_UNIT_BUDGET, REVIEWER_UNIT_MAX_ANGLES, computeReviewerUnitBudget, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { preFanoutCiObservation } from "../loop/_coordinator-handback.mts";
import { OperatorFocusRefusal, closedFingerprints, operatorFocusDigestEntry, readOperatorFocusFile, renderOperatorFocusSection } from "../loop/_operator-focus.mts";
import { configuredFanoutGroupNames, dispatchUnitScope, expandDispatchUnits, normalizeUnitAngles, sanitizeScopeSegment } from "./_dispatch-units.mts";

const USAGE = `Usage: emit-fanout-dispatch.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> [--pending [--retry-pending] [--retry-crashed <unit>]...] [--operator-focus-file <path>] [--ci-file <path>] [--tmp-root <path>] [--help]
The SANCTIONED one-shot gate fan-out dispatch step: given a gate +
head whose write-gate-context.mjs bundle is already on disk, it reads the resolved
fan-out plan (the artifact's fanout.groups / fanout.pendingGroups, resolveFanoutGroups
output, packed by write-gate-context.mjs when the round would otherwise need a
second wave) and, for each dispatch unit, composes a ready-to-dispatch
reviewer prompt via compose-reviewer-prompt.mjs's atomic composer. It is the ONE
place the gate-context bundle is turned into per-unit reviewer prompts, so a
coordinator never re-derives persona/prompt composition and never spelunks
print-gates.mjs.

Dispatch-unit rule: EVERY multi-angle resolveFanoutGroups unit — a CONFIGURED
gates.fanout.groups group OR an auto-chunked leftover \`group:...\` bundle —
shares one reviewer, and never more than the round's recorded unit bound (fanout.unitBound; REVIEWER_UNIT_MAX_ANGLES (${REVIEWER_UNIT_MAX_ANGLES}) when absent) angles
per reviewer. A multi-angle unit LARGER than that cap deterministically splits
into ordered sub-units of at most that bound (\`<name>-part1\`, \`<name>-part2\`, ...) — angle
order preserved, nothing dropped/duplicated/merged. Only a genuine SINGLE-angle
unit gets its own distinct singleton reviewer. This matches ADR 0048's
grouped-dispatch-default: resolveFanoutGroups draws no dispatch-relevant
distinction between a configured group and an auto-chunk bundle, so this step
no longer does either. A multi-angle unit's (or split sub-unit's) reviewer
records a non-null provenance \`group\` — the resolved unit's own name; each
sub-unit's angles stay members of the SAME resolved unit, so the merge guard
(fanoutReviewerPairingError, the fail-closed authority for this) still pairs
them honestly whether the unit is configured or auto-chunked. A singleton
from an unsplit single-angle resolved unit records no group; a one-angle split
tail retains its original unit's group. A unit write-gate-context.mjs packed
from whole base units (GATE-EXEC-FANOUT-CAPACITY) is emitted under its packed
name, which determines its dispatch scope. A one-angle packed bin dispatches
as a singleton with \`group: null\`; only multi-angle packed bins record the
packed name as provenance \`group\`. write-gate-findings-log.mjs records that
membership so the guard honors the dispatched reviewer allocation.

Each emitted prompt is a bounded reviewer work order (reference seeding): the
invariant prefix with its \`## Required reads\` manifest, the volatile tail, and
a per-unit angle-naming suffix that names each angle; each angle's persona and
prompt is its keyed \`angle:<name>\` section of the pinned review template,
resolved via resolveReviewerRole against the merged .devloops and shipped defaults.
Bulk evidence (linked-issue bodies, diff, validation) stays in the referenced files, and the PR body is a separate pr-body read;
the reviewer reads them in full itself.

Run write-gate-context.mjs FIRST (it writes the briefing prefix, evidence file,
volatile tail, and the fanout dispatch plan this reads). Then dispatch ONE
fresh-context \`review\` subagent per emitted unit whose task is that unit's
compact \`dispatchPrompt\` (the reviewer pulls its work order itself through
pull-work-order.mjs; never paste the promptPath bytes). Each unit's work order pins the
reviewer role template, stored under <tmp-root>/role-templates/, and names the bound
template pull as its first required read (ADR 2482); fan-in accepts a unit only with its
template receipt too. Record each unit's \`group\` on Phase 3's provenance (null for a singleton,
including a one-angle packed bin; the original resolved unit's name for a
shared unit or any split sub-unit).

Required:
  --repo <owner/name>        Same vocabulary as write-gate-context.mjs.
  --pr <number>               Same vocabulary as write-gate-context.mjs.
  --gate <draft_gate|pre_approval_gate|review>
                               Same vocabulary as write-gate-context.mjs.
  --head-sha <sha>            The FULL 40- or 64-char reviewed head SHA.
Optional:
  --pending                    Emit only fanout.pendingGroups (the resumable
                               shortfall subset a budget-limited round still owes)
                               instead of the full fanout.groups. Falls back to
                               fanout.groups only when pendingGroups is ABSENT (an
                               older artifact); a PRESENT-but-empty pendingGroups
                               requires every resolved angle to be carried with
                               --carry-forward-plan-file
                               proof, or refuses zero units.
                               The persisted plan also keeps the completed prior
                               units marked "resumed": true, so its count can
                               exceed the stdout count. Only the stdout "units"
                               are dispatched, and --expected-dispatch-units
                               takes the stdout count.
                               A unit is dropped and stays in the plan as resumed only when
                               every angle has a terminal artifact newer than the gate-context
                               file AND the unit's entry in the prior keyed plan passes the join
                               check (verifyPullReceipt and verifyPulledResult: a matching pull
                               receipt and a post-pull result per angle), and each artifact carries
                               that entry's executionIdentity stamp (a blocked one needs none). A unit with no prior
                               plan entry, no matching receipt or no post-pull result stays
                               pending. An artifact that validateAngleResult rejects or
                               that declares carriedFromHead does not count as finished,
                               so its unit stays pending.
                               An acceptance-criteria or pr-checklist artifact whose
                               verifiedItems entry is outside the context's verifiedItemLabels
                               does not count as finished, so its unit stays pending. When every pending unit is dropped the
                               run refuses and its recovery names consolidate-fanin.mjs.
  --retry-crashed <unit>       Repeatable, only with --pending. <unit> is the "name" field of an emitted
                               stdout unit. The unit's
                               agent ended without result artifacts: its work order also passes
                               --same-head-retry to the sentinel check, so its stale sentinel is replaced.
                               A plain --pending keeps a running unit's sentinel refusal. A name that
                               matches no emitted unit, or more than one, refuses with a recovery.
  --retry-pending              Only with --pending. Emits the same stdout units as --pending and
                               retries every one of them, exactly as if each unit name were passed
                               to --retry-crashed. Used by the one replacement pass after a refused
                               fan-in, only after the join has ended every dispatched unit.
                               Combined with --retry-crashed, the named units must still be
                               emitted units.
  --carry-forward-plan-file <absolute path>  Resolver output (or its carried array), read from a
                               file (the keyed <gate>-<headSha>.carry-forward-plan.json).
                               Required for a zero-unit pending round; persisted with the
                               keyed plan for fan-in and provenance verification. Keeps
                               finding text off the command line.
  --operator-focus-file <path> A JSON file { round?: string, items?: [...] }. Its round is rendered as a bounded, sanitized
                               "Operator focus" section in every unit's prompt and pinned by the
                               unit work-order digest (GATE-EXEC-OPERATOR-FOCUS). Deferred and rejected items select
                               the body-only rerun after a PR-body edit (GATE-EXEC-BODY-ONLY-RERUN).
  --ci-file <path>             The CI wait result JSON the coordinator read immediately before this fan-out (GATE-EXEC-GATE-COORDINATOR).
                               Optional for --gate draft_gate: without it the emitter reads current-head CI itself
                               (wait-pr-checks.mjs --timeout 0, parsed at any exit code) unless gates.draft.requireCi is false.
                               A read that times out or prints no JSON counts as CI "unknown" and refuses; its "recovery" names the
                               wait-pr-checks.mjs command and this flag. --gate pre_approval_gate reads no CI without --ci-file.
                               CI that is not settled green (ciStatus "success") at --head-sha refuses with { ok: false,
                               refusal: "ci_not_green", observation: "ci_not_green", nextAction: "wait_for_ci"|"fix_ci_failure",
                               ciStatus, error, recovery } and emits no units. A missing, unreadable or non-JSON file is a
                               usage error (exit 2) that names the path, and an empty value is one too.
  --tmp-root <path>            The tmp/ directory the round's gate-context
                               artifacts live under (default: process.cwd()/tmp;
                               must match the write-gate-context.mjs call).
Output (stdout, JSON):
  { "ok": true, "gate": "...", "headSha": "...", "repo": "...", "pr": <n>,
    "pending": <true|false>, "roundId": "...", "count": <n>, "maxConcurrent": <n>, "unitBound": <n>, "units": [ { "name": "...", "scope": "...", "angles": ["..."], "group": <name|null>,
      "budget": { "maxToolCalls": <n>, "maxModelTurns": <n>, "maxAngles": <n> }, "budgetBasis": { "scope": "none|docs-only|full", "files": <n>, "changedLines": <n> }, "promptPath": "...",
      "workOrderRef", "workOrderDigest", "materializationHash", "executionIdentity", "dispatchPrompt",
      "promptBytes": <n>, "sectionBytes": { "prefix": <n>, "volatile": <n>, "suffix": <n> },
      "workOrder": { "role", "target", "operation", "roundIdentity", "headSha", "configSha256", "assignedAngles",
        "requiredReads", "outputRefs", "executionRules" } } ] }
  "preApprovalVerificationId" is present on a scoped draft verification emission.
  "bodyOnlyRerun": true is present only when the emission is a body-only rerun (GATE-EXEC-BODY-ONLY-RERUN);
  --operator-focus-file supplies the deferred and rejected items the rerun leaves out of a mixed act list.
  "unitBound" is present only when the round's recorded bound (fanout.unitBound)
  differs from 5; its absence means 5. "budget.maxAngles" carries the round's
  resolved unit bound.
  "retiredRound" ({ "retirementDir", "retired", "sentinels", "dispatchPromptRecords",
  "findingsDirRetired" }) is present only when a full emission retired a stale round at
  this head; a --pending emission never retires, so it omits the key. A refusal (exit 1, stdout) or
  failure (exit 2, stderr) after that retirement carries the same "retiredRound" key. A full emission
  refuses (exit 1, with a "recovery") when a reviewer sentinel at this head has no findings artifact newer
  than it, because that reviewer may still be running: resume with --pending instead of re-emitting.
  Wave the EMITTED units at most \`maxConcurrent\` at a time (1 when
  gates.fanout.sequential is set). Do NOT use the artifact's fanout.wavePlan to
  bound this step: that plan is computed over the UNSPLIT resolveFanoutGroups
  units and no longer matches this step's split unit set.
  A fail-closed refusal (exit 1) emits { "ok": false, "error": "...", "recovery"?: "..." } on STDOUT
  (via the shared jq-output emitter); a usage/parse error (exit 2) emits
  { "ok": false, "error": "...", "recovery"?: "...", "hint"?: "run with --help for usage" } on STDERR.
  On success this step ALSO persists its emitted round plan to the keyed
  <gate>-<headSha>.emit-plan.json sibling of the gate-context bundle
  (buildGateEmitPlanPath, GATE-EXEC-FANOUT-DISPATCH-EMIT) — body = the emitter's
  own result object — so a consumer reads THAT keyed path and never hand-rolls
  a fixed-path stdout capture that concurrent gates would clobber; the keyed
  plan is REMOVED once the earlier required-flag checks (--repo, --pr, --gate,
  --head-sha), the --tmp-root, --retry-crashed, --retry-pending and
  --operator-focus-file value checks, and the --jq syntax preflight all pass,
  so a run that fails one of THOSE checks leaves an earlier successful run's
  plan untouched; every later refusal or error — including the strict flag
  parse and an empty --ci-file value — leaves NO plan file on disk even when
  an earlier successful run at the same key wrote one, with three exceptions:
  a --pending run whose .prior sidecar write fails refuses before the rm, so
  the keyed plan stays; a --pending run whose every pending unit already
  finished at this head writes the prior plan back before it refuses; and
  a full emission refused by round retirement (a
  reviewer may still be running, or the round has a posted verdict) writes
  the removed plan back; a failed persist exits 2 (a persist failure is an
  IO failure, not a plan-semantics refusal).
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Emitted one composed prompt per resolved dispatch unit
  1  Refused: the gate-context artifact is missing (run write-gate-context.mjs
     first), carries no fanout dispatch plan, has a present-but-non-array
     pendingGroups under --pending, resolves zero units, a unit carries no
     angles, a dispatch unit's name sanitizes to an invalid scope, two units
     derive a colliding scope, a unit's invariant-prefix record is missing /
     suffix could not be composed, an angle has no resolvable prompt, or a
     composed work order exceeds REVIEWER_WORK_ORDER_MAX_BYTES (30 KB) or
     carries an inline "diff --git" line, the CI result (the --ci-file, or on
     draft_gate the emitter's own read) is not settled green at
     --head-sha (ci_not_green), a full emission finds a posted verdict
     (a findings log) at the head and refuses to retire that round
     (the "recovery" field names the operator step), or a reviewer sentinel at the
     head has no newer valid findings artifact for its unit and the full emission
     refuses to retire a round whose reviewer may still run (resume with
     --pending; the "recovery" field names the step), or a --retry-crashed
     name matches no emitted unit or more than one
  2  Usage or internal error (bad --repo/--pr/--gate/--head-sha shape, an empty,
     missing, unreadable or non-JSON --ci-file, filesystem error, or invalid
     --jq filter)`.trim();

const parseError = buildParseError(USAGE);
const waitPrChecksPath = fileURLToPath(new URL("./wait-pr-checks.mts", import.meta.url));
// One immediate check (--timeout 0) makes a few GitHub reads; a slower child is an unreadable result.
const CI_READ_TIMEOUT_MS = 60_000;

/**
 * Hard ceiling (bytes) for one emitted reviewer work order: prefix + volatile
 * tail + angle suffix. Bulk evidence is referenced through requiredReads, so a
 * prompt over this ceiling means evidence leaked inline; the emitter refuses it.
 */
export { REVIEWER_WORK_ORDER_MAX_BYTES };

/**
 * The unit context of a dispatch unit (ADR 2482): it NAMES the unit's angle(s), states the unit's own emitted `scope` (from
 * dispatchUnitScope) and computed budget, any unit-scoped required read (a scoped evidence variant), the resolution scope of a
 * base-merge round. The procedure, the bounded reviewer contract, the worker rules and each angle's resolved persona and
 * focus prompt (the keyed `angle:<name>` sections, resolved by the emitter via resolveReviewerRole) live in the review role template.
 * Pure: generates no new unit/scope names. The caller MUST pass a scope already validated against VALID_SCOPE_RE, so this
 * function does not re-validate the scope shape, but it DOES fail closed if `scope` is missing entirely (not a non-empty
 * string): omitting it would otherwise render the literal string `undefined` into the unit context.
 * @param {{ name: string, angles: string[] }} unit
 * @param {string} scope this unit's emitted dispatchUnitScope value, already
 *   validated against VALID_SCOPE_RE by the caller
 * @param {{ kind: string, path: string, sha256?: string, bytes?: number, required: boolean }[]} [unitReads]
 *   unit-scoped required reads, rendered worktree-absolute from the cwd
 * @param {{ maxModelTurns: number, maxToolCalls: number }} [budget] this unit's
 *   computed budget (computeReviewerUnitBudget); the floor when absent
 * @param {boolean} [sameHeadRetry] true for a unit named by `--pending --retry-crashed <unit>`: the unit also passes `--same-head-retry` to the sentinel check
 * @param {string} [executionIdentity] the unit's execution identity, which the reviewer stamps on each angle artifact
 * @returns {string}
 */
export function buildAngleNamingSuffix(unit: PlanUnit | null | undefined, scope: string, unitReads: any[] = [], budget: { maxModelTurns: number; maxToolCalls: number } = REVIEWER_UNIT_BUDGET, operatorFocus: Parameters<typeof renderOperatorFocusSection>[0] = null, unitBound = REVIEWER_UNIT_MAX_ANGLES, resolutionPaths: string[] = [], resolutionMerges: string[] = [], fullReviewPaths: string[] = [], sameHeadRetry = false, templatePullRead = "", executionIdentity: string | null = null) {
  if (typeof scope !== "string" || scope.length === 0) {
    throw new TypeError(`buildAngleNamingSuffix requires a non-empty scope string, got ${JSON.stringify(scope)}`);
  }
  const angles = Array.isArray(unit?.angles) ? unit.angles : [];
  const list = angles.join(", ");
  const single = angles.length === 1;
  const header = single
    ? `## Your review angle: ${list}`
    : `## Your review angles (dispatch unit "${unit?.name}"): ${list}`;
  // resolution_delta (issue 3284): the merge hand-resolved these files, so the unit reviews their resolution hunks, not the whole diff of the carried surface.
  const jsonList = (items: string[]) => items.map((item) => JSON.stringify(item)).join(", ");
  const unitContext = [
    "## Unit context",
    `Dispatch scope: \`${scope}\``,
    `Budget: ${budget.maxModelTurns} model turns, ${budget.maxToolCalls} tool calls`,
    ...(unitBound !== REVIEWER_UNIT_MAX_ANGLES ? [`Unit bound: ${unitBound}`] : []),
    ...(sameHeadRetry ? ["Same-head retry: yes"] : []),
    ...(executionIdentity ? [`Execution identity: \`${executionIdentity}\`. Stamp \`"executionIdentity": "${executionIdentity}"\` on every angle findings artifact you write, next to \`headSha\`; fan-in refuses an artifact without it.`] : []),
    ...(resolutionPaths.length > 0 ? [`Resolution files: ${jsonList(resolutionPaths)}`, ...(resolutionMerges.length > 0 ? [`Resolution merges: ${resolutionMerges.join(", ")}`] : []), ...(fullReviewPaths.length > 0 ? [`Full-review files: ${jsonList(fullReviewPaths)}`] : [])] : []),
    ...(unitReads.length > 0 ? ["Unit required read:", ...unitReads.map((read) => renderRequiredReadLine(read, process.cwd()))] : []),
  ].join("\n");
  return `${templatePullRead}${header}\n\n${unitContext}\n\n${renderOperatorFocusSection(operatorFocus)}`.trimEnd() + "\n";
}

/** The template section keys a dispatch unit's context names (ADR 2482): each optional section of the review template prints only for a unit that needs it. */
export function unitTemplateKeys({ angles = [], unitReads = [], resolutionPaths = [], sameHeadRetry = false }: { angles?: string[]; unitReads?: unknown[]; resolutionPaths?: string[]; sameHeadRetry?: boolean }) {
  return [
    ...angles.map((angle) => `angle:${angle}`),
    ...(sameHeadRetry ? ["same-head-retry"] : []),
    ...(unitReads.length > 0 ? ["unit-read"] : []),
    ...(resolutionPaths.length > 0 ? ["resolution-scope"] : []),
    ...(angles.some((angle) => VERIFIED_ITEMS_ANGLES.has(baseAngleName(String(angle).trim()))) ? ["verified-items"] : []),
  ];
}

/**
 * The unit-scoped required read: when every angle of the unit declares the
 * same non-"full" scope and the context builder recorded that scope's
 * `scoped-evidence` entry in `artifact.requiredReads`, the unit reads that
 * variant in full INSTEAD of the shared evidence. The entry is copied (with
 * `required: true`), never re-hashed, so the sentinel verifies the same
 * sha256 the builder recorded. A unit with mixed or full scopes gets none.
 * @returns {{ kind: string, scope: string, path: string, sha256: string, bytes: number, required: true }[]}
 */
function resolveUnitScopedReads(artifact: any, angles: string[]) {
  const scopes = new Set(angles.map((angle) => artifact?.angleScopes?.[angle] ?? "full"));
  const [scope] = scopes;
  if (scopes.size !== 1 || scope === "full" || !Array.isArray(artifact?.requiredReads)) return [];
  const entry = artifact.requiredReads.find((read: any) => read?.kind === "scoped-evidence" && read.scope === scope);
  return entry ? [{ ...entry, required: true }] : [];
}

/**
 * The size basis of one unit's budget: the file blocks and added plus deleted
 * lines of the filtered diff the unit reads. A unit whose angles all declare
 * the `docs-only` scope counts only doc-file blocks, plus unparsed-path blocks,
 * because the docs-only briefing tells the reviewer to check those too. No diff
 * means the floor.
 * @param {ReturnType<typeof parseDiffFileBlocks>|null} diffBlocks the parsed filtered diff, or null when none
 * @param {import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules|null} [rules] repository `classify` rules
 * @returns {{ scope: "none"|"docs-only"|"full", files: number, changedLines: number }}
 */
export function unitBudgetBasis(artifact: any, angles: string[], diffBlocks: ReturnType<typeof parseDiffFileBlocks> | null, rules: import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules | null = null) {
  if (diffBlocks === null) return { scope: "none", files: 0, changedLines: 0 };
  const docsOnly = angles.every((angle) => artifact?.angleScopes?.[angle] === "docs-only");
  const blocks = docsOnly ? diffBlocks.filter((block) => block.path === null || classifyFile(block.path, rules) === "docs") : diffBlocks;
  let changedLines = 0;
  for (const block of blocks) {
    for (const hunk of block.hunks) {
      // The first hunk line is its `@@` header; body lines carry the +/- marker.
      for (const line of hunk.split("\n").slice(1)) {
        if (line.startsWith("+") || line.startsWith("-")) changedLines += 1;
      }
    }
  }
  return { scope: docsOnly ? "docs-only" : "full", files: blocks.length, changedLines };
}

const FLAG_OPTIONS = {
  help: { type: "boolean", short: "h", inline: "refuse" },
  repo: { type: "string" },
  pr: { type: "string" },
  gate: { type: "string" },
  "head-sha": { type: "string" },
  pending: { type: "boolean" },
  "retry-crashed": { type: "string" },
  "retry-pending": { type: "boolean" },
  "operator-focus-file": { type: "string" },
  "ci-file": { type: "string" },
  "tmp-root": { type: "string" },
  "carry-forward-plan-file": { type: "string" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
} as const;

/** A unit of the fanout plan or of an emit plan; a prior plan entry is read from disk, so its guards stay at the use. */
type PlanUnit = {
  name?: string; scope?: string; angles?: string[]; group?: string | null; outputRefs?: string[];
  workOrder?: { outputRefs?: string[]; assignedAngles?: string[] };
  workOrderRef?: string; workOrderDigest?: string; executionIdentity?: string;
};

/**
 * The units a --pending emission dispatches, from the facts the caller read, and the delivered part of each partly delivered
 * prior entry by scope. `delivered` holds the delivered angles of each prior entry.
 */
function pendingUnits({ gate, pendingGroups, priorEntries, liveCompleted, terminalNow, delivered, carried }: {
  gate: string; pendingGroups: PlanUnit[]; priorEntries: PlanUnit[]; liveCompleted: Set<string>; terminalNow: Set<string>;
  delivered: Map<PlanUnit, string[]>; carried: Set<string>;
}) {
  const anglesOf = (unit: PlanUnit): string[] => normalizeUnitAngles(unit);
  const units = pendingGroups.filter((unit) => {
    const unitAngles = anglesOf(unit);
    const entries = priorEntries.filter((entry) => Array.isArray(entry.angles) && entry.angles.some((angle) => unitAngles.includes(angle)));
    const finished = unitAngles.length > 0 && unitAngles.every((angle) => liveCompleted.has(angle))
      && unitAngles.every((angle) => entries.some((entry) => entry.angles?.includes(angle)))
      && entries.every((entry) => delivered.get(entry)?.length === anglesOf(entry).length);
    return !finished;
  });
  // A prior entry whose delivery check fails stays pending even when the context no longer lists it (a same-head rebuild or a full emission
  // leaves a receipt-less or blocked terminal unit out of pendingGroups). An angle of it is delivered only with a clean or findings artifact at the head now
  // (a blocked artifact is no delivery) and a passing delivery check. It bypasses the drop rule above, since its check already failed; carried angles are not its to rerun.
  const deliveredPrior = new Map<string, PlanUnit & { resumed: true }>();
  const pendingScopes = new Set<string>(pendingGroups.map((unit) => dispatchUnitScope(gate, unit)));
  // An angle a kept pendingGroups unit holds, or one delivered at the head, is not re-added: each undelivered angle is emitted once.
  const heldAngles = new Set(units.flatMap(anglesOf));
  for (const entry of priorEntries) {
    if (typeof entry.name !== "string" || typeof entry.scope !== "string" || pendingScopes.has(entry.scope)) continue;
    const refs = entry.workOrder?.outputRefs ?? entry.outputRefs;
    const entryAngles = anglesOf(entry);
    const entryDelivered = new Set(delivered.get(entry));
    const angles: string[] = [];
    const doneIndexes: number[] = [];
    for (const [index, angle] of entryAngles.entries()) {
      if (carried.has(angle.toLowerCase()) || heldAngles.has(angle)) continue;
      if (entryDelivered.has(angle) && terminalNow.has(angle)) doneIndexes.push(index);
      else angles.push(angle);
    }
    // The delivered angles stay in the persisted plan as a resumed unit, so fan-in still checks their receipt (see mergePriorUnits).
    if (doneIndexes.length > 0) {
      // A delivered angle implies one result ref per angle.
      const pick = (list: string[]) => doneIndexes.map((index) => list[index]!);
      const assigned = entry.workOrder?.assignedAngles;
      // The group of a one-angle unit is normalized once over the persisted plan (mergePriorUnits).
      const trimmedWorkOrder = entry.workOrder?.outputRefs
        ? { workOrder: { ...entry.workOrder, outputRefs: pick(refs!), ...(Array.isArray(assigned) && assigned.length === entryAngles.length ? { assignedAngles: pick(assigned) } : {}) } }
        : { outputRefs: pick(refs!) };
      deliveredPrior.set(entry.scope, { ...entry, angles: pick(entryAngles), ...trimmedWorkOrder, resumed: true });
    }
    if (angles.length === 0) continue;
    pendingScopes.add(entry.scope);
    // The resumed unit above keeps entry.scope, so a re-added remainder gets its own name and scope.
    // expandDispatchUnits renames a one-angle non-packed unit to its angle, so `<name>-rest` is printed only for a multi-angle remainder; a packed unit keeps its packed name and group scope.
    units.push({ name: doneIndexes.length > 0 ? `${entry.name}-rest` : entry.name, angles, group: entry.group ?? null });
    for (const angle of angles) heldAngles.add(angle);
  }
  return { units, deliveredPrior };
}

/** The units the keyed emit plan persists: the prior plan's finished units merged with the units emitted now. */
function mergePriorUnits({ gate, headSha, priorPlan, emitted, completedAngles, bodyOnlyRetired, deliveredPrior, unitBound }: {
  gate: string; headSha: string; priorPlan: { gate?: string; headSha?: string; units?: unknown } | null;
  emitted: (PlanUnit & { scope: string; angles: string[] })[]; completedAngles: Set<string>; bodyOnlyRetired: string[] | null;
  deliveredPrior: Map<string, PlanUnit>; unitBound: number;
}) {
  const priorUnits: PlanUnit[] = priorPlan?.gate === gate && priorPlan.headSha === headSha && Array.isArray(priorPlan.units) ? priorPlan.units.filter((unit) => unit !== null && typeof unit === "object") : [];
  const emittedAngles = new Set(emitted.flatMap((unit) => unit.angles));
  // `unit.scope!` here and below: a prior plan entry comes from disk, and one with no scope matches no entry in a lookup.
  const isResumed = (unit: PlanUnit) => Array.isArray(unit.angles) && unit.angles.length > 0
    && unit.angles.every((angle) => (completedAngles.has(angle) || (bodyOnlyRetired !== null && !bodyOnlyRetired.includes(unit.scope!))) && !emittedAngles.has(angle));
  // The prior unit order stays: the findings-log sibling check needs split-group parts adjacent and in order.
  const emittedByScope = new Map<string | undefined, PlanUnit>(emitted.map((unit) => [unit.scope, unit]));
  const mergedUnits: PlanUnit[] = priorUnits.flatMap((unit) => (isResumed(unit) ? [{ ...unit, resumed: true }] : emittedByScope.has(unit.scope) ? [emittedByScope.get(unit.scope)!] : deliveredPrior.has(unit.scope!) ? [deliveredPrior.get(unit.scope!)!] : []));
  const placed = new Set(mergedUnits.map((unit) => unit.scope));
  // A one-angle unit keeps its group only as the tail of a full-cap same-group unit (the validTail rule of gate-fanin.mts and the ledger writer); a trimmed or re-added unit can lose that predecessor.
  // `angles!`: every merged unit is a resumed unit with checked angles, an emitted unit or a delivered prior unit, which all have angles.
  return [...mergedUnits, ...emitted.filter((unit) => !placed.has(unit.scope))].map((unit, index, all) => {
    const prev = all[index - 1];
    const validTail = prev?.angles!.length === unitBound && prev.group === unit.group;
    return unit.angles!.length === 1 && typeof unit.group === "string" && !validTail ? { ...unit, group: null } : unit;
  });
}

export async function main(argv = process.argv.slice(2), { tmpRootDefault = path.join(process.cwd(), "tmp"), ledgerTmpRootDefault = resolveGateArtifactTmpRoot(process.cwd()), persistPlan = writeFile, roundId: injectedRoundId, runChild = defaultRunChild }: { tmpRootDefault?: string; ledgerTmpRootDefault?: string; persistPlan?: typeof writeFile; roundId?: string; runChild?: typeof defaultRunChild } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Lenient read first: a strict-parse refusal must still remove the stale keyed emit plan, so the strict parse runs after that removal.
  const lenientParsed = parseArgs({ args: argv, options: FLAG_OPTIONS, allowPositionals: true, strict: false, tokens: true });
  const lenient = lenientParsed.values;
  // A grouped -hs passes the literal check above; print the usage before any filesystem step.
  if (lenient.help === true) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const optionTokens = lenientParsed.tokens.filter((token) => token.kind === "option");
  // A flag-like next token is not a value: it maps to "" so the empty-value refusals fire before any filesystem step.
  const flagValue = (name: keyof typeof FLAG_OPTIONS) => (lenient[name] === undefined ? null : typeof lenient[name] === "string" && !lenient[name].startsWith("-") ? lenient[name] : "");
  const repo = flagValue("repo");
  if (repo === null || repo === "") {
    process.stderr.write(`${formatCliError(parseError("--repo is required and must be non-empty (owner/name)."))}\n`);
    return 2;
  }
  const pr = flagValue("pr");
  if (pr === null || pr === "") {
    process.stderr.write(`${formatCliError(parseError("--pr is required and must be non-empty."))}\n`);
    return 2;
  }
  const gateArg = flagValue("gate");
  const gate = gateArg === null || gateArg === "" ? null : normalizeGate(gateArg);
  if (!gate) {
    process.stderr.write(`${formatCliError(parseError(`--gate is required and must be one of: draft_gate, pre_approval_gate, review${gateArg ? ` (got ${JSON.stringify(gateArg)})` : ""}.`))}\n`);
    return 2;
  }
  const headShaArg = flagValue("head-sha");
  if (headShaArg === null || headShaArg === "" || !HEAD_SHA_RE.test(headShaArg)) {
    process.stderr.write(`${formatCliError(parseError(`--head-sha is required and must be the FULL 40- or 64-character hex head SHA${headShaArg ? ` (got ${JSON.stringify(headShaArg)})` : ""}.`))}\n`);
    return 2;
  }
  const headSha = headShaArg.toLowerCase();
  const tmpRootArg = flagValue("tmp-root");
  if (tmpRootArg === "") {
    process.stderr.write(`${formatCliError(parseError("Invalid --tmp-root value: must be non-empty."))}\n`);
    return 2;
  }
  const tmpRoot = tmpRootArg ?? tmpRootDefault;
  // The findings-log LEDGER lives under the MAIN worktree tmp, while the
  // gate-context / emit-plan / carry-forward-plan artifacts stay worktree-local
  // (reviewers are directed into the worktree). Re-gate detection scans the
  // ledger dir, so it must look at the main-worktree location or it would miss a
  // prior round's centralized ledger and wrongly treat a re-gate as a first
  // round (bypassing the carry-forward guard). An explicit --tmp-root pins both.
  // ledgerTmpRootDefault is a separate injectable seam (default: main-worktree
  // tmp) so an in-process caller keeps the ledger scan hermetic instead of it
  // reading the real process cwd's checkout.
  const ledgerTmpRoot = tmpRootArg ?? ledgerTmpRootDefault;
  const pendingOnly = optionTokens.some((token) => token.name === "pending");
  const retryCrashed = new Set(optionTokens.filter((token) => token.name === "retry-crashed").map((token) => (typeof token.value === "string" ? token.value : "")));
  if (retryCrashed.has("") || [...retryCrashed].some((name) => name.startsWith("-"))) {
    process.stderr.write(`${formatCliError(parseError("--retry-crashed requires a unit name."))}\n`);
    return 2;
  }
  if (retryCrashed.size > 0 && !pendingOnly) {
    process.stderr.write(`${formatCliError(Object.assign(parseError("--retry-crashed applies only to a --pending emission."), { recovery: "re-run with --pending --retry-crashed <unit name> for each unit whose agent ended without result artifacts" }))}\n`);
    return 2;
  }
  const retryPending = optionTokens.some((token) => token.name === "retry-pending");
  if (retryPending && !pendingOnly) {
    process.stderr.write(`${formatCliError(Object.assign(parseError("--retry-pending applies only to a --pending emission."), { recovery: "re-run with --pending --retry-pending to retry every pending unit" }))}\n`);
    return 2;
  }
  const operatorFocusArg = flagValue("operator-focus-file");
  if (operatorFocusArg === "") {
    process.stderr.write(`${formatCliError(parseError("--operator-focus-file must not be an empty value; pass a path or omit the flag"))}\n`);
    return 2;
  }
  // --jq syntax preflight, before the keyed-plan removal below: a run that
  // fails this check has read no context, retired nothing and written
  // nothing, so an earlier successful run's keyed plan (and its .prior
  // sidecar) must survive it untouched — the live round needs no recovery
  // step. An absent --jq (flagValue returns null) reaches
  // preflightJqFilter as undefined so it is skipped; an empty or flag-like
  // value ("") still fails its syntax check. emitResult's own data-dependent
  // jq errors (e.g. `length` on a scalar) stay at emit time, unchanged.
  const jqArg = flagValue("jq");
  const jqPreflightError = preflightJqFilter(jqArg === null ? undefined : jqArg);
  if (jqPreflightError !== undefined) return jqPreflightError;

  let contextPath;
  try {
    contextPath = buildGateContextPath({ repo, pr, gate, headSha, tmpRoot });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // GATE-EXEC-FANOUT-DISPATCH-EMIT: clear the keyed
  // <gate>-<headSha>.emit-plan.json sibling (buildGateEmitPlanPath) once the
  // earlier required-flag checks (--repo, --pr, --gate, --head-sha), the
  // --tmp-root, --retry-crashed, --retry-pending and --operator-focus-file
  // value checks, and the --jq syntax preflight all pass — BEFORE the
  // gate-context artifact is read/parsed — so every non-success exit after
  // this point (missing artifact, malformed/unparseable JSON, no fanout
  // plan, zero units, any per-unit refusal) leaves it ABSENT, except the
  // stale.refusal branch after retireStaleRound below, which writes the
  // removed plan back because the live round needs no recovery step, and
  // the --pending refusal when every pending unit already finished, which
  // also writes the prior plan back. Without this,
  // a successful earlier run at the same gate/head key survives a failed
  // re-run, and a later fan-in (which key-checks that file) can accept the
  // stale plan as this round's — the exact stale-plan hazard the key guard
  // trusts this path's freshness for. ENOENT on the rm is fine (no prior
  // plan exists).
  // The success-only WRITE at the end of main is unchanged — this removes,
  // it does not pre-persist anything.
  // A --pending emission replaces the keyed plan with the pending units only. The prior plan is read first so
  // units that completed in an earlier wave of this round can stay in the persisted plan (see mergePriorUnits).
  // The rm below destroys the plan, so the latest persisted plan bytes live in a sidecar the rm leaves alone, refreshed after
  // every successful emission: a refused run followed by a --pending run finds the latest prior units. fan-in never reads the sidecar.
  const priorPlanSidecar = `${buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot })}.prior`;
  let priorPlan = null;
  let priorText = null;
  // Only ENOENT shows that no prior plan exists; any other read error gives no body-only stamp.
  let priorReadFailed = false;
  const readPrior = (file: string) => readFile(file, "utf8").catch((err) => {
    if (err?.code !== "ENOENT") priorReadFailed = true;
    return null;
  });
  if (pendingOnly) {
    priorText = await readPrior(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }))
      ?? await readPrior(priorPlanSidecar);
    try {
      priorPlan = priorText === null ? null : JSON.parse(priorText);
    } catch {
      priorPlan = null; // a truncated or malformed prior plan contributes no resumed unit
    }
    if (priorPlan !== null) {
      try {
        await writeFile(priorPlanSidecar, priorText!, "utf8"); // a parsed prior plan implies its text
      } catch (err) {
        // The rm below destroys the only readable copy, so refuse while no backup exists. This refusal precedes the rm,
        // so the previous keyed plan survives this failed run: an exception to the removal above, alongside the --jq syntax preflight.
        process.stderr.write(`${formatCliError(err)}\n`);
        return 2;
      }
    }
  }
  // A full emission keeps the bytes it removes, so a retirement refusal (the round is live or has a verdict) can put the live round's plan back.
  const removedPlanText = pendingOnly ? null : await readFile(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), "utf8").catch(() => null);
  // The retirement below reads the removed plan's time: a newer plan shows that a stopped retirement's round continued.
  let removedPlanMtimeMs = -1;
  try {
    if (!pendingOnly) removedPlanMtimeMs = await mtimeOf(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }));
    await rm(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), { force: true });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // The round key is now known and its prior plan is gone (the --jq syntax
  // check already ran above), so every remaining refusal still leaves no
  // stale plan.
  let strictValues;
  try {
    ({ values: strictValues } = parseCliTokens(argv, FLAG_OPTIONS, parseError, { flagPattern: /^-/u, help: true }));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  const jq = strictValues.get("jq");
  const silent = strictValues.get("silent") === true;
  // A full emission retires the stale round before its later steps, so every failure after that reports what moved.
  let retiredRound: Awaited<ReturnType<typeof retireStaleRound>>["retiredRound"] | null = null;
  const finish = (payload: Record<string, unknown>, ok: boolean) => emitResult(retiredRound && !ok ? { ...payload, retiredRound } : payload, { jq, silent, fields: strictValues.get("fields"), ok });
  // An exit-2 failure writes the error JSON to stderr; after a retirement it carries retiredRound too.
  const failAfterRetirement = (err: any) => {
    const cli = JSON.parse(formatCliError(err));
    process.stderr.write(`${JSON.stringify(retiredRound ? { ...cli, retiredRound } : cli)}\n`);
    return 2;
  };
  const tmpRootFlag = tmpRootArg == null ? "" : ` --tmp-root ${shellQuote(tmpRootArg)}`;
  const rebuildCommand = (flag: string) => `run dev-loops-run scripts/github/write-gate-context.mjs --repo ${repo} --pr ${pr} --gate ${gate} --head-sha ${headSha}${flag} from the current-head worktree with --base <the PR's base branch> and the other flags of this round's context build`;
  const rebuildContext = rebuildCommand(tmpRootFlag);
  const repeatCarried = "repeating --carried-angles when the previous build passed it";
  const rebuildAndRerun = `${rebuildContext}, ${repeatCarried}, then re-run this fan-out with the same flags`;
  // write-gate-context refuses a --tmp-root outside its worktree, so a missing context there is rebuilt without the flag.
  const rebuildMissing = tmpRootArg != null && !isWithinDirectory(path.resolve(tmpRootArg), process.cwd())
    ? `${rebuildCommand("")}, ${repeatCarried}, then re-run this fan-out without --tmp-root`
    : rebuildAndRerun;
  const carriedAnglesStep = "adding --carried-angles with the plan.carried[].angle names only when the new plan.carried is not empty";
  // The end of a recovery that ran the resolver: without --pending the re-run dispatches the carried angles again.
  const carriedRerun = () => `then re-run this fan-out, adding --pending --carry-forward-plan-file ${shellQuote(path.resolve(buildCarryForwardPlanPath({ repo, pr, gate, headSha, tmpRoot })))} when the new plan.carried is not empty`;
  // Pre-fan-out CI re-check (GATE-EXEC-GATE-COORDINATOR): a round that fans out on unsettled CI loses its verdict.
  const ciFileArg = flagValue("ci-file");
  if (ciFileArg === "") {
    process.stderr.write(`${formatCliError(parseError("--ci-file must not be an empty value; pass the CI result JSON path or omit the flag"))}\n`);
    return 2;
  }

  // The same config write-gate-context resolved against (this step runs in that
  // worktree). A config load error refuses before any artifact is read.
  let config;
  try {
    ({ config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(process.cwd()) }));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  // The gate's own requireCi false (gates.draft or gates.preApproval) opts it out of the CI stop, as in gate coordination.
  const ciRequired = resolveGateConfig(config, gatePolicyKey(gate)).requireCi !== false;
  const waitCommand = `dev-loops-run scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr} --timeout 0`;
  // A draft_gate without --ci-file reads current-head CI itself; wait-pr-checks prints its JSON on stdout at every exit code (0 green, 1 red, 2 pending), so the exit code is not read.
  const readsCiItself = ciRequired && gate === "draft_gate" && ciFileArg === null;
  if (ciRequired && (ciFileArg !== null || readsCiItself)) {
    let ci = null;
    if (readsCiItself) {
      try {
        const read = await runChild(process.execPath, [waitPrChecksPath, "--repo", repo, "--pr", String(pr), "--timeout", "0"], process.env, undefined, { timeoutMs: CI_READ_TIMEOUT_MS });
        ci = read.timedOut ? null : JSON.parse(read.stdout);
      } catch {
        ci = null; // an unreadable CI result is not green: preFanoutCiObservation(null) refuses with ciStatus unknown
      }
    } else {
      try {
        // Without an own read, this branch runs only with a --ci-file value.
        ci = JSON.parse(await readFile(ciFileArg!, "utf8"));
      } catch (err: any) {
        process.stderr.write(`${formatCliError(parseError(`--ci-file ${JSON.stringify(ciFileArg)} is not readable JSON (${err?.message ?? err}); save the wait-pr-checks.mjs result to that path`))}\n`);
        return 2;
      }
    }
    const stop = preFanoutCiObservation(ci, headSha);
    if (stop) {
      const rerun = !readsCiItself ? "re-run this fan-out with a fresh --ci-file once CI is settled green at --head-sha"
        : ci === null ? `run ${waitCommand}, save its JSON to a file and re-run this fan-out with --ci-file <that file>`
          : "re-run this fan-out once CI is settled green at --head-sha";
      return finish({ ok: false, refusal: stop.observation, ...stop, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing: current-head CI is ${stop.ciStatus}, not settled green; stop and route ${stop.nextAction}`, recovery: `route ${stop.nextAction}, then ${rerun}` }, false);
    }
  }

  let artifact;
  try {
    artifact = JSON.parse(await readFile(contextPath, "utf8"));
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      return finish({ ok: false, error: `no gate-context artifact at ${JSON.stringify(contextPath)} — run write-gate-context.mjs for this (gate, headSha) first`, recovery: rebuildMissing }, false);
    }
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  const { preApprovalVerificationId } = artifact;
  if (pendingOnly && preApprovalVerificationId !== priorPlan?.preApprovalVerificationId) {
    return finish({ ok: false, error: "The current context belongs to a different verification round.", recovery: "Run a fresh emission without --pending." }, false);
  }

  const fanout = artifact?.fanout;
  if (!fanout || typeof fanout !== "object") {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — gate-context artifact at ${JSON.stringify(contextPath)} carries no fanout dispatch plan — re-run write-gate-context.mjs (a thin briefing with no --base emits no fanout plan)`, recovery: rebuildAndRerun }, false);
  }

  // GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED: on a re-gate head — a
  // closed prior round of this gate exists at an EARLIER head — carry-forward
  // MUST have been consulted before any reviewer is dispatched.
  // resolve-angle-carry-forward.mjs records its plan (or a fail-closed
  // full-fallback marker) as the keyed <gate>-<headSha>.carry-forward-plan.json
  // sibling at the CURRENT head; its ABSENCE means the re-gate skipped the
  // resolver entirely and would re-fan every angle — the exact amplifier this
  // issue exists to prevent. Refuse to emit (no reviewer spawned) until the
  // resolver has run at this head. This is the earliest chokepoint (before the
  // wasted fan-out), chosen over the post-hoc ledger seam. Only the lifecycle
  // gates use the resolver plan; a standalone review carries through the plan of
  // the context builder (ADR 2149), so the resolver-plan guard does not apply here. Bind to the exported LIFECYCLE_GATES set (not a parallel inline
  // literal) so a future lifecycle gate is guarded automatically rather than
  // silently falling open — the same load-bearing derivation _gate-names.mjs
  // uses for GATE_NAMES.
  let resolutionDeltaPaths: string[] = [];
  let planPrevHead = null;
  let resolutionDeltaMerges: string[] = [];
  let resolutionDeltaFullPaths: string[] = [];
  if (LIFECYCLE_GATES.includes(gate)) {
    const priorHeads = await listPriorFindingsLogHeads({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot });
    if (priorHeads.size > 0) {
      let plan = null;
      try {
        plan = JSON.parse(await readFile(buildCarryForwardPlanPath({ repo, pr, gate, headSha, tmpRoot }), "utf8"));
      } catch {
        plan = null;
      }
      // Bind the plan to THIS round's full identity — the same (repo, pr, gate,
      // headSha) key write-gate-findings-log enforces, plus `prevHead`. Requiring
      // `prevHead` to be one of the ACTUAL prior findings-log heads is what stops a
      // wrong/guessed --prev-head (or a plan copied from another PR) from being
      // laundered into "the resolver ran": a marker whose prevHead names no real
      // prior round does not satisfy the guard. repo/gate are compared
      // case-insensitively, matching the findings-log identity check.
      // Require the artifact to be a genuine resolver OUTCOME, not merely a JSON
      // object carrying the five identity fields: a hand-written/truncated file
      // must not satisfy the guard. A valid plan is either a success result
      // (`ok: true`) or the documented fail-closed full-fallback marker
      // (`ok: false, fallback: true`) — nothing else.
      const planOutcomeValid = plan
        && (plan.ok === true || (plan.ok === false && plan.fallback === true));
      const planOk = planOutcomeValid
        && String(plan.headSha ?? "").trim().toLowerCase() === headSha
        && String(plan.gate ?? "").trim().toLowerCase() === gate
        && String(plan.repo ?? "").trim().toLowerCase() === repo.trim().toLowerCase()
        && String(plan.pr ?? "") === String(pr)
        && priorHeads.has(String(plan.prevHead ?? "").trim().toLowerCase());
      if (planOk) planPrevHead = String(plan.prevHead).trim().toLowerCase();
      if (planOk && Array.isArray(plan.resolutionDeltaPaths)) resolutionDeltaPaths = plan.resolutionDeltaPaths.filter((p: any) => typeof p === "string" && p.length > 0);
      if (planOk && Array.isArray(plan.resolutionDeltaFullPaths)) resolutionDeltaFullPaths = plan.resolutionDeltaFullPaths.filter((p: any) => typeof p === "string" && p.length > 0);
      if (planOk && Array.isArray(plan.resolutionDeltaMerges)) resolutionDeltaMerges = plan.resolutionDeltaMerges.filter((s: any) => typeof s === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(s));
      if (!planOk) {
        // The latest closed prior round, in the order `gate prior-heads` prints (not the file-name order of priorHeads, which also holds blocked heads).
        // The `gate prior-heads` options: a retained log that fails its seal throws OUT_OF_BAND_WRITE. Only a head in priorHeads passes planOk, so a head before the latest quarantine is not named.
        const closedPrior = await readClosedPriorRoundLogs({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot }, { repoRoot: process.cwd() });
        const prevHead = closedPrior.findLast((log) => priorHeads.has(log.headSha.trim().toLowerCase()))?.headSha.trim().toLowerCase();
        // No closed prior round (blocked, unfinished, or not a complete keyed ledger): no re-gate, dispatch like a first round.
        if (prevHead) {
          const resolveCommand = `dev-loops-run scripts/github/resolve-angle-carry-forward.mjs --repo ${repo} --pr ${pr} --gate ${gate} --prev-head ${prevHead} --head-sha ${headSha}${tmpRootFlag}`;
          return finish({ ok: false, error: `GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED: refusing — a prior gate findings-log for ${gate} exists at an earlier head (this is a re-gate), but no valid carry-forward plan artifact (keyed to this repo/pr/gate/head with a prevHead naming a real prior round) is recorded at the current head ${headSha}. Run ${resolveCommand} from the current-head worktree before dispatch — the resolver records the plan this step requires.`, recovery: `run ${resolveCommand} from the current-head worktree, then ${rebuildContext}, ${carriedAnglesStep}, ${carriedRerun()}` }, false);
        }
      }
    }
  }

  // --pending falls back to `groups` ONLY when pendingGroups is genuinely ABSENT
  // (an older artifact). A PRESENT-but-non-array pendingGroups is a malformed
  // plan and refuses — silently falling back would mask a broken plan and
  // re-emit the full set the caller explicitly did not ask for.
  let units;
  let liveCompleted = new Set<string>();
  // scope -> prior entry reduced to its delivered angles (--pending re-add loop), kept in the persisted plan as resumed.
  let deliveredPrior = new Map<string, PlanUnit>();
  const carried = new Set<string>(Array.isArray(fanout.preflight?.carriedAngles)
    ? fanout.preflight.carriedAngles.filter((angle: any) => typeof angle === "string").map((angle: string) => angle.trim().toLowerCase()) : []);
  if (pendingOnly && fanout.pendingGroups !== undefined) {
    if (!Array.isArray(fanout.pendingGroups)) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — fanout.pendingGroups is present but not an array (malformed plan); re-run write-gate-context.mjs`, recovery: rebuildAndRerun }, false);
    }
    // Drop a unit whose angles all have a terminal artifact written after the gate-context file was built.
    // Artifacts older than the context (a body-only rerun rebuilt it) are not trusted as finished.
    // The unit must also pass the join and fan-in check on its prior keyed plan entry: a matching pull receipt and a post-pull result for each angle.
    liveCompleted = new Set(await readCompletedAnglesForHead({ repo, pr, gate, headSha, tmpRoot, newerThanMs: (await stat(contextPath)).mtimeMs, verifiedItemLabels: artifact.verifiedItemLabels }, { repoRoot: process.cwd(), config }));
    const receiptTmpRoot = resolveGateArtifactTmpRoot(path.dirname(path.resolve(tmpRoot)));
    const priorEntries: PlanUnit[] = priorPlan?.gate === gate && priorPlan.headSha === headSha && Array.isArray(priorPlan.units) ? priorPlan.units.filter((entry: unknown) => entry !== null && typeof entry === "object") : [];
    const terminalNow = new Set<string>(await readCompletedAnglesForHead({ repo, pr, gate, headSha, tmpRoot, verifiedItemLabels: artifact.verifiedItemLabels }, { repoRoot: process.cwd(), config }));
    // The angles of a prior entry with a matching pull receipt and a passing pulled result; a malformed entry delivers none.
    const deliveredAngles = async (entry: PlanUnit): Promise<string[]> => {
      // The check below refuses a value that is not a non-empty string.
      const query = { receiptTmpRoot, role: "review", workOrderRef: entry.workOrderRef!, workOrderDigest: entry.workOrderDigest!, executionIdentity: entry.executionIdentity! };
      const refs = entry.workOrder?.outputRefs ?? entry.outputRefs;
      const entryAngles: string[] = normalizeUnitAngles(entry);
      // An empty string is malformed too. An empty executionIdentity cannot even build a receipt path.
      if (![query.workOrderRef, query.workOrderDigest, query.executionIdentity].every((value) => typeof value === "string" && value !== "")
        || !Array.isArray(refs) || refs.length !== entryAngles.length) return [];
      // An artifact another execution stamped is no delivery: fan-in refuses it, so the unit must stay pending for the replacement pass.
      const { states } = await unitDelivery({ ...query, results: refs.map((resultPath) => ({ path: resultPath })) });
      return entryAngles.filter((_, index) => states[index] === "delivered");
    };
    const delivered = new Map<PlanUnit, string[]>(await Promise.all(priorEntries.map(async (entry) => [entry, await deliveredAngles(entry)] as const)));
    const pending = pendingUnits({ gate, pendingGroups: fanout.pendingGroups, priorEntries, liveCompleted, terminalNow, delivered, carried });
    units = pending.units;
    deliveredPrior = pending.deliveredPrior;
  } else {
    units = fanout.groups;
  }
  // A zero-unit pending plan is valid only when every original angle was
  // carried. Completed-only resumes and malformed empty plans still refuse;
  // fan-in independently verifies the carry proof before accepting findings.
  // A context built at or before the latest quarantine may carry angles from a log that no longer counts
  // (GATE-EXEC-FINDINGS-LOG-QUARANTINE): refuse so it is rebuilt with every angle fresh.
  if (LIFECYCLE_GATES.includes(gate) && carried.size > 0) {
    const cutoff = await latestQuarantineMs({ repo, pr, gate, tmpRoot: ledgerTmpRoot });
    if (cutoff !== null && (await stat(contextPath)).mtimeMs <= cutoff) {
      // No surviving prior head (no valid plan) leaves the resolver nothing to compare against.
      const recovery = planPrevHead
        ? `run dev-loops-run scripts/github/resolve-angle-carry-forward.mjs --repo ${repo} --pr ${pr} --gate ${gate} --prev-head ${planPrevHead} --head-sha ${headSha}${tmpRootFlag} from the current-head worktree, then ${rebuildContext}, without repeating the stale --carried-angles and ${carriedAnglesStep}, ${carriedRerun()}`
        : `${rebuildContext}, without --carried-angles, then re-run this fan-out without --pending and --carry-forward-plan-file`;
      return finish({ ok: false, error: `GATE-EXEC-FINDINGS-LOG-QUARANTINE: refusing — the gate-context artifact at ${JSON.stringify(contextPath)} carries angles but was built at or before the latest quarantine of this PR and gate; re-run resolve-angle-carry-forward.mjs, then rebuild the context without stale carried angles`, recovery }, false);
    }
  }
  const allCarried = pendingOnly && Array.isArray(fanout.groups) && fanout.groups.length > 0
    && fanout.groups.every((unit: PlanUnit) => normalizeUnitAngles(unit).length > 0
      && normalizeUnitAngles(unit).every((angle) => carried.has(angle.trim().toLowerCase())));
  if (Array.isArray(units) && pendingOnly && units.length === 0 && !allCarried && priorPlan?.units?.length > 0) {
    // Every unit is delivered, also on a context rebuilt after the artifacts (liveCompleted is then empty).
    // The keyed-plan rm deleted the keyed plan: restore it so fan-in still finds the round's units.
    try {
      await persistPlan(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), priorText!, "utf8"); // prior units imply the prior text
    } catch (error: any) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — every pending unit already finished at this head and restoring the keyed emit plan failed: ${error.message}`, recovery: `Restore the keyed emit plan from its .prior sidecar, then run fan-in (consolidate-fanin.mjs).` }, false);
    }
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — every pending unit already finished at this head — nothing to dispatch`, recovery: "All pending units already finished at this head; run fan-in (consolidate-fanin.mjs) instead of another dispatch." }, false);
  }
  if (!Array.isArray(units) || (units.length === 0 && !allCarried)) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — fanout dispatch plan resolves zero units (${pendingOnly ? "pendingGroups" : "groups"}) — nothing to dispatch`, recovery: `${rebuildContext}, then re-run this fan-out without --pending` }, false);
  }
  // A plan file is validated on every round that passes it, so a bad path fails before any reviewer is dispatched.
  const planFile = flagValue("carry-forward-plan-file");
  let planFileProof = null;
  if (planFile !== null) {
    try {
      requireAbsolutePlanFilePath(planFile);
      planFileProof = JSON.parse(await readFile(planFile, "utf8"));
      verifyCarryForwardPlanIdentity(planFileProof, { headSha, gate, repo, pr });
      validateCarryForwardPlanShape(planFileProof);
    } catch (error: any) {
      return finish({ ok: false, error: `${units.length === 0 ? "zero-unit carry proof" : "carry-forward plan file"} refused: ${error.message}`, recovery: "Pass --carry-forward-plan-file <keyed carry-forward-plan.json path> with the resolver's complete plan, or rebuild the context and dispatch every angle." }, false);
    }
  }
  let carryProof;
  if (units.length === 0) {
    try {
      const angles = fanout.groups.flatMap(normalizeUnitAngles);
      // A fully carried standalone review (ADR 2149) carries by the dynamic selection: only an always-run angle refuses there.
      if (angles.some((angle: string) => (gate === "review" ? angleReviewSurface(angle).kind === "always" : angleReviewSurface(angle).kind !== "kinds"))) {
        throw new Error("zero-unit plan cannot carry mandatory, always-run, or unknown angles");
      }
      carryProof = validateZeroUnitCarryProof(planFileProof, angles);
      // A proof resolved from a head whose log was quarantined no longer counts (GATE-EXEC-FINDINGS-LOG-QUARANTINE):
      // fail closed so the caller rebuilds the context and dispatches every angle.
      if (LIFECYCLE_GATES.includes(gate)) {
        const heads = [planFileProof?.prevHead, ...carryProof.map((entry: any) => entry.carriedFromHead)].filter((h) => typeof h === "string" && h.trim() !== "");
        for (const head of heads) {
          if (await isQuarantinedHead({ repo, pr, gate, tmpRoot: ledgerTmpRoot, prevHead: head })) {
            throw new Error(`GATE-EXEC-FINDINGS-LOG-QUARANTINE: the carry proof names quarantined head ${head}; re-run resolve-angle-carry-forward.mjs and dispatch every angle`);
          }
        }
      }
    } catch (error: any) {
      return finish({ ok: false, error: `zero-unit carry proof refused: ${error.message}`, recovery: "Pass --carry-forward-plan-file <keyed carry-forward-plan.json path> with the resolver's complete plan, or rebuild the context and dispatch every angle." }, false);
    }
  }
  // An angle-less resolved unit is a malformed plan: refuse rather than silently
  // contribute zero reviewers for it.
  for (const unit of units) {
    if (normalizeUnitAngles(unit).length === 0) {
      return finish({ ok: false, error: `dispatch unit ${JSON.stringify(unit?.name ?? unit)} carries no angles — malformed fanout plan`, recovery: rebuildAndRerun }, false);
    }
  }

  // Every multi-angle resolveFanoutGroups unit shares one reviewer, configured
  // group or auto-chunk bundle alike (see expandDispatchUnits); configuredGroupNames
  // is passed through only for split sub-unit name disambiguation.
  let configuredGroupNames;
  let maxConcurrent;
  try {
    // `review` has no config key (mapGateToConfigKey throws) and selectFollowUpAngles already dispatches every mandatory angle.
    if (carryProof !== undefined && gate !== "review") {
      const alwaysRerun = resolveGateAngleContract(config, mapGateToConfigKey(gate)).mandatoryAngles;
      if (carryProof.some(({ angle }: { angle: string }) => angleReviewSurface(angle, { alwaysRerun }).kind !== "kinds")) {
        throw new Error("zero-unit plan cannot carry configured mandatory angles");
      }
    }
    configuredGroupNames = configuredFanoutGroupNames(config);
    // The concurrency bound the coordinator MUST wave the EMITTED (split) units
    // by — the artifact's fanout.wavePlan is computed over the UNSPLIT
    // resolveFanoutGroups units and no longer matches this step's unit set.
    maxConcurrent = resolveFanoutEffectiveConcurrency(config, process.env);
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  // Every dispatch unit here already carries a filtered, non-empty angle list; a
  // shared unit is a configured group (a valid string name), a singleton uses
  // its angle as the name — so both the scope and the provenance group are
  // well-formed by construction.
  const unitBound = resolveReviewerUnitBound(fanout.unitBound);
  let dispatchUnits = expandDispatchUnits(units, configuredGroupNames, unitBound);
  // --retry-crashed matches only an emitted dispatch unit name (pendingGroups already holds the cap-split units).
  const emittedNames = dispatchUnits.map((unit) => unit.name);
  const retryEmitted = new Set(dispatchUnits.filter((unit) => retryPending || retryCrashed.has(unit.name)));
  const notPending = [...retryCrashed].filter((name) => !emittedNames.includes(name));
  if (notPending.length > 0) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing: --retry-crashed names ${notPending.map((n) => JSON.stringify(n)).join(", ")}, which is not a pending unit`, recovery: `The emitted units are ${emittedNames.map((n) => JSON.stringify(n)).join(", ") || "(none)"}; name only an emitted unit whose agent ended without result artifacts.` }, false);
  }
  const ambiguous = [...retryCrashed].filter((name) => emittedNames.filter((n) => n === name).length > 1);
  if (ambiguous.length > 0) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing: --retry-crashed names ${ambiguous.map((n) => JSON.stringify(n)).join(", ")}, which matches more than one emitted unit`, recovery: `The matching units are ${dispatchUnits.filter((u) => ambiguous.includes(u.name)).map((u) => `${JSON.stringify(u.name)} (angles ${u.angles.join(",")})`).join(", ")}; rename the configured group so it differs from every angle name, then re-run.` }, false);
  }

  // GATE-EXEC-FANOUT-CAPACITY (emitter half): the emitted unit count is the wave
  // width the coordinator uses, so a PRESENT plan record whose EMITTED units
  // exceed this harness's bound is refused on the emitted count alone — the
  // cross-harness mismatch this guard exists for (a plan packed for one harness's
  // bound, then emitted under a tighter one, would be waved as a second wave).
  // The recorded-bound comparison (`plannedConcurrency > maxConcurrent`) was
  // dropped for two reasons: (1) a plan recording a bound EQUAL to (or stale
  // below) this harness's but still emitting more units than this harness's bound
  // was silently waved as multiple waves — exactly the over-capacity shape this
  // guard must refuse, and the context artifact is not prefix-hash-bound so a
  // stale/equal record cannot be trusted to bound the emitted set; (2) that
  // comparison refused a plan recorded ABOVE this harness's bound whose emitted
  // units already fit one wave here, asserting a packing reason that was false
  // for it. Keying on the emitted count alone fixes both. This mirrors
  // write-gate-context.mjs's own packing decision (`singleWave && !sequential &&
  // !perAngleMode`): `gates.fanout.sequential` (effective 1, one unit per wave),
  // `mode: per-angle` (the gate-review contract's explicit multi-wave opt-out,
  // never packed), and the standalone `review` gate (never packed) all stay
  // emittable. `gates.fanout.sequential` is already covered by the emitted plan
  // resolving one unit per wave, but the live-config check keeps the mirror
  // explicit.
  const plannedConcurrency = artifact.fanout?.effectiveConcurrency;
  // A PRESENT-but-non-integer OR non-positive bound is a malformed plan and
  // refuses fail-closed, matching this file's other malformed-plan handling (a
  // present-but-non-array fanout.pendingGroups, an angle-less unit). A `0` or
  // negative value is an integer, so without the `< 1` clause it would pass this
  // check and then skip the guard below (`plannedConcurrency > maxConcurrent` is
  // false), silently emitting a genuinely over-capacity plan as multiple waves —
  // the fail-open hole this clause closes. Every sanctioned producer clamps the
  // bound to >= 1, so only a malformed artifact reaches it. Only a genuinely
  // ABSENT field (a pre-change artifact) skips the guard.
  if (plannedConcurrency !== undefined && (!Number.isInteger(plannedConcurrency) || plannedConcurrency < 1)) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-CAPACITY: refusing — fanout.effectiveConcurrency is present but not a positive integer (malformed plan); re-run write-gate-context.mjs`, recovery: rebuildAndRerun }, false);
  }
  const singleWave = gate !== "review";
  const perAngleMode = config?.gates?.fanout?.mode === "per-angle";
  // `plannedConcurrency !== undefined` preserves the fail-open boundary the
  // malformed-plan branch above documents: only a genuinely ABSENT field (a
  // pre-change artifact) skips the guard, while any PRESENT record whose emitted
  // units exceed this harness's bound refuses.
  if (singleWave && !resolveFanoutSequential(config) && !perAngleMode
    && plannedConcurrency !== undefined && dispatchUnits.length > maxConcurrent) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-CAPACITY: refusing — the fanout plan emits ${dispatchUnits.length} dispatch units under a plan-time effective maxConcurrent ${plannedConcurrency}, above this harness's effective maxConcurrent ${maxConcurrent}; re-run write-gate-context.mjs under this harness so the round packs into one wave`, recovery: rebuildAndRerun }, false);
  }

  // Round-level work-order identity shared by every unit: the required reads
  // the context builder bound into the prefix, the merged-config hash, and the
  // absolute per-angle findings directory.
  const sharedReads = Array.isArray(artifact.requiredReads) ? artifact.requiredReads.filter((read: any) => read?.kind !== "scoped-evidence") : [];
  const configSha256 = createHash("sha256").update(JSON.stringify(config ?? {})).digest("hex");
  let operatorFocus = null;
  let operatorClosed = new Set<string>();
  try {
    const focusFile = await readOperatorFocusFile(operatorFocusArg ? path.resolve(process.cwd(), operatorFocusArg) : undefined);
    if (focusFile?.round !== undefined) operatorFocus = { round: focusFile.round };
    operatorClosed = closedFingerprints(focusFile);
  } catch (err) {
    if (!(err instanceof OperatorFocusRefusal)) throw err;
    return finish({ ok: false, error: err.message, recovery: `operator: fix the --operator-focus-file ${shellQuote(operatorFocusArg)} as the error states, then re-run this fan-out` }, false);
  }
  const findingsDir = path.resolve(buildGateReviewsDir({ repo, pr, gate, headSha, tmpRoot }));
  // Each unit's budget scales with the filtered diff it reads. A thin briefing
  // records no diff read, so every unit gets the floor.
  const diffReads = artifact.scope?.diffSource === "none" ? [] : sharedReads.filter((read: any) => read?.kind === "diff");
  let diffBlocks = null;
  if (diffReads.length > 0) {
    try {
      const partTexts = [];
      for (const read of diffReads) partTexts.push(await readFile(path.resolve(process.cwd(), read.path), "utf8"));
      diffBlocks = parseDiffFileBlocks(partTexts.join(""));
    } catch (err) {
      process.stderr.write(`${formatCliError(err)}\n`);
      return 2;
    }
  }
  // The reviewer role template is built once for the round, stored content-addressed and pinned in every unit's context (ADR 2482).
  // Each configured angle's persona and focus prompt is a keyed `angle:<name>` section of that template, built from the config, so every round at one revision pins one digest; an angle with no prompt has none and refuses in the unit loop below.
  let roleTemplate;
  try {
    roleTemplate = await pinRoleTemplate({ role: "review", tmpRoot, config });
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}`, recovery: err.recovery ?? "rebuild the review role template (scripts/github/_role-template.mjs), then run the emission again" }, false);
  }
  let bodyOnlyRetired = null;
  // The context's pr-body digest is the body this emission reviews.
  const currentPrBodySha256 = artifact.requiredReads?.find((read: any) => read?.kind === "pr-body")?.sha256 ?? null;
  // Issue 3416: a full emission mints a new round, so the undispatched or partial round at this head is retired first
  // (GATE-EXEC-ROUND-RETIREMENT). A --pending emission resumes the round and keeps it. A posted verdict is never retired, except a round of PR-body act items whose body changed (issue 3604, GATE-EXEC-BODY-ONLY-RERUN).
  if (!pendingOnly) {
    let stale;
    try {
      // Sentinels always live under <cwd>/tmp (verify-fresh-review-context); the round's findings and dispatch records follow --tmp-root;
      // a verdict marker may sit under --tmp-root, the ledger root or the main worktree's tmp.
      // A posted round of PR-body act items that read an older body retires (issue 3604).
      const units = dispatchUnits.map((unit) => ({ scope: dispatchUnitScope(gate, unit), angles: unit.angles }));
      const bodyReadingUnits = units.filter((unit) => unit.angles.some((angle) => readsPrBody(angle, config)));
      stale = await retireStaleRound({ repo, pr, gate, headSha, tmpRoot: tmpRootDefault, findingsTmpRoot: tmpRoot, recordsTmpRoot: tmpRoot, verdictRoots: [...new Set([tmpRoot, ledgerTmpRoot, ledgerTmpRootDefault])], currentPrBodySha256, bodyReadingUnits, units, operatorClosed, removedPlanMtimeMs });
    } catch (err) {
      process.stderr.write(`${formatCliError(err)}\n`);
      return 2;
    }
    if (stale.refusal) {
      if (removedPlanText !== null) await writeFile(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), removedPlanText, "utf8");
      return finish({ ok: false, error: stale.refusal.error, recovery: stale.refusal.recovery }, false);
    }
    retiredRound = stale.retiredRound;
    // A body-only retirement leaves the other units' sentinels and artifacts in place, so only the retired units dispatch again.
    if (stale.bodyOnlyScopes) {
      // The enclosing `if` checked the value; the callback loses that narrowing.
      dispatchUnits = dispatchUnits.filter((unit) => stale.bodyOnlyScopes!.includes(dispatchUnitScope(gate, unit)));
      // The kept units' entries of the removed plan stay in the persisted plan as resumed, so fan-in keeps their provenance.
      // A call that stopped mid-retirement already removed the plan, so a resumed one reads the sidecar copy.
      const keptPlanText = removedPlanText ?? await readPrior(priorPlanSidecar);
      try {
        priorPlan = keptPlanText === null ? null : JSON.parse(keptPlanText);
      } catch {
        priorPlan = null;
      }
      bodyOnlyRetired = stale.bodyOnlyScopes;
    }
  }
  // This emission's round identity, minted after the retirement above. Its ms timestamp lets the pull tool tell a
  // round retired after it (GATE-EXEC-ROUND-RETIREMENT record) from a typo, so the new round must not predate the retirement.
  const roundId = injectedRoundId ?? `r${Date.now() + 1}-${randomBytes(4).toString("hex")}`;
  let prefixSha256 = null;
  const emitted: (PlanUnit & { scope: string; angles: string[]; [key: string]: unknown })[] = [];
  const seenScopes = new Set();
  for (const unit of dispatchUnits) {
    const angles = unit.angles;
    const scope = dispatchUnitScope(gate, unit);
    if (!VALID_SCOPE_RE.test(scope)) {
      return finish({ ok: false, error: `derived scope ${JSON.stringify(scope)} for unit ${JSON.stringify(unit?.name)} is not a valid reviewer scope (alphanumeric/hyphen only)`, recovery: `operator: rename the fanout group or angle of that unit in .devloops to an alphanumeric or hyphen name, then ${rebuildAndRerun}` }, false);
    }
    // sanitizeScopeSegment is lossy, so two distinct resolveFanoutGroups unit
    // names could collapse to one scope — which would silently overwrite a
    // sibling unit's prompt file and share its sentinel scope. Refuse instead.
    if (seenScopes.has(scope)) {
      return finish({ ok: false, error: `dispatch unit ${JSON.stringify(unit?.name)} derives scope ${JSON.stringify(scope)}, which collides with an earlier unit's scope — distinct units must dispatch under distinct scopes`, recovery: `operator: rename one of the two colliding fanout groups or angles in .devloops, then ${rebuildAndRerun}` }, false);
    }
    seenScopes.add(scope);
    for (const angle of angles) {
      const role = resolveReviewerRole(config, angle);
      if (typeof role.prompt !== "string" || role.prompt.trim().length === 0) {
        return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — angle ${JSON.stringify(angle)} (unit ${JSON.stringify(unit.name)}) has no resolvable prompt in the merged .devloops and shipped defaults; give it a prompt or disable it`, recovery: `operator: give that angle a prompt in .devloops or disable it, then ${rebuildAndRerun}` }, false);
      }
    }
    const unitReads = resolveUnitScopedReads(artifact, angles);
    const budgetBasis = unitBudgetBasis(artifact, angles, diffBlocks, resolveClassifyRules(config));
    const budget = computeReviewerUnitBudget({ ...budgetBasis, angles: angles.length, unitBound });
    // The stored template is the round's one file; each unit's context names the keyed sections it needs.
    const unitTemplate = { ...roleTemplate, keys: unitTemplateKeys({ angles, unitReads, resolutionPaths: resolutionDeltaPaths, sameHeadRetry: retryEmitted.has(unit) }) };
    try {
      assertPinnedKeys(unitTemplate); // the pin checked no keys, so each unit's keys get the same check
    } catch (err) {
      if (!(err instanceof WorkOrderRefusal)) throw err;
      return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}`, recovery: err.recovery ?? "operator: fix the review role template section keys in the role template source, then run the emission again" }, false);
    }
    const suffixPath = path.join(path.dirname(contextPath), `${gate}-${headSha}.angle-suffix-${scope}.txt`);
    try {
      await mkdir(path.dirname(suffixPath), { recursive: true });
      await writeFile(suffixPath, buildAngleNamingSuffix(unit, scope, unitReads, budget, operatorFocus, unitBound, resolutionDeltaPaths, resolutionDeltaMerges, resolutionDeltaFullPaths, retryEmitted.has(unit), renderTemplatePullRead(unitTemplate, `${roundId}-u${emitted.length}`), `${roundId}-u${emitted.length}`), "utf8");
    } catch (err) {
      return failAfterRetirement(err);
    }

    let result;
    let promptText;
    try {
      result = await composeAndRecordReviewerPrompt({ repo, pr, gate, headSha, scope, angleSuffixFile: suffixPath, tmpRoot });
      if (result.composed && result.recorded) {
        promptText = await readFile(result.promptPath, "utf8");
        prefixSha256 ??= createHash("sha256").update(await readFile(result.prefixPath)).digest("hex");
      }
    } catch (err) {
      return failAfterRetirement(err);
    }
    if (!result.composed || !result.recorded) {
      return finish({ ok: false, error: `failed to compose reviewer prompt for unit ${JSON.stringify(unit?.name)} (scope ${scope}): ${result.reason}`, recovery: rebuildAndRerun }, false);
    }
    // Reference seeding: bulk evidence reaches the reviewer through
    // requiredReads, so an oversized prompt or an inline diff line means
    // evidence leaked into the work order. Refuse rather than relay it.
    // A composed and recorded result set promptText and sectionBytes above.
    const promptBytes = Buffer.byteLength(promptText!);
    if (promptBytes > REVIEWER_WORK_ORDER_MAX_BYTES) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — the work order for unit ${JSON.stringify(unit.name)} (scope ${scope}, angles ${angles.join(", ")}) is ${promptBytes} bytes (prefix ${result.sectionBytes!.prefix}, volatile ${result.sectionBytes!.volatile}, suffix ${result.sectionBytes!.suffix}), over the REVIEWER_WORK_ORDER_MAX_BYTES ceiling of ${REVIEWER_WORK_ORDER_MAX_BYTES}; shrink the oversized section: split the unit, and reference bulk evidence through requiredReads instead of inlining it`, recovery: `operator: split that fanout group in .devloops or shrink the oversized section, then ${rebuildAndRerun}` }, false);
    }
    if (/^diff --git /m.test(promptText!)) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — the work order for unit ${JSON.stringify(unit.name)} (scope ${scope}) carries inline diff text (a "diff --git" line); reference the diff through requiredReads instead`, recovery: `operator: remove the "diff --git" line from the input that carries it (PR body, issue body or angle prompt), then ${rebuildAndRerun}` }, false);
    }
    const workOrder = {
      role: "review",
      roleTemplate: unitTemplate,
      target: { repo, pr },
      operation: "gate",
      roundIdentity: { gate, headSha, prefixSha256 },
      headSha,
      configSha256,
      assignedAngles: angles,
      requiredReads: (unitReads.length > 0 ? [...sharedReads.filter((read: any) => read.kind !== "evidence"), ...unitReads] : sharedReads).map((read: any) => ({ ...read, before: "review" })),
      suggestedReads: [],
      outputRefs: angles.map((angle) => path.join(findingsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`)),
      executionRules: { budget, prohibited: PROHIBITED_REVIEWER_OPERATIONS },
      ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}),
    };
    try {
      assertContextReads("review", workOrder, process.cwd());
    } catch (err) {
      if (!(err instanceof WorkOrderRefusal)) throw err;
      return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}`, recovery: "rebuild the round context with write-gate-context.mjs, then emit again; a required read needs a `before` step, and a suggested read must resolve" }, false);
    }
    // Pull transport (ADR 0106): the coordinator relays only this compact
    // envelope; the reviewer pulls and verifies its work order itself.
    const identity = {
      workOrderRef: `review:${repo}#${pr}:${gate}:${headSha}:${scope}`,
      workOrderDigest: workOrderDigest(workOrder),
      executionIdentity: `${roundId}-u${emitted.length}`,
    };
    // An over-cap envelope or unreadable record throws to the CLI wrapper (exit 2).
    let dispatchPrompt;
    try {
      dispatchPrompt = await publishExecution({ tmpRoot: path.resolve(tmpRoot), identity });
    } catch (err) {
      if (!(err instanceof WorkOrderRefusal)) throw err;
      return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}`, recovery: "re-run the emission: an execution_index_collision means another unit already holds the identity, and a new round mints new identities" }, false);
    }
    // The dispatch-prompt record binds the compact reference the reviewer receives.
    const recordPath = dispatchPromptLayoutRecordPath(tmpRoot, scope, headSha);
    const record = JSON.parse(await readFile(recordPath, "utf8"));
    await writeFile(recordPath, `${JSON.stringify({ ...record, compactReference: identity }, null, 2)}\n`, "utf8");
    emitted.push({
      name: unit.name, scope, angles, group: unit.group, budget, budgetBasis, promptPath: result.promptPath, promptBytes, sectionBytes: result.sectionBytes,
      ...identity, materializationHash: materializationHash(promptText), dispatchPrompt, workOrder,
    });
  }

  // GATE-EXEC-FANOUT-DISPATCH-EMIT: success-only persist of the emitted round
  // plan at this point — every refusal/error return above already left the
  // plan in the state the keyed-plan rm comment above names (ABSENT, except
  // its listed exceptions), so a re-run at the same key either finds no
  // stale plan or the deliberately restored one, never a FAILED one. A
  // re-run at the same key overwrites deterministically (the same
  // round). Two gates at one head write distinct files by path construction.
  // The persist is unconditional on the
  // success path (--pending/--jq/--silent shape stdout only); the --jq filter
  // is syntax-preflighted BEFORE this write, so a post-persist jq failure is
  // limited to data-dependent evaluation errors against a successfully emitted
  // round. A failed persist
  // is an IO failure and takes the module's formatCliError/exit-2 tier, matching
  // the suffix-write catch block directly above — exit 1 stays reserved for
  // plan-semantics refusals.
  //
  // Final-emission failure (Copilot review round 5): a data-invalid but
  // syntactically valid filter (e.g. `.count | length` — a number is not a
  // valid `length` input) makes finish() exit 2 AFTER the plan was persisted,
  // and a throw is the same tier. That leaves a key-valid plan from a FAILED
  // invocation that a later fan-in key-check would accept as this round's —
  // the exact stale-plan hazard the keyed-plan rm protects every earlier
  // refusal against. Remove the plan (ENOENT-tolerant force rm) on either
  // failure shape, then propagate the exit-2/throw unchanged. Only the final
  // success emit runs after the persist, so guarding here (rather than around
  // each earlier finish call, all of which run before the persist) is the one
  // complete seam.
  // GATE-EXEC-BODY-ONLY-RERUN: the plan stamps a body-only rerun. A --pending emission that resumes a round (the prior plan's roundId differs from the latest ledger's)
  // keeps that plan's stamp. An equal roundId or an absent prior plan starts a round. An unreadable prior plan or a missing roundId gives no stamp.
  const startsBodyOnlyRerun = () => isBodyOnlyRerun({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot }, { repoRoot: process.cwd(), bodySha256: currentPrBodySha256, operatorClosed });
  let bodyOnlyRerun = false;
  if (priorText === null) bodyOnlyRerun = !priorReadFailed && await startsBodyOnlyRerun();
  else if (priorPlan !== null && !priorReadFailed) {
    const logs = await readClosedPriorRoundLogs({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot }, { repoRoot: process.cwd(), includeRetainedCurrentHead: true, includeLiveCurrentHead: true });
    const latestId = logs.filter((log) => String(log.headSha).trim().toLowerCase() === headSha.toLowerCase()).at(-1)?.roundIdentity?.roundId;
    if (latestId && priorPlan.roundId) bodyOnlyRerun = priorPlan.roundId === latestId ? await startsBodyOnlyRerun() : priorPlan.bodyOnlyRerun === true;
  }
  // Every gate artifact persists pr as a number, like write-gate-context.mjs.
  const payload: Record<string, unknown> = { ok: true, gate, headSha, repo, pr: Number(pr), pending: pendingOnly, roundId, count: emitted.length, maxConcurrent, ...(unitBound !== REVIEWER_UNIT_MAX_ANGLES ? { unitBound } : {}), units: emitted };
  if (bodyOnlyRerun) payload.bodyOnlyRerun = true;
  if (preApprovalVerificationId) payload.preApprovalVerificationId = preApprovalVerificationId;
  if (retiredRound) payload.retiredRound = retiredRound;
  if (carryProof !== undefined) payload.carried = carryProof;
  const planPath = buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot });
  // Units of the prior plan whose angles all completed in this round and are not re-emitted keep their fan-in
  // provenance: they stay in the persisted plan, marked resumed, but never in the dispatch list printed above.
  const completedAngles = new Set([...(artifact.fanout?.preflight?.completedAngles ?? []), ...liveCompleted]);
  const persistedUnits = mergePriorUnits({ gate, headSha, priorPlan, emitted, completedAngles, bodyOnlyRetired, deliveredPrior, unitBound });
  const groupByScope = new Map(persistedUnits.map((unit) => [unit.scope, unit.group]));
  for (const unit of emitted) if (groupByScope.has(unit.scope)) unit.group = groupByScope.get(unit.scope);
  const persistedPayload = persistedUnits.length > emitted.length ? { ...payload, units: persistedUnits, count: persistedUnits.length } : payload;
  try {
    await mkdir(path.dirname(planPath), { recursive: true });
    const persistedText = `${JSON.stringify(persistedPayload, null, 2)}\n`;
    await persistPlan(planPath, persistedText, "utf8");
    // Every successful emission, pending or not, refreshes the sidecar so a later --pending run never falls back to an older plan.
    await writeFile(priorPlanSidecar, persistedText, "utf8").catch(() => {});
  } catch (err) {
    try {
      await rm(planPath, { force: true });
    } catch {
      // Best-effort clear only — never mask the original persist failure.
    }
    return failAfterRetirement(err);
  }
  try {
    const result = finish(payload, true);
    // finish() returning 2 is emitResult's data-dependent jq-error path (exit
    // 2, distinct from the ok predicate's 0/1): the just-persisted plan came
    // from this FAILED emission and must not survive for a later fan-in to
    // consume. ENOENT-tolerant force rm; a clear failure never masks the
    // exit-2.
    if (result === 2) {
      try {
        await rm(planPath, { force: true });
      } catch {
        // Best-effort clear only — never mask the exit-2.
      }
    }
    return result;
  } catch (err) {
    // A throw from the final emission is the same failure tier: the persisted
    // plan must not survive it. Best-effort clear; never mask the throw.
    try {
      await rm(planPath, { force: true });
    } catch {
      // Best-effort clear only — never mask the original emit failure.
    }
    throw err;
  }
}

if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
