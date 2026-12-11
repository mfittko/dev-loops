#!/usr/bin/env node
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readSealed } from "./_gate-artifact-seal.mjs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { requireAbsolutePlanFilePath, validateCarryForwardPlanShape, validateZeroUnitCarryProof, verifyCarryForwardPlanIdentity } from "./_carried-angles.mjs";
import { angleReviewSurface } from "@dev-loops/core/loop/gate-carry-forward";
import { VERIFIED_ITEMS_ANGLES, baseAngleName } from "@dev-loops/core/loop/gate-fanin";
import { parseArgs } from "node:util";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parseCliTokens } from "../_cli-primitives.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { gateScopePrefix, LIFECYCLE_GATES, normalizeGate } from "./_gate-names.mjs";
import { HEAD_SHA_RE, VALID_SCOPE_RE, dispatchPromptLayoutRecordPath } from "./record-dispatch-prompt-layout.mjs";
import { WORKER_RULE_BLOCK, WorkOrderRefusal, materializationHash, publishExecution, renderTemplatePullRead, verifyPullReceipt, verifyPulledResult, workOrderDigest } from "./_work-order-protocol.mjs";
import { pinRoleTemplate } from "./_role-template.mjs";
import { buildCarryForwardPlanPath, buildGateContextPath, buildGateEmitPlanPath, buildGateReviewsDir, mapGateToConfigKey, parseDiffFileBlocks, readCompletedAnglesForHead, readsPrBody, renderRequiredReadLine } from "./write-gate-context.mjs";
import { classifyFile } from "@dev-loops/core/analysis/diff-analyzer";
import { buildLogPath } from "./write-gate-findings-log.mjs";
import { isQuarantinedHead, latestQuarantineMs, logWrittenMs } from "./_gate-quarantine-cutoff.mjs";
import { retireStaleRound } from "./_stale-round-retirement.mjs";
import { resolveGateArtifactTmpRoot } from "../loop/_repo-root-resolver.mjs";
import { composeAndRecordReviewerPrompt } from "./compose-reviewer-prompt.mjs";
import { loadDevLoopConfigStrict, resolveClassifyRules, resolveGateConfig, resolveFanoutEffectiveConcurrency, resolveFanoutSequential, resolveGateAngleContract, resolveReviewerRole } from "@dev-loops/core/config";
import { PROHIBITED_REVIEWER_OPERATIONS, REVIEWER_UNIT_BUDGET, REVIEWER_UNIT_BUDGET_CAP, REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE, REVIEWER_UNIT_MAX_ANGLES, computeReviewerUnitBudget, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { preFanoutCiObservation } from "../loop/_coordinator-handback.mjs";
import { OperatorFocusRefusal, operatorFocusDigestEntry, readOperatorFocusFile, renderOperatorFocusSection } from "../loop/_operator-focus.mjs";
import { configuredFanoutGroupNames, dispatchUnitScope, expandDispatchUnits, normalizeUnitAngles, sanitizeScopeSegment } from "./_dispatch-units.mjs";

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
a per-unit angle-suffix that carries each angle's persona and prompt, resolved
here via resolveReviewerRole against the merged .devloops and shipped defaults.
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
                               receipt and a post-pull result per angle). A unit with no prior
                               plan entry, no matching receipt or no post-pull result stays
                               pending. When every pending unit is dropped the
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
                               unit work-order digest (GATE-EXEC-OPERATOR-FOCUS). Items are validated and not used.
  --ci-file <path>             The CI wait result JSON the coordinator read immediately before this fan-out (GATE-EXEC-GATE-COORDINATOR).
                               Required for --gate draft_gate unless gates.draft.requireCi is false: without it the run refuses
                               with { ok: false, refusal: "ci_file_required", error, recovery } and emits no units.
                               CI that is not settled green (ciStatus "success") at --head-sha refuses with { ok: false,
                               refusal: "ci_not_green", observation: "ci_not_green", nextAction: "wait_for_ci"|"fix_ci_failure",
                               ciStatus, error, recovery } and emits no units. A missing, unreadable or non-JSON file is a
                               usage error (exit 2) that names the path, and an empty value is one too.
  --tmp-root <path>            The tmp/ directory the round's gate-context
                               artifacts live under (default: process.cwd()/tmp;
                               must match the write-gate-context.mjs call).
Output (stdout, JSON):
  { "ok": true, "gate": "...", "headSha": "...", "repo": "...", "pr": "...",
    "pending": <true|false>, "roundId": "...", "count": <n>, "maxConcurrent": <n>, "unitBound": <n>, "units": [ { "name": "...", "scope": "...", "angles": ["..."], "group": <name|null>,
      "budget": { "maxToolCalls": <n>, "maxModelTurns": <n>, "maxAngles": <n> }, "budgetBasis": { "scope": "none|docs-only|full", "files": <n>, "changedLines": <n> }, "promptPath": "...",
      "workOrderRef", "workOrderDigest", "materializationHash", "executionIdentity", "dispatchPrompt",
      "promptBytes": <n>, "sectionBytes": { "prefix": <n>, "volatile": <n>, "suffix": <n> },
      "workOrder": { "role", "target", "operation", "roundIdentity", "headSha", "configSha256", "assignedAngles",
        "angleInstructions": [ { "angle": "...", "persona": "...", "prompt": "..." } ],
        "requiredReads", "outputRefs", "executionRules" } } ] }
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
  plan is REMOVED at the start of the run, so any refusal or error leaves NO
  plan file on disk even when an earlier successful run at the same key wrote
  one; a failed persist exits 2 (a persist failure is an IO failure, not a
  plan-semantics refusal).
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
     carries an inline "diff --git" line, a draft_gate run has no --ci-file
     (ci_file_required), the --ci-file result is not settled green at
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

// Human phrasing for each PROHIBITED_REVIEWER_OPERATIONS kind. The RENDERED
// SET is still driven off the array (buildAngleNamingSuffix below maps over
// it), so an unmapped kind still renders (via the fallback) rather than
// silently vanishing from the prompt — this dict only supplies wording, never
// which kinds appear.
const PROHIBITED_OPERATION_INSTRUCTIONS = {
  poll_pr_state: "do not poll PR state",
  poll_ci_state: "do not poll CI state",
  poll_copilot_state: "do not poll Copilot state",
  network_status_probe: "do not invoke network status probes",
  rerun_validation: "do not rerun validation",
  inspect_orchestration_runtime: "do not inspect orchestration runtime internals",
  review_unassigned_angle: "do not review unassigned angles",
};

/**
 * Hard ceiling (bytes) for one emitted reviewer work order: prefix + volatile
 * tail + angle suffix. Bulk evidence is referenced through requiredReads, so a
 * prompt over this ceiling means evidence leaked inline; the emitter refuses it.
 */
export const REVIEWER_WORK_ORDER_MAX_BYTES = 30 * 1024;

/** The reviewer widening rule, stated in every work order's execution rules. */
export const REVIEWER_WIDENING_RULE = "requiredReads are the default context, not a ceiling. You MAY read further code, spec, contracts or prior findings when a concrete dependency or ambiguity requires it, and record in the `contextWidened` result field only the widened reads that moved your judgment";

/**
 * The fixed `verifiedItems` instruction appended to the suffix of any unit that
 * carries the acceptance-criteria or pr-checklist angle (keyed on angle
 * membership, never on the unit name or shape). Independent of the configured
 * focus prompt. upsert-checkpoint-verdict ticks exactly these labels.
 */
export const REVIEWER_VERIFIED_ITEMS_INSTRUCTION = "Verified items: in the findings artifact of each `acceptance-criteria` or `pr-checklist` angle you review, list in the optional `verifiedItems` string array the exact trimmed label of every PR-body Acceptance criteria or Definition of done checklist item, and every item of the linked issue's Acceptance criteria checklist when one exists, that you verified at this head. Copy each label verbatim from its checklist line. Omit every item you did not verify: the pre_approval_gate ticks only the listed labels, and an unlisted item stays unchecked and blocks. Never put `verifiedItems` on any other angle's artifact";

/**
 * The deterministic angle-suffix for a dispatch unit: it NAMES the unit's
 * angle(s), carries each angle's resolved persona and focus prompt
 * (`angleInstructions`, resolved by the emitter via resolveReviewerRole), any
 * unit-scoped required read (a scoped evidence variant), and the bounded
 * reviewer contract (the unit's computed budget, assigned-angles-only scope,
 * PROHIBITED_REVIEWER_OPERATIONS, and the escape hatch for BOTH ways a unit
 * can fail its bound — budget exhaustion or incomplete angle coverage,
 * mirroring enforceReviewerUnitBound's own two REVOKE conditions in
 * reviewer-unit-bound.mjs) so a reviewer never has to consult the primitive
 * directly to learn its own bound. The budget/prohibited numbers are read
 * from the primitive, never hard-coded, so this text can't drift from
 * reviewer-unit-bound.mjs. Pure: generates no new unit/scope names, only
 * references unit.angles/unit.name. The escape-hatch invocation it names is
 * described with PLACEHOLDERS the reviewer fills from values it already has
 * (self-reported coverage/consumption, and the head SHA / findings directory
 * named earlier in the briefing) — it never interpolates a concrete angle
 * name (or any other free-form value) into the shell-command text, since an
 * angle name is only required to be a non-empty string and could otherwise
 * carry shell metacharacters into a copy-pasted command. The only literals it
 * interpolates are the unit budget's integer limits. It also states the
 * unit's own emitted `scope` (from dispatchUnitScope) as the exact `--scope`
 * value for the mandatory verify-fresh-review-context.mjs sentinel named in
 * the invariant prefix, verbatim — the reviewer never derives it from the
 * unit name, which for an auto-chunk unit would carry `:`/`+` that
 * VALID_SCOPE_RE rejects. The caller MUST pass a scope already validated
 * against VALID_SCOPE_RE — main validates the emitted scope before calling
 * this — so this function does not itself re-validate the scope shape, but
 * it DOES fail closed if `scope` is missing entirely (not a non-empty
 * string): omitting it would otherwise render the literal string `undefined`
 * into the `--scope` instruction handed to the reviewer, which would then be
 * silently wrong rather than caught.
 * @param {{ name: string, angles: string[] }} unit
 * @param {string} scope this unit's emitted dispatchUnitScope value, already
 *   validated against VALID_SCOPE_RE by the caller
 * @param {{ angle: string, persona: string, prompt: string }[]} angleInstructions
 * @param {{ kind: string, path: string, sha256?: string, bytes?: number, required: boolean }[]} [unitReads]
 *   unit-scoped required reads, rendered worktree-absolute from the cwd
 * @param {{ maxModelTurns: number, maxToolCalls: number }} [budget] this unit's
 *   computed budget (computeReviewerUnitBudget); the floor when absent
 * @param {boolean} [sameHeadRetry] true for a unit named by `--pending --retry-crashed <unit>`: the unit also passes `--same-head-retry` to the sentinel check
 * @returns {string}
 */
export function buildAngleNamingSuffix(unit, scope, angleInstructions = [], unitReads = [], budget = REVIEWER_UNIT_BUDGET, operatorFocus = null, unitBound = REVIEWER_UNIT_MAX_ANGLES, resolutionPaths = [], resolutionMerges = [], fullReviewPaths = [], sameHeadRetry = false, templatePullRead = "") {
  if (typeof scope !== "string" || scope.length === 0) {
    throw new TypeError(`buildAngleNamingSuffix requires a non-empty scope string, got ${JSON.stringify(scope)}`);
  }
  const angles = Array.isArray(unit?.angles) ? unit.angles : [];
  const list = angles.join(", ");
  const single = angles.length === 1;
  const header = single
    ? `## Your review angle: ${list}`
    : `## Your review angles (dispatch unit "${unit?.name}"): ${list}`;
  const scopeLine = `Dispatch scope: pass \`--scope ${scope}\` verbatim to the mandatory \`verify-fresh-review-context.mjs\` sentinel named in the briefing prefix above — this is your dispatch unit's exact emitted scope, never composed from the unit name.${sameHeadRetry ? " This is a redispatch of an unfinished unit: also pass `--same-head-retry` to that check, so a sentinel left by a crashed earlier run of this unit at the same briefing is replaced (a rebuilt briefing still refuses and names retirement)." : ""}`;
  const reads = unitReads.length > 0
    ? `Unit required read. It REPLACES the shared \`evidence\` read of the prefix's \`## Required reads\` for this unit: read this scoped evidence IN FULL instead of the shared evidence file, and verify its sha256 before judgment. Every other prefix read still applies:\n${unitReads.map((read) => renderRequiredReadLine(read, process.cwd())).join("\n")}\n\n`
    : "";
  // resolution_delta (issue 3284): the merge hand-resolved these files, so review their resolution hunks, not the whole diff of the carried surface.
  const resolutionCommand = resolutionMerges.map((m) => `git diff-tree --cc --no-ext-diff -p ${m}`).join("; ");
  const resolutionScope = resolutionPaths.length > 0
    ? `Resolution scope: this round re-reviews a base merge that hand-resolved conflicts. Review the resolution hunks of these files (${resolutionPaths.map((p) => JSON.stringify(p)).join(", ")}) first and report findings in them.${resolutionCommand ? ` The resolving merge commits are ${resolutionMerges.join(", ")}; read the resolution hunks with \`${resolutionCommand}\`. Findings outside those hunks are out of scope for the resolution files.` : ""}${fullReviewPaths.length > 0 ? ` Also review the PR hunks of these re-run files in full (${fullReviewPaths.map((p) => JSON.stringify(p)).join(", ")}); the resolution-hunk limit does not apply to them.` : ""} Widen only per the Widening rule below.\n\n`
    : "";
  const writeTool = "with the file-write tool (the `write` builtin, `Write` on Claude Code), never a shell write (redirect, heredoc, `tee`, or an inline script)";
  const body = single
    ? `Review this angle adversarially per your scoped angle-review mode, using the persona and focus prompt below. Write one findings artifact for this angle at its per-angle path ${writeTool}.`
    : `Review EACH angle below adversarially per your scoped angle-review mode, using its persona and focus prompt. Write one findings artifact PER ANGLE at its per-angle path, each ${writeTool}, never one merged artifact for the unit.`;
  const instructions = angleInstructions
    .map(({ angle, persona, prompt }) => `### Angle: ${angle} (persona: ${persona})\n${prompt}`)
    .join("\n\n");
  const prohibited = PROHIBITED_REVIEWER_OPERATIONS
    .map((kind) => PROHIBITED_OPERATION_INSTRUCTIONS[kind] ?? `do not perform ${kind}`)
    .join("; ");
  const verifiedItemsLine = angles.some((angle) => VERIFIED_ITEMS_ANGLES.has(baseAngleName(String(angle).trim())))
    ? `${REVIEWER_VERIFIED_ITEMS_INSTRUCTION}.\n`
    : "";
  const contract = `## Bounded reviewer contract
Budget: at most ${budget.maxModelTurns} model turns and ${budget.maxToolCalls} tool calls for this unit, computed from the size of the diff blocks in this unit's scope (doc and unparsed-path blocks for a docs-only unit, every block otherwise), plus ${REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE.maxModelTurns} model turns and ${REVIEWER_UNIT_BUDGET_PER_EXTRA_ANGLE.maxToolCalls} tool calls for each angle above ${REVIEWER_UNIT_MAX_ANGLES}, clamped at ${REVIEWER_UNIT_BUDGET_CAP.maxModelTurns} and ${REVIEWER_UNIT_BUDGET_CAP.maxToolCalls}.
Scope: review ONLY the angle(s) named above — reviewing an unassigned angle is prohibited. The one exception: also apply the Secret leaks check of the review agent's Review Focus (a prefixless secret in the diff, or a secret value written to a log, a file or a workflow output); it is never an unassigned angle.
Prohibited: ${prohibited}.
Widening: ${REVIEWER_WIDENING_RULE}.
${verifiedItemsLine}If you exceed this budget (more than ${budget.maxModelTurns} model turns or ${budget.maxToolCalls} tool calls) OR cannot finish reviewing every assigned angle within it, do NOT report clean — emit a durable blocked result via: dev-loops-run scripts/github/emit-reviewer-blocked.mjs --run <reviewed head sha> --head-sha <reviewed head sha> --angles <your assigned angles, comma-separated> --completed-angles <angles you finished> --model-turns <model turns you used> --tool-calls <tool calls you used> --max-model-turns ${budget.maxModelTurns} --max-tool-calls ${budget.maxToolCalls}${unitBound !== REVIEWER_UNIT_MAX_ANGLES ? ` --unit-bound ${unitBound}` : ""} --findings-dir <the per-angle findings directory named in the briefing prefix above>.`;
  return `${templatePullRead}${header}\n\n${scopeLine}\n\n${renderOperatorFocusSection(operatorFocus)}${resolutionScope}${reads}${body}\n\n${instructions}\n\n${WORKER_RULE_BLOCK}\n\n${contract}\n`;
}

/**
 * List the durable gate-findings-log heads for THIS gate at a head DIFFERENT
 * from the current one. A prior-round log is the deterministic signal that this
 * is not the gate's first round — independent of whether the driver passed
 * `--prev-head`, so a driver cannot evade the carry-forward step by omitting the
 * flag (the exact defect GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED prevents). Only draft_gate / pre_approval_gate
 * carry forward (the review gate has no resolver), so the caller guards this to
 * those gates. A non-empty result makes the current head a re-gate.
 *
 * FAIL-CLOSED on the scan: ENOENT (the findings-log directory does not exist)
 * genuinely means "no prior round" and returns the empty set. Any OTHER readdir
 * error (EACCES, ENOTDIR, …) is NOT proof of a first round — this is an
 * enforcement chokepoint, so it rethrows rather than fail-open to "not a re-gate"
 * and silently skipping the guard.
 * @returns {Promise<Set<string>>} lowercased full SHAs of prior findings-logs
 */
export async function listPriorFindingsLogHeads({ repo, pr, gate, headSha, tmpRoot }) {
  const dir = path.dirname(buildLogPath({ repo, pr, gate, headSha, tmpRoot }));
  const want = String(headSha).trim().toLowerCase();
  const prefix = `${gate}-`;
  const heads = new Set();
  const cutoff = await latestQuarantineMs({ repo, pr, gate, tmpRoot });
  let entries;
  try {
    entries = (await readdir(dir)).sort();
  } catch (err) {
    if (err?.code === "ENOENT") return heads;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(".json")) continue;
    const sha = entry.slice(prefix.length, -".json".length).toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(sha) || sha === want) continue;
    // Do NOT trust the filename alone: a stale or arbitrary `<gate>-<sha>.json`
    // in this directory must not count as a real prior round (that would let a
    // fabricated carry-forward marker naming a bogus prevHead satisfy the guard).
    // Require the file to be a genuine keyed findings-log whose OWN recorded
    // headSha matches the filename before counting it. A non-ENOENT read error
    // rethrows (fail-closed, like the readdir above); a missing/malformed/
    // identity-mismatched file is simply not a valid prior round and is skipped.
    let log;
    try {
      log = JSON.parse(await readSealed(path.join(dir, entry)));
      // A log written at or before the latest quarantine of this PR+gate no longer counts
      // (GATE-EXEC-FINDINGS-LOG-QUARANTINE): fail-safe, more review, never less.
      if (cutoff !== null && logWrittenMs(log, (await stat(path.join(dir, entry))).mtimeMs) <= cutoff) continue;
    } catch (err) {
      if (err?.code && err.code !== "ENOENT") throw err;
      continue;
    }
    // Validate the FULL ledger identity, not just headSha===filename: a foreign
    // or mislabeled findings-log whose recorded repo/pr/gate belongs to another
    // ledger must not count as a prior round for THIS invocation (its head could
    // otherwise satisfy a marker's prevHead membership check). A field that is
    // present must match; an absent field is tolerated (older ledger shape), and
    // the directory itself already segregates by repo/pr.
    if (!log || typeof log !== "object") continue;
    const recordedHead = typeof log.headSha === "string" ? log.headSha.trim().toLowerCase() : null;
    const recordedGate = typeof log.gate === "string" ? log.gate.trim() : null;
    const recordedRepo = typeof log.repo === "string" ? log.repo.trim().toLowerCase() : null;
    const recordedPr = log.pr;
    const identityOk = recordedHead === sha
      && (recordedGate === null || recordedGate === gate)
      && (recordedRepo === null || recordedRepo === String(repo).trim().toLowerCase())
      && (recordedPr === undefined || recordedPr === null || String(recordedPr) === String(pr));
    if (identityOk) heads.add(sha);
  }
  return heads;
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
function resolveUnitScopedReads(artifact, angles) {
  const scopes = new Set(angles.map((angle) => artifact?.angleScopes?.[angle] ?? "full"));
  const [scope] = scopes;
  if (scopes.size !== 1 || scope === "full" || !Array.isArray(artifact?.requiredReads)) return [];
  const entry = artifact.requiredReads.find((read) => read?.kind === "scoped-evidence" && read.scope === scope);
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
export function unitBudgetBasis(artifact, angles, diffBlocks, rules = null) {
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
  help: { type: "boolean", short: "h" },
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
};

export async function main(argv = process.argv.slice(2), { tmpRootDefault = path.join(process.cwd(), "tmp"), ledgerTmpRootDefault = resolveGateArtifactTmpRoot(process.cwd()), persistPlan = writeFile, roundId: injectedRoundId } = {}) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Lenient read first: a refusal must still remove the stale keyed emit plan, so the strict parse runs after that removal.
  const lenientParsed = parseArgs({ args: argv, options: FLAG_OPTIONS, allowPositionals: true, strict: false, tokens: true });
  const lenient = lenientParsed.values;
  const optionTokens = lenientParsed.tokens.filter((token) => token.kind === "option");
  // A flag-like next token is not a value: it maps to "" so the empty-value refusals fire before any filesystem step.
  const flagValue = (name) => (lenient[name] === undefined ? null : typeof lenient[name] === "string" && !lenient[name].startsWith("-") ? lenient[name] : "");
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

  let contextPath;
  try {
    contextPath = buildGateContextPath({ repo, pr, gate, headSha, tmpRoot });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // GATE-EXEC-FANOUT-DISPATCH-EMIT: clear the keyed
  // <gate>-<headSha>.emit-plan.json sibling (buildGateEmitPlanPath) at the
  // very START of the emission flow — BEFORE the gate-context artifact is
  // read/parsed — so literally every non-success exit after this point
  // (missing artifact, malformed/unparseable JSON, no fanout plan, zero
  // units, any per-unit refusal) leaves it ABSENT. Without this, a successful
  // earlier run at the same gate/head key survives a failed re-run, and a
  // later fan-in (which key-checks that file) can accept the stale plan as
  // this round's — the exact stale-plan hazard the key guard trusts this
  // path's freshness for. ENOENT on the rm is fine (no prior plan exists).
  // The success-only WRITE at the end of main is unchanged — this removes,
  // it does not pre-persist anything.
  // A --pending emission replaces the keyed plan with the pending units only. The prior plan is read first so
  // units that completed in an earlier wave of this round can stay in the persisted plan (see mergedUnits below).
  // The rm below destroys the plan, so the latest persisted plan bytes live in a sidecar the rm leaves alone, refreshed after
  // every successful emission: a refused run followed by a --pending run finds the latest prior units. fan-in never reads the sidecar.
  const priorPlanSidecar = `${buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot })}.prior`;
  let priorPlan = null;
  let priorText = null;
  if (pendingOnly) {
    priorText = await readFile(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), "utf8").catch(() => null)
      ?? await readFile(priorPlanSidecar, "utf8").catch(() => null);
    try {
      priorPlan = priorText === null ? null : JSON.parse(priorText);
    } catch {
      priorPlan = null; // a truncated or malformed prior plan contributes no resumed unit
    }
    if (priorPlan !== null) {
      try {
        await writeFile(priorPlanSidecar, priorText, "utf8");
      } catch (err) {
        // The rm below destroys the only readable copy, so refuse while no backup exists. This refusal precedes the rm,
        // so the previous keyed plan survives this failed run: the one exception to the start-of-flow removal above.
        process.stderr.write(`${formatCliError(err)}\n`);
        return 2;
      }
    }
  }
  // A full emission keeps the bytes it removes, so a retirement refusal (the round is live or has a verdict) can put the live round's plan back.
  const removedPlanText = pendingOnly ? null : await readFile(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), "utf8").catch(() => null);
  try {
    await rm(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), { force: true });
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // The round key is now known and its prior plan is gone, so every remaining
  // refusal — including an explicitly empty --jq value — leaves no stale plan.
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
  let retiredRound = null;
  const finish = (payload, ok) => emitResult(retiredRound && !ok ? { ...payload, retiredRound } : payload, { jq, silent, fields: strictValues.get("fields"), ok });
  // An exit-2 failure writes the error JSON to stderr; after a retirement it carries retiredRound too.
  const failAfterRetirement = (err) => {
    const cli = JSON.parse(formatCliError(err));
    process.stderr.write(`${JSON.stringify(retiredRound ? { ...cli, retiredRound } : cli)}\n`);
    return 2;
  };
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
    ({ config } = await loadDevLoopConfigStrict({ repoRoot: process.cwd() }));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }
  // The gate's own requireCi false (gates.draft or gates.preApproval) opts it out of the CI stop, as in gate coordination.
  const ciRequired = resolveGateConfig(config, gate === "draft_gate" ? "draft" : "preApproval").requireCi !== false;
  const waitCommand = `dev-loops-run scripts/github/wait-pr-checks.mjs --repo ${repo} --pr ${pr} --timeout 0`;
  if (ciRequired && gate === "draft_gate" && ciFileArg === null) {
    return finish({ ok: false, refusal: "ci_file_required", error: "GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing: a draft_gate fan-out needs --ci-file, the wait-pr-checks result read immediately before it", recovery: `Run ${waitCommand}, save its JSON to a file, then re-run this fan-out with --ci-file <that file>` }, false);
  }
  if (ciRequired && ciFileArg !== null) {
    let ci;
    try {
      ci = JSON.parse(await readFile(ciFileArg, "utf8"));
    } catch (err) {
      process.stderr.write(`${formatCliError(parseError(`--ci-file ${JSON.stringify(ciFileArg)} is not readable JSON (${err?.message ?? err}); save the wait-pr-checks.mjs result to that path`))}\n`);
      return 2;
    }
    const stop = preFanoutCiObservation(ci, headSha);
    if (stop) return finish({ ok: false, refusal: stop.observation, ...stop, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing: current-head CI is ${stop.ciStatus}, not settled green; stop and route ${stop.nextAction}`, recovery: `route ${stop.nextAction}, then re-run this fan-out with a fresh --ci-file once CI is settled green at --head-sha` }, false);
  }

  let artifact;
  try {
    artifact = JSON.parse(await readFile(contextPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") {
      return finish({ ok: false, error: `no gate-context artifact at ${JSON.stringify(contextPath)} — run write-gate-context.mjs for this (gate, headSha) first` }, false);
    }
    process.stderr.write(`${formatCliError(err)}\n`);
    return 2;
  }

  // --jq syntax preflight (Copilot review round 4): runs AFTER the keyed-plan
  // removal above (so an invalid filter still leaves the keyed plan ABSENT —
  // a prior successful run's stale plan must never survive a failed re-run)
  // but BEFORE any unit is composed and BEFORE the success-only plan persist,
  // so a syntactically invalid filter can never exit 2 with a freshly written
  // keyed plan on disk. emitResult's own data-dependent jq errors (e.g. `length`
  // on a scalar) stay at emit time, unchanged.
  const jqSyntaxError = preflightJqFilter(jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;

  const fanout = artifact?.fanout;
  if (!fanout || typeof fanout !== "object") {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — gate-context artifact at ${JSON.stringify(contextPath)} carries no fanout dispatch plan — re-run write-gate-context.mjs (a thin briefing with no --base emits no fanout plan)` }, false);
  }

  // GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED: on a re-gate head — a
  // durable findings-log for this gate exists at an EARLIER head — carry-forward
  // MUST have been consulted before any reviewer is dispatched.
  // resolve-angle-carry-forward.mjs records its plan (or a fail-closed
  // full-fallback marker) as the keyed <gate>-<headSha>.carry-forward-plan.json
  // sibling at the CURRENT head; its ABSENCE means the re-gate skipped the
  // resolver entirely and would re-fan every angle — the exact amplifier this
  // issue exists to prevent. Refuse to emit (no reviewer spawned) until the
  // resolver has run at this head. This is the earliest chokepoint (before the
  // wasted fan-out), chosen over the post-hoc ledger seam. Only the lifecycle
  // gates carry forward; the review gate has no resolver, so it never guards
  // here. Bind to the exported LIFECYCLE_GATES set (not a parallel inline
  // literal) so a future lifecycle gate is guarded automatically rather than
  // silently falling open — the same load-bearing derivation _gate-names.mjs
  // uses for GATE_NAMES.
  let resolutionDeltaPaths = [];
  let resolutionDeltaMerges = [];
  let resolutionDeltaFullPaths = [];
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
      if (planOk && Array.isArray(plan.resolutionDeltaPaths)) resolutionDeltaPaths = plan.resolutionDeltaPaths.filter((p) => typeof p === "string" && p.length > 0);
      if (planOk && Array.isArray(plan.resolutionDeltaFullPaths)) resolutionDeltaFullPaths = plan.resolutionDeltaFullPaths.filter((p) => typeof p === "string" && p.length > 0);
      if (planOk && Array.isArray(plan.resolutionDeltaMerges)) resolutionDeltaMerges = plan.resolutionDeltaMerges.filter((s) => typeof s === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(s));
      if (!planOk) {
        return finish({ ok: false, error: `GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED: refusing — a prior gate findings-log for ${gate} exists at an earlier head (this is a re-gate), but no valid carry-forward plan artifact (keyed to this repo/pr/gate/head with a prevHead naming a real prior round) is recorded at the current head ${headSha}. Run scripts/github/resolve-angle-carry-forward.mjs --repo ${repo} --pr ${pr} --gate ${gate} --prev-head <A> --head-sha ${headSha} from the current-head worktree before dispatch — the resolver records the plan this step requires.` }, false);
      }
    }
  }

  // --pending falls back to `groups` ONLY when pendingGroups is genuinely ABSENT
  // (an older artifact). A PRESENT-but-non-array pendingGroups is a malformed
  // plan and refuses — silently falling back would mask a broken plan and
  // re-emit the full set the caller explicitly did not ask for.
  let units;
  let liveCompleted = new Set();
  if (pendingOnly && fanout.pendingGroups !== undefined) {
    if (!Array.isArray(fanout.pendingGroups)) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — fanout.pendingGroups is present but not an array (malformed plan); re-run write-gate-context.mjs` }, false);
    }
    units = fanout.pendingGroups;
    // Drop a unit whose angles all have a terminal artifact written after the gate-context file was built.
    // Artifacts older than the context (a body-only rerun rebuilt it) are not trusted as finished.
    // The unit must also pass the join and fan-in check on its prior keyed plan entry: a matching pull receipt and a post-pull result for each angle.
    liveCompleted = new Set(await readCompletedAnglesForHead({ repo, pr, gate, headSha, tmpRoot, newerThanMs: (await stat(contextPath)).mtimeMs }, { repoRoot: process.cwd(), config }));
    const receiptTmpRoot = resolveGateArtifactTmpRoot(path.dirname(path.resolve(tmpRoot)));
    const priorEntries = priorPlan?.gate === gate && priorPlan.headSha === headSha && Array.isArray(priorPlan.units) ? priorPlan.units.filter((entry) => entry !== null && typeof entry === "object") : [];
    const entryDelivered = async (entry) => {
      const query = { receiptTmpRoot, role: "review", workOrderRef: entry.workOrderRef, workOrderDigest: entry.workOrderDigest, executionIdentity: entry.executionIdentity };
      const refs = entry.workOrder?.outputRefs ?? entry.outputRefs;
      const entryAngles = Array.isArray(entry.angles) ? entry.angles : [];
      if (!Array.isArray(refs) || refs.length !== entryAngles.length || !(await verifyPullReceipt(query)).ok) return false;
      return (await Promise.all(refs.map((resultPath) => verifyPulledResult({ resultPath, ...query })))).every((result) => result.ok);
    };
    const kept = [];
    for (const unit of units) {
      const unitAngles = normalizeUnitAngles(unit);
      const entries = priorEntries.filter((entry) => Array.isArray(entry.angles) && entry.angles.some((angle) => unitAngles.includes(angle)));
      const finished = unitAngles.length > 0 && unitAngles.every((angle) => liveCompleted.has(angle))
        && unitAngles.every((angle) => entries.some((entry) => entry.angles.includes(angle)))
        && (await Promise.all(entries.map(entryDelivered))).every(Boolean);
      if (!finished) kept.push(unit);
    }
    units = kept;
  } else {
    units = fanout.groups;
  }
  // A zero-unit pending plan is valid only when every original angle was
  // carried. Completed-only resumes and malformed empty plans still refuse;
  // fan-in independently verifies the carry proof before accepting findings.
  const carried = new Set(Array.isArray(fanout.preflight?.carriedAngles)
    ? fanout.preflight.carriedAngles.filter((angle) => typeof angle === "string").map((angle) => angle.trim().toLowerCase()) : []);
  // A context built at or before the latest quarantine may carry angles from a log that no longer counts
  // (GATE-EXEC-FINDINGS-LOG-QUARANTINE): refuse so it is rebuilt with every angle fresh.
  if (LIFECYCLE_GATES.includes(gate) && carried.size > 0) {
    const cutoff = await latestQuarantineMs({ repo, pr, gate, tmpRoot: ledgerTmpRoot });
    if (cutoff !== null && (await stat(contextPath)).mtimeMs <= cutoff) {
      return finish({ ok: false, error: `GATE-EXEC-FINDINGS-LOG-QUARANTINE: refusing — the gate-context artifact at ${JSON.stringify(contextPath)} carries angles but was built at or before the latest quarantine of this PR and gate; re-run resolve-angle-carry-forward.mjs, then rebuild the context without stale carried angles` }, false);
    }
  }
  const allCarried = pendingOnly && Array.isArray(fanout.groups) && fanout.groups.length > 0
    && fanout.groups.every((unit) => normalizeUnitAngles(unit).length > 0
      && normalizeUnitAngles(unit).every((angle) => carried.has(angle.trim().toLowerCase())));
  if (liveCompleted.size > 0 && Array.isArray(units) && units.length === 0 && !allCarried && priorText !== null) {
    // The start-of-flow rm deleted the keyed plan: restore it so fan-in still finds the round's units.
    try {
      await persistPlan(buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot }), priorText, "utf8");
    } catch (error) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — every pending unit already finished at this head and restoring the keyed emit plan failed: ${error.message}`, recovery: `Restore the keyed emit plan from its .prior sidecar, then run fan-in (consolidate-fanin.mjs).` }, false);
    }
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — every pending unit already finished at this head — nothing to dispatch`, recovery: "All pending units already finished at this head; run fan-in (consolidate-fanin.mjs) instead of another dispatch." }, false);
  }
  if (!Array.isArray(units) || (units.length === 0 && !allCarried)) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — fanout dispatch plan resolves zero units (${pendingOnly ? "pendingGroups" : "groups"}) — nothing to dispatch` }, false);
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
    } catch (error) {
      return finish({ ok: false, error: `${units.length === 0 ? "zero-unit carry proof" : "carry-forward plan file"} refused: ${error.message}`, recovery: "Pass --carry-forward-plan-file <keyed carry-forward-plan.json path> with the resolver's complete plan, or rebuild the context and dispatch every angle." }, false);
    }
  }
  let carryProof;
  if (units.length === 0) {
    try {
      const angles = fanout.groups.flatMap(normalizeUnitAngles);
      if (angles.some((angle) => angleReviewSurface(angle).kind !== "kinds")) {
        throw new Error("zero-unit plan cannot carry mandatory, always-run, or unknown angles");
      }
      carryProof = validateZeroUnitCarryProof(planFileProof, angles);
      // A proof resolved from a head whose log was quarantined no longer counts (GATE-EXEC-FINDINGS-LOG-QUARANTINE):
      // fail closed so the caller rebuilds the context and dispatches every angle.
      if (LIFECYCLE_GATES.includes(gate)) {
        const heads = [planFileProof?.prevHead, ...carryProof.map((entry) => entry.carriedFromHead)].filter((h) => typeof h === "string" && h.trim() !== "");
        for (const head of heads) {
          if (await isQuarantinedHead({ repo, pr, gate, tmpRoot: ledgerTmpRoot, prevHead: head })) {
            throw new Error(`GATE-EXEC-FINDINGS-LOG-QUARANTINE: the carry proof names quarantined head ${head}; re-run resolve-angle-carry-forward.mjs and dispatch every angle`);
          }
        }
      }
    } catch (error) {
      return finish({ ok: false, error: `zero-unit carry proof refused: ${error.message}`, recovery: "Pass --carry-forward-plan-file <keyed carry-forward-plan.json path> with the resolver's complete plan, or rebuild the context and dispatch every angle." }, false);
    }
  }
  // An angle-less resolved unit is a malformed plan: refuse rather than silently
  // contribute zero reviewers for it.
  for (const unit of units) {
    if (normalizeUnitAngles(unit).length === 0) {
      return finish({ ok: false, error: `dispatch unit ${JSON.stringify(unit?.name ?? unit)} carries no angles — malformed fanout plan` }, false);
    }
  }

  // Every multi-angle resolveFanoutGroups unit shares one reviewer, configured
  // group or auto-chunk bundle alike (see expandDispatchUnits); configuredGroupNames
  // is passed through only for split sub-unit name disambiguation.
  let configuredGroupNames;
  let maxConcurrent;
  try {
    if (carryProof !== undefined) {
      const alwaysRerun = resolveGateAngleContract(config, mapGateToConfigKey(gate)).mandatoryAngles;
      if (carryProof.some(({ angle }) => angleReviewSurface(angle, { alwaysRerun }).kind !== "kinds")) {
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
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-CAPACITY: refusing — fanout.effectiveConcurrency is present but not a positive integer (malformed plan); re-run write-gate-context.mjs` }, false);
  }
  const singleWave = gate !== "review";
  const perAngleMode = config?.gates?.fanout?.mode === "per-angle";
  // `plannedConcurrency !== undefined` preserves the fail-open boundary the
  // malformed-plan branch above documents: only a genuinely ABSENT field (a
  // pre-change artifact) skips the guard, while any PRESENT record whose emitted
  // units exceed this harness's bound refuses.
  if (singleWave && !resolveFanoutSequential(config) && !perAngleMode
    && plannedConcurrency !== undefined && dispatchUnits.length > maxConcurrent) {
    return finish({ ok: false, error: `GATE-EXEC-FANOUT-CAPACITY: refusing — the fanout plan emits ${dispatchUnits.length} dispatch units under a plan-time effective maxConcurrent ${plannedConcurrency}, above this harness's effective maxConcurrent ${maxConcurrent}; re-run write-gate-context.mjs under this harness so the round packs into one wave` }, false);
  }

  // Round-level work-order identity shared by every unit: the required reads
  // the context builder bound into the prefix, the merged-config hash, and the
  // absolute per-angle findings directory.
  const sharedReads = Array.isArray(artifact.requiredReads) ? artifact.requiredReads.filter((read) => read?.kind !== "scoped-evidence") : [];
  const configSha256 = createHash("sha256").update(JSON.stringify(config ?? {})).digest("hex");
  let operatorFocus = null;
  try {
    const focusFile = await readOperatorFocusFile(operatorFocusArg ? path.resolve(process.cwd(), operatorFocusArg) : undefined);
    if (focusFile?.round !== undefined) operatorFocus = { round: focusFile.round };
  } catch (err) {
    if (!(err instanceof OperatorFocusRefusal)) throw err;
    return finish({ ok: false, error: err.message }, false);
  }
  const findingsDir = path.resolve(buildGateReviewsDir({ repo, pr, gate, headSha, tmpRoot }));
  // Each unit's budget scales with the filtered diff it reads. A thin briefing
  // records no diff read, so every unit gets the floor.
  const diffReads = artifact.scope?.diffSource === "none" ? [] : sharedReads.filter((read) => read?.kind === "diff");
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
  let roleTemplate;
  try {
    roleTemplate = await pinRoleTemplate({ role: "review", tmpRoot });
  } catch (err) {
    if (!(err instanceof WorkOrderRefusal)) throw err;
    return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}`, ...(err.recovery ? { recovery: err.recovery } : {}) }, false);
  }
  let bodyOnlyRetired = null;
  // Issue 3416: a full emission mints a new round, so the undispatched or partial round at this head is retired first
  // (GATE-EXEC-ROUND-RETIREMENT). A --pending emission resumes the round and keeps it. A posted verdict is never retired, except a round of PR-body act items whose body changed (issue 3604, GATE-EXEC-BODY-ONLY-RERUN).
  if (!pendingOnly) {
    let stale;
    try {
      // Sentinels always live under <cwd>/tmp (verify-fresh-review-context); the round's findings and dispatch records follow --tmp-root;
      // a verdict marker may sit under --tmp-root, the ledger root or the main worktree's tmp.
      // The context's pr-body digest is the body this emission reviews: a posted round of PR-body act items that read an older body retires (issue 3604).
      const currentPrBodySha256 = artifact.requiredReads?.find((read) => read?.kind === "pr-body")?.sha256 ?? null;
      const bodyReadingUnits = dispatchUnits.filter((unit) => unit.angles.some((angle) => readsPrBody(angle, config))).map((unit) => ({ scope: dispatchUnitScope(gate, unit), angles: unit.angles }));
      stale = await retireStaleRound({ repo, pr, gate, headSha, tmpRoot: tmpRootDefault, findingsTmpRoot: tmpRoot, recordsTmpRoot: tmpRoot, verdictRoots: [...new Set([tmpRoot, ledgerTmpRoot, ledgerTmpRootDefault])], currentPrBodySha256, bodyReadingUnits });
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
      dispatchUnits = dispatchUnits.filter((unit) => stale.bodyOnlyScopes.includes(dispatchUnitScope(gate, unit)));
      // The kept units' entries of the removed plan stay in the persisted plan as resumed, so fan-in keeps their provenance.
      try {
        priorPlan = removedPlanText === null ? null : JSON.parse(removedPlanText);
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
  const emitted = [];
  const seenScopes = new Set();
  for (const unit of dispatchUnits) {
    const angles = unit.angles;
    const scope = dispatchUnitScope(gate, unit);
    if (!VALID_SCOPE_RE.test(scope)) {
      return finish({ ok: false, error: `derived scope ${JSON.stringify(scope)} for unit ${JSON.stringify(unit?.name)} is not a valid reviewer scope (alphanumeric/hyphen only)` }, false);
    }
    // sanitizeScopeSegment is lossy, so two distinct resolveFanoutGroups unit
    // names could collapse to one scope — which would silently overwrite a
    // sibling unit's prompt file and share its sentinel scope. Refuse instead.
    if (seenScopes.has(scope)) {
      return finish({ ok: false, error: `dispatch unit ${JSON.stringify(unit?.name)} derives scope ${JSON.stringify(scope)}, which collides with an earlier unit's scope — distinct units must dispatch under distinct scopes` }, false);
    }
    seenScopes.add(scope);
    const angleInstructions = [];
    for (const angle of angles) {
      const role = resolveReviewerRole(config, angle);
      if (typeof role.prompt !== "string" || role.prompt.trim().length === 0) {
        return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — angle ${JSON.stringify(angle)} (unit ${JSON.stringify(unit.name)}) has no resolvable prompt in the merged .devloops and shipped defaults; give it a prompt or disable it` }, false);
      }
      angleInstructions.push({ angle, persona: role.persona, prompt: role.prompt });
    }
    const unitReads = resolveUnitScopedReads(artifact, angles);
    const budgetBasis = unitBudgetBasis(artifact, angles, diffBlocks, resolveClassifyRules(config));
    const budget = computeReviewerUnitBudget({ ...budgetBasis, angles: angles.length, unitBound });
    const suffixPath = path.join(path.dirname(contextPath), `${gate}-${headSha}.angle-suffix-${scope}.txt`);
    try {
      await mkdir(path.dirname(suffixPath), { recursive: true });
      await writeFile(suffixPath, buildAngleNamingSuffix(unit, scope, angleInstructions, unitReads, budget, operatorFocus, unitBound, resolutionDeltaPaths, resolutionDeltaMerges, resolutionDeltaFullPaths, retryEmitted.has(unit), renderTemplatePullRead(roleTemplate, `${roundId}-u${emitted.length}`)), "utf8");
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
      return finish({ ok: false, error: `failed to compose reviewer prompt for unit ${JSON.stringify(unit?.name)} (scope ${scope}): ${result.reason}` }, false);
    }
    // Reference seeding: bulk evidence reaches the reviewer through
    // requiredReads, so an oversized prompt or an inline diff line means
    // evidence leaked into the work order. Refuse rather than relay it.
    const promptBytes = Buffer.byteLength(promptText);
    if (promptBytes > REVIEWER_WORK_ORDER_MAX_BYTES) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — the work order for unit ${JSON.stringify(unit.name)} (scope ${scope}, angles ${angles.join(", ")}) is ${promptBytes} bytes (prefix ${result.sectionBytes.prefix}, volatile ${result.sectionBytes.volatile}, suffix ${result.sectionBytes.suffix}), over the REVIEWER_WORK_ORDER_MAX_BYTES ceiling of ${REVIEWER_WORK_ORDER_MAX_BYTES}; shrink the oversized section: shorten the configured angle prompts or split the unit, and reference bulk evidence through requiredReads instead of inlining it` }, false);
    }
    if (/^diff --git /m.test(promptText)) {
      return finish({ ok: false, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — the work order for unit ${JSON.stringify(unit.name)} (scope ${scope}) carries inline diff text (a "diff --git" line); reference the diff through requiredReads instead` }, false);
    }
    const workOrder = {
      role: "review",
      roleTemplate,
      target: { repo, pr },
      operation: "gate",
      roundIdentity: { gate, headSha, prefixSha256 },
      headSha,
      configSha256,
      assignedAngles: angles,
      angleInstructions,
      requiredReads: unitReads.length > 0 ? [...sharedReads.filter((read) => read.kind !== "evidence"), ...unitReads] : sharedReads,
      outputRefs: angles.map((angle) => path.join(findingsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`)),
      executionRules: { budget, prohibited: PROHIBITED_REVIEWER_OPERATIONS, widening: REVIEWER_WIDENING_RULE },
      ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}),
    };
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
      return finish({ ok: false, refusal: err.refusal, error: `GATE-EXEC-FANOUT-DISPATCH-EMIT: refusing — ${err.message}` }, false);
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
  // plan at this point — every refusal/error return above already left NO plan
  // file (the start-of-flow rm removed any prior plan at this key before the
  // artifact was even read, so "leaves NO plan file" holds even across
  // re-runs). A re-run at the same key overwrites deterministically (the same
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
  // the exact stale-plan hazard the start-of-flow rm protects every earlier
  // refusal against. Remove the plan (ENOENT-tolerant force rm) on either
  // failure shape, then propagate the exit-2/throw unchanged. Only the final
  // success emit runs after the persist, so guarding here (rather than around
  // each earlier finish call, all of which run before the persist) is the one
  // complete seam.
  const payload = { ok: true, gate, headSha, repo, pr, pending: pendingOnly, roundId, count: emitted.length, maxConcurrent, ...(unitBound !== REVIEWER_UNIT_MAX_ANGLES ? { unitBound } : {}), units: emitted };
  if (retiredRound) payload.retiredRound = retiredRound;
  if (carryProof !== undefined) payload.carried = carryProof;
  const planPath = buildGateEmitPlanPath({ repo, pr, gate, headSha, tmpRoot });
  // Units of the prior plan whose angles all completed in this round and are not re-emitted keep their fan-in
  // provenance: they stay in the persisted plan, marked resumed, but never in the dispatch list printed above.
  const completedAngles = new Set([...(artifact.fanout?.preflight?.completedAngles ?? []), ...liveCompleted]);
  const emittedAngles = new Set(emitted.flatMap((unit) => unit.angles));
  const priorUnits = priorPlan?.gate === gate && priorPlan.headSha === headSha && Array.isArray(priorPlan.units) ? priorPlan.units.filter((unit) => unit !== null && typeof unit === "object") : [];
  const isResumed = (unit) => Array.isArray(unit.angles) && unit.angles.length > 0
    && unit.angles.every((angle) => (completedAngles.has(angle) || (bodyOnlyRetired !== null && !bodyOnlyRetired.includes(unit.scope))) && !emittedAngles.has(angle));
  // The prior unit order stays: the findings-log sibling check needs split-group parts adjacent and in order.
  const emittedByScope = new Map(emitted.map((unit) => [unit.scope, unit]));
  const mergedUnits = priorUnits.flatMap((unit) => (isResumed(unit) ? [{ ...unit, resumed: true }] : emittedByScope.has(unit.scope) ? [emittedByScope.get(unit.scope)] : []));
  const placed = new Set(mergedUnits.map((unit) => unit.scope));
  const persistedUnits = [...mergedUnits, ...emitted.filter((unit) => !placed.has(unit.scope))];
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
