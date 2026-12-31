#!/usr/bin/env node
/**
 * write-gate-context.mjs — context-builder handoff artifact writer.
 *
 * The gate-review context-builder (Phase 1 of the gate-review sub-loop) resolves
 * the dynamic review-angle set and writes a deterministic JSON handoff artifact
 * that the downstream fork fan-out reviewers consume: a deterministic path
 * builder, a writer, a reader for round-trip use, and the CLI entrypoint (`main`).
 *
 * Angle resolution is NOT re-implemented here. The single source of truth is
 * `resolveGateAnglesDynamic(config, gate, { diff })` from @dev-loops/core/config:
 * it honors the mandatory-angle floor and keeps the static pool when dynamic
 * resolution is disabled or no diff exists. This module only maps that
 * resolver's output (see `rationaleFromResolver`).
 *
 * The artifact records the resolved angle set + rationale + change scope
 * (branch, head SHA, touched files, acceptance-criteria pointer, validation
 * posture) so reviewers receive a stable, auditable briefing per head SHA.
 *
 * Path scheme mirrors write-gate-findings-log.mjs `buildLogPath`:
 *   <tmpRoot>/gate-context/<repo-slug>/pr-<N>/<gate>-<headSha>.json
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { OUT_OF_BAND_WRITE, readSealed } from "./_gate-artifact-seal.mjs";
import { closedFingerprints, readOperatorFocusFile } from "../loop/_operator-focus.mjs";

import { GATE_ANGLE_SCOPES, GATE_FULL_LABEL, findAngleEntry, loadDevLoopConfigStrict, resolveGateConfig, resolveClassifyRules, resolveFanoutGroups, resolveFanoutMaxConcurrent, resolveFanoutSequential, resolveFanoutEffectiveConcurrency, resolveFanoutSizeTier, resolveGateAngleContract, resolveGateAngleScope, resolveGateAnglesDynamic, resolveMaxAnglesPerGroup, resolveReviewerRole, resolveRoleModel } from "@dev-loops/core/config";
import { evaluatePrSizeBudget } from "../loop/check-size-budget.mjs";
import { angleReviewSurface } from "@dev-loops/core/loop/gate-carry-forward";
import { VERIFIED_ITEMS_ANGLES, baseAngleName, isFixerActItem, isOpenActItem, isPastRoundCap, listOpenActItems, orderAnglesByCatalog, pastCapBlockers, resolveFindingFile, resolveGateAngleCatalogKey, reviewerBudgetPreflight, scheduleFanoutWaves, validateAngleResult } from "@dev-loops/core/loop/gate-fanin";
import { anchorBaseRef, normalizeBaseBranch } from "../lib/anchor-base-ref.mjs";
import { checkBaseFreshness as checkBaseFreshnessDefault } from "../loop/pre-write-remote-freshness-guard.mjs";
import { FULL_HEAD_SHA_RE } from "../lib/head-sha.mjs";
import { HARNESS_VALUES, REVIEWER_UNIT_MAX_ANGLES, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
import { configuredFanoutGroupNames, dispatchUnitScope, expandDispatchUnits, packDispatchUnits, sanitizeScopeSegment } from "./_dispatch-units.mjs";
import { retireGateRound } from "./retire-gate-round.mjs";
import { bodyOnlySupersededDigest, buildLiveRoundRecovery, buildRetireCommand, findUnfinishedSentinels, isFinishedArtifact, readBoundRoundId, retireStaleRound } from "./_stale-round-retirement.mjs";
import { buildAngleRequestGroups, buildReviewDispatchPlan, filterDiffForInline, normalizeHarnessCapabilities, splitDiffIntoParts, DIFF_PART_MAX_BYTES, DIFF_PART_MAX_LINES } from "@dev-loops/core/loop/review-dispatch-plan";
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";
import { classifyFile, diffBlockPaths } from "@dev-loops/core/analysis/diff-analyzer";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { detectIssueRefinementArtifact, extractPrBodyChecklistLabels, findUnknownVerifiedItems } from "@dev-loops/core/loop/issue-refinement-artifact";
import { requireSpecFromBody, specDigestFromBody } from "@dev-loops/core/loop/spec-authority";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { CHECKPOINT_SENTINEL_PREFIX, isWithinDirectory } from "./verify-fresh-review-context.mjs";

import { parseNonNegativeInteger, parsePrNumber, requireTokenValue, runChild } from "../_cli-primitives.mjs";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { viewPr } from "./view-pr.mjs";
import { viewIssue } from "./view-issue.mjs";
import { buildAdjacentBundle } from "./build-adjacent-bundle.mjs";
import { GATE_NAMES, gateScopePrefix, normalizeGate, normalizeHeadSha } from "./_gate-names.mjs";
import { COPILOT_BODY_ANGLE } from "./_copilot-body-disposition.mjs";
import { SECOND_MODEL_ANGLE, SECOND_MODEL_LABEL } from "./_second-model-review.mjs";
import { normalizeCarriedAngleElements, parseCarriedAnglesJsonArray } from "./_carried-angles.mjs";
import { isCleanDraftVerdict } from "@dev-loops/core/loop/pr-gate-coordination";
import { declineClosedActFps, resolveLinkedIssuesFromPr, loadPrGateCoordinationContextReusingSnapshot } from "../loop/detect-pr-gate-coordination-state.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mjs";
import { buildGateArtifactPath, buildGateContextPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, buildLogPath, buildPreApprovalVerificationPath, prBodyReadSuffix } from "./_gate-artifact-paths.mjs";
import { gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "../loop/_repo-root-resolver.mjs";
import { collectFingerprints, fingerprintFinding, listPrReviews, normalizePriorItems } from "./_gate-finding-surface.mjs";
import { resolveAuthenticatedLogin } from "./post-gate-findings.mjs";
import { readReviewLedgerLine } from "./audit-review-marker-presence.mjs";
import { clusterFindings, clustersFromStampedIds, dedupeActListByCluster } from "@dev-loops/core/loop/finding-cluster";
import { FOCUS_FILE_SPENT_TEXT, OPERATOR_FOCUS_COMMANDS, ROUND_CAP_ONCE_RULE, decideCapRound, describeCapStop, describeGrantExit, isFocusFileSpent, isOperatorClearRound } from "@dev-loops/core/loop/review-round-cap";
import { readRoundGrant } from "@dev-loops/core/github/ask-merge-approval";
import { captureMainRelativeChangedFilesSince, isBaseOnlyMergeSince, normalizeBaseRef, parseChangedFiles, runGitCommand } from "../lib/git-delta.mjs";
import { existsSync } from "node:fs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";

/**
 * Up-front gate-ORDERING tripwire (pure). Given the target gate and the raw
 * coordination facts (the PR's draft state and whether the draft gate is
 * satisfied), return a refusal message for either ordering violation, else
 * null:
 *
 * - `pre_approval_gate` before the draft gate is satisfied (the PR is still
 *   draft, or no clean draft_gate verdict exists). Names run_draft_gate.
 * - `draft_gate` on a PR KNOWN to be non-draft (`isDraft === false`; an unknown
 *   draft state never refuses) whose draft gate is ALREADY satisfied. The caller
 *   passes the unfolded clean-draft-verdict fact here, matching the verdict
 *   post's `draftGateAlreadySatisfied` no-op. The
 *   draft gate is a historical boundary receipt, so a new ready head takes a
 *   Copilot re-request and a current-head pre_approval_gate instead. A
 *   non-draft PR WITHOUT a satisfied draft gate returns null: that is the
 *   sanctioned reconcile path (reconcile_draft_gate / run_draft_gate), where the
 *   verdict post temporarily converts the PR to draft to record the receipt.
 *
 * This is DELIBERATELY scoped to ordering preconditions that read only raw
 * draft-state + draft-gate evidence, never the run-context-specific
 * Copilot-cycle / internal-only / lightweight guards. Those stay
 * verdict-post-authoritative (the fail-closed backstop). It stops the
 * unambiguous cases before any reviewer fork, diff capture, or gate-context tmp
 * artifact is spent. `review` carries no ordering obligation and returns null.
 *
 * @param {{ gate: string, isDraft: boolean|undefined, draftGateSatisfied: boolean, repo: string, pr: number }} input
 * @returns {string|null}
 */
export function prematureGateOrderingRefusal({ gate, isDraft, draftGateSatisfied, repo, pr }) {
  if (gate === "draft_gate") {
    if (isDraft !== false || draftGateSatisfied !== true) return null;
    return `Refusing to build gate context for draft_gate on ${repo}#${pr}: the PR is already out of draft and its draft gate is satisfied (a historical boundary receipt), so draft_gate does not apply. For a new ready head, re-request Copilot review when the head answers Copilot findings, then run pre_approval_gate at the current head. Legal next actions: rerequest_copilot_review, run_pre_approval_gate.`;
  }
  if (gate !== "pre_approval_gate") return null;
  if (isDraft !== true && draftGateSatisfied === true) return null;
  const why = isDraft === true
    ? "the PR is still draft"
    : "no clean draft_gate verdict exists for this PR";
  return `Refusing to build gate context for pre_approval_gate on ${repo}#${pr}: ${why}, so the draft gate is not satisfied. Run the draft gate to clean and mark the PR ready for review before the pre_approval gate. Legal next action: run_draft_gate.`;
}

// Map the artifact gate name (draft_gate | pre_approval_gate) to the config
// gate key understood by resolveGateAnglesDynamic (draft | preApproval).
export function mapGateToConfigKey(gate) {
  if (gate === "draft_gate") return "draft";
  if (gate === "pre_approval_gate") return "preApproval";
  throw new Error(`Unknown gate: ${JSON.stringify(gate)} (expected draft_gate or pre_approval_gate)`);
}

const SPEC_OF_RECORD_DEPENDENT_ANGLES = ["acceptance-criteria", "pr-checklist", "pr-description"];
// The standalone review has no lifecycle gates, so it never resolves this angle.
const LIFECYCLE_ONLY_ANGLES = ["gate-evidence"];

/**
 * `review` angle resolution — a standalone gate with no config key of
 * its own: its resolved angle set is the UNION of both gates' configured
 * angle sets, computed via `resolveOperationAnglePool(config, "review")`
 * (`@dev-loops/core/loop/review-operation`, the shared operation-angle-pool
 * authority so this union and `gate resolve-role`'s membership check can
 * never drift) — the STATIC pool. A first or full round dispatches the whole
 * pool; only a follow-up round (ADR 2149, selectFollowUpAngles) narrows it with
 * the dynamic resolution of both lifecycle gates, carrying the rest.
 *
 * `acceptance-criteria`, `pr-checklist` and `pr-description`
 * — the angles that depend on a spec of record — are dropped from that union
 * only when both facts are DEFINITIVELY known false — the PR closes no issue
 * AND its own body carries no AC checklist; they are kept when either is
 * true (a linked issue is presumed to carry the real spec even unclassified;
 * a PR with its own AC checklist is its own spec-of-record). `hasClosingIssue`
 * is `undefined` (not `false`) when the caller never queried GitHub (e.g.
 * `--prefix-file` mode) — an unknown fact must never be coerced to "false",
 * so this fails CLOSED and keeps every angle.
 *
 * `gate-evidence` is always dropped: the standalone review has no lifecycle gates.
 *
 * `pr-checklist` is also dropped when both `hasFormalIssueSpec` (the single
 * closing issue's body passes `requireSpecFromBody`) and `hasFormalPrSpec`
 * (the PR description passes it) are definitively false. An unknown
 * (`undefined`) fact keeps it.
 *
 * @param {import("@dev-loops/core/config").DevLoopConfig} config
 * @param {{ hasClosingIssue: boolean|undefined, hasAcChecklist: boolean|undefined, hasFormalIssueSpec?: boolean, hasFormalPrSpec?: boolean }} facts
 * @returns {{ recommendedAngles: string[], skippedAngles: string[], reasons: Record<string,string>, dynamicAnglesActive: false, addedAngles: string[], addedReasons: Record<string,string> }}
 */
export function resolveReviewGateAngles(config, { hasClosingIssue, hasAcChecklist, hasFormalIssueSpec, hasFormalPrSpec }) {
  const union = resolveOperationAnglePool(config, "review");
  const provablyNoSpecOfRecord = hasClosingIssue === false && hasAcChecklist === false;
  const provablyNoFormalSpec = hasFormalIssueSpec === false && hasFormalPrSpec === false;
  const specDrops = provablyNoSpecOfRecord
    ? SPEC_OF_RECORD_DEPENDENT_ANGLES.filter((a) => union.includes(a))
    : provablyNoFormalSpec && union.includes("pr-checklist") ? ["pr-checklist"] : [];
  const lifecycleDrops = LIFECYCLE_ONLY_ANGLES.filter((a) => union.includes(a));
  const anglesToDrop = [...specDrops, ...lifecycleDrops];
  return {
    recommendedAngles: union.filter((a) => !anglesToDrop.includes(a)),
    skippedAngles: anglesToDrop,
    reasons: {
      ...Object.fromEntries(specDrops.map((a) => [a, provablyNoSpecOfRecord ? "no spec-of-record" : "no formal spec on the closing issue or PR description"])),
      ...Object.fromEntries(lifecycleDrops.map((a) => [a, "the standalone review has no lifecycle gates"])),
    },
    dynamicAnglesActive: false,
    addedAngles: [],
    addedReasons: {},
  };
}

/**
 * Map a resolveGateAnglesDynamic result into the persisted artifact fields.
 * Does NOT re-derive angles — it only reshapes the resolver's output.
 *
 * Angles present in `resolverResult.addedAngles` (additive selection)
 * are recorded with action 'added' (reason from `resolverResult.addedReasons`)
 * instead of 'kept'.
 *
 * @param {{ recommendedAngles: string[]|null, skippedAngles?: string[], reasons?: Record<string,string>, addedAngles?: string[], addedReasons?: Record<string,string>, dynamicAnglesActive?: boolean }} resolverResult
 * @returns {{ resolvedAngles: string[], rationale: Array<{angle: string, action: "kept"|"added"|"dropped", reason: string}> }}
 */
export function rationaleFromResolver(resolverResult) {
  const recommended = Array.isArray(resolverResult?.recommendedAngles)
    ? resolverResult.recommendedAngles
    : [];
  const skipped = Array.isArray(resolverResult?.skippedAngles)
    ? resolverResult.skippedAngles
    : [];
  const reasons = resolverResult?.reasons ?? {};
  const added = new Set(Array.isArray(resolverResult?.addedAngles) ? resolverResult.addedAngles : []);
  const addedReasons = resolverResult?.addedReasons ?? {};
  const dynamicActive = resolverResult?.dynamicAnglesActive === true;
  const keptReason = dynamicActive
    ? "selected by dynamic angle resolver"
    : "static pool (dynamic angle resolution inactive)";

  const rationale = [];
  for (const angle of recommended) {
    if (added.has(angle)) {
      rationale.push({
        angle,
        action: "added",
        reason: typeof addedReasons[angle] === "string" && addedReasons[angle].length > 0
          ? addedReasons[angle]
          : "added by dynamic angle resolver (catalog addition)",
      });
      continue;
    }
    rationale.push({ angle, action: "kept", reason: keptReason });
  }
  for (const angle of skipped) {
    rationale.push({
      angle,
      action: "dropped",
      reason: typeof reasons[angle] === "string" && reasons[angle].length > 0
        ? reasons[angle]
        : "not relevant to the change set",
    });
  }
  return { resolvedAngles: [...recommended], rationale };
}

const USAGE = `Usage: write-gate-context.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> [--harness <pi|claude|codex>] [--angles <json>] [--base <ref>] [--acceptance-criteria <pointer>] [--pr-body <text>] [--issue-body <text>] [--prefix-file <path>] [--validation-posture <text>] [--tmp-root <path>] [--operator-focus-file <path>]
Write a deterministic gate-review context-builder handoff artifact under tmp/ paths.
Required:
  --repo <owner/name>
  --pr <number>
  --gate <draft_gate|pre_approval_gate|review>
  --head-sha <sha>
Optional:
  --harness <pi|claude|codex> Active reviewer harness (default: active CLI harness).
  --angles <json>               JSON array of review-angle name strings. OPTIONAL: when omitted, angles resolve dynamically from the loaded config (.devloops) + the --base diff via resolveGateAnglesDynamic. When supplied, the list is a verbatim explicit override only when no proportionality floor fires, and a SECURITY_SENSITIVE_SEAM diff adds threat-model to the explicit set (draft round, or pre_approval round at a head where no draft round ran threat-model); a fired floor refuses it and continues with tier-or-best-effort selection. An empty list (\`[]\`) is refused (exit 1, no artifact written) at every entry point — the CLI dynamic path, this flag, and the exported writeGateContext API — because a gate-context bundle must carry at least one review angle; the non-empty verbatim/floor behavior is unchanged.
  --base <ref>                   Git ref to diff against (git diff <ref>...HEAD); a --base naming the PR base branch diffs against the fetched origin/<base>; any other bare branch uses origin/<branch> when that commit resolves. Explicit remote refs and revision expressions stay unchanged for the diff.  Populates scope.diffPath, scope.changedFiles, and adjacentCode (the full build-once bundle). Without it, the CLI emits an explicit thin briefing (scope.diffSource="none") — see skills/docs/gate-review-sub-loop-contract.md.
  Base freshness (every run, with or without --base): the PR's base branch (baseRefName) is fetched from origin (bounded, no prompt) and the PR head must contain it. A stale head refuses with base_stale_integrate_first, a failed fetch with base_fetch_failed, a --head-sha that is not a local commit with base_head_unresolved; each writes no artifact for pre_approval_gate, and a failed fetch or unresolved head writes none for draft_gate either. An unreadable PR base (base_unresolved) refuses on every gate, review included. The draft_gate (stale head only) and review gates record the non-current status in baseFreshness and continue. The artifact records baseFreshness {status, base} on every path.
  --acceptance-criteria <ptr>    Pointer to acceptance criteria (issue ref, doc path, URL); also used as the linked-issue label in the rendered briefing evidence file. OPTIONAL: when omitted, every of the PR's closing issue references is resolved, comma-joined and cross-repo-qualified (e.g. #1496, #1511 or owner/other#12) — an umbrella PR resolves all of them. The linked issues' bodies are fetched only when --issue-body is also omitted (see below). An unreadable PR or linked issue FAILS CLOSED (exit 1, no artifact written) rather than rendering absence. A whitespace-only value is treated as absent (resolves exactly as if the flag were omitted, never recorded as caller-provided).
  --validation-posture <text>    Short description of the validation posture. Refused (fails closed, never truncated) past 500 chars; keep details in --validation-results.
  --pr-body <text>               PR description text, written to the round-bound pr-body read. OPTIONAL: when omitted the live PR body is fetched from GitHub. An unreadable PR fails closed rather than rendering the PR as description-less. A whitespace-only value is treated as absent (the live body is fetched; a sentinel is rendered only when the resolved source genuinely has no content). A changed body digest at the same head re-runs every dispatch unit that holds a body-reading angle (an angle whose configured prompt or developer-checklist lines name the PR body or PR description, that declares \`readsPrBody\`, whose surface is always, that is a verifiedItems angle (acceptance-criteria, pr-checklist), or that has no config entry) and retires every finished pending unit with a live sentinel (GATE-EXEC-BODY-ONLY-RERUN), reported in the result field \`bodyOnlyRerun\` ({retired, retirementDir, scopes}). It refuses while a pending unit is in flight, when the PR closes no issue or, on the all-flags path, the body has no Closes, Fixes or Resolves keyword (the body is then treated as the spec of record and the rebuild fails closed) and live sentinels exist, except that a posted round whose open act items are all PR-body items (items the operator deferred or rejected left out) retires as a whole and every unit re-runs (reported in \`retiredRound\`), and under an abbreviated --head-sha when retirement needs the full head.
  --issue-body <text>            Linked-issue body text, inlined into the briefing evidence file under --acceptance-criteria's label. OPTIONAL: when omitted it is fetched from every of the PR's closing issue references (an umbrella PR closes several), but ONLY when --acceptance-criteria is also omitted — supplying --acceptance-criteria suppresses the issue-body fetch, so pass --issue-body too if the evidence file should still carry issue text. An unreadable linked issue FAILS CLOSED (exit 1, no artifact written) rather than rendering the section as absent; the bodies are omitted from the evidence file entirely when the PR closes no issue. A whitespace-only value is treated as absent (resolved/fetched exactly as if the flag were omitted).
  --prefix-file <path>           Record the EXACT BYTES of this file as the briefing-prefix record (<gate>-<headSha>.briefing-prefix.txt) instead of this module's self-rendered prefix — no rendering, no trailing-newline normalization. The emitted prefixHash is the sha256 of those exact bytes and the result/artifact report prefixMode:"file". For an orchestrator that already briefed reviewers with its OWN rendered prefix, this is what lets it record THAT byte sequence so verify-briefing-prefixes.mjs matches. Fails closed (exit 1) if the file is missing, unreadable, or empty. Skips the GitHub spec-of-record resolution (--pr-body/--issue-body/--acceptance-criteria) entirely — the recorded bytes come from this file, so a fetched PR/issue body could never reach them, and skips the label read too; the only GitHub read left in this mode is the PR base branch for the base freshness check (which also runs the base freshness git fetch origin and records baseFreshness; see Base freshness). A --gate review build with a closed ledger of another head also reads the PR reviews and the authenticated login, except with --verify-pre-approval; when one of these reads fails, the command exits 1 with prior_round_posting_unreadable and a rerun is the recovery. Omit for the default self-rendered prefix (prefixMode inline|pointer).
  --validation-results <path>    Path to the run-gate-validation.mjs artifact (GATE-EXEC-VALIDATION-RESOLUTION) recording this round's validation suites, run once for every reviewer of this gate pass to read instead of re-running. Resolved to an absolute path and recorded at scope.validationResultsPath, and appends a trailing "## Validation results at this head" section to the rendered briefing evidence file, bound by sha256 as an optional read (read field by field with jq; the sentinel still verifies its hash) (self-rendered mode only — ignored under --prefix-file, whose bytes are recorded verbatim). Fails closed (exit 1) if the file is missing or unreadable. Omit for no validation-results section (byte-identical to before this flag existed).
  --full-label                   The PR carries the gate:full label: dynamic angle resolution skips diff-class tier reduction (resolveGateTier returns gate_full_label) and resolves the untriered angle set. Only meaningful when --angles is omitted. When this flag is absent (and --prefix-file is not in use), the label is derived from the live PR via a labels read; a failed read fails closed to the untriered set. Under --prefix-file the label read is skipped (only the PR base branch read for the base freshness check remains, plus the PR reviews and login reads of a --gate review build with a closed ledger of another head, except with --verify-pre-approval), so the label cannot be derived and an omitted flag likewise fails closed to the untriered set (pass --angles to force a specific set there).
  --available-reviewers <n>      Harness remaining reviewer budget for the #1507 reviewer-budget preflight (non-negative integer). When supplied, the artifact's fanout.preflight reports whether the budget covers this round's dispatch units; on a shortfall, fanout.preflight.dispatch is false and the conductor MUST NOT spawn any reviewer (the shortfall is a resumable state — the artifact records it). Omit when the harness does not expose a budget; the preflight then proceeds (no shortfall can be proven).
  --carried-angles <json>        JSON array of angle-name strings CARRIED FORWARD from a prior clean head (mirrors consolidate-fanin.mjs's own --carried-angles vocabulary, minus its --carry-forward-plan-file proof check — the caller here IS the fail-closed carry-forward seam, resolve-angle-carry-forward.mjs, never a guess). Like consolidate-fanin.mjs's own mandatory-angle refusal, a name whose review surface always re-runs (a configured mandatory angle, or a hardcoded ALWAYS_INCLUDE evidence/security/description angle) fails closed (exit 1) rather than being honored. A dispatch group whose angles are all carried-or-already-complete (already-complete: a terminal (clean or findings_present) per-angle artifact that validateAngleResult accepts and that declares no carriedFromHead, already stamped for this head, scanned automatically — see readCompletedAnglesForHead) is excluded from fanout.preflight.requiredReviewers and pendingGroups, and a carried angle in a mixed group is stripped from it (recorded membership stays whole), so a head-bump re-gate does not over-count angles Phase 1.2 is about to carry. A wrong/stale value can only shrink the dispatch plan, never grow it past the true group count — it can under-dispatch, never over-spend the budget or fabricate findings for an angle that DID run: the configured-mandatory coverage check and the fail-closed merge check's clean current-head merge marker requirement catch an under-dispatched round ONLY when the wrongly-carried angle is a CONFIGURED mandatory angle — neither ever unions the hardcoded ALWAYS_INCLUDE set, so a wrong value naming only a non-mandatory, non-ALWAYS_INCLUDE angle under-dispatches with no mechanical refusal, visible only in the ledger's own carried-angle provenance (an ALWAYS_INCLUDE name is already refused at this CLI's own entry, above). A carried body-reading angle is dropped (it re-runs) when the PR body digest differs from the head's sticky baseline (\`prBodyBaselineSha256\`, kept in \`<gate>-<headSha>.pr-body-baseline\` beside the context so a failed write keeps it). Omit for today's full-count behavior (nothing excluded).
  --known-findings <path>        Default \`capture-review-threads.mjs --repo --pr\` output (every open or resolved thread, full bodies). The \`review\` gate lists only the threads the authenticated user opened and submitted (a pending draft review is left out) plus the open findings and not-addressed items of the previous posted ledger that no such thread covers (ADR 2149, ADR 4162). Rendered to the digest-keyed round-bound <gate>-<headSha>.known-findings-<digest12>.json and hash-bound as a required \`known-findings\` read (volatile tail and every work order; never the prefix) when at least one thread exists. Fails closed (exit 1) if unreadable or not that shape.
  --operator-focus-file <path>   GATE-EXEC-OPERATOR-FOCUS JSON with a fingerprint item carrying a decision for each act fingerprint of the latest effective closed round (draft_gate and pre_approval_gate only). Clears a round_cap_reached stop of the pre_approval_gate scoped final round for a set opened the first time. Deferred and rejected items also select the body-only rerun after a PR-body edit (GATE-EXEC-BODY-ONLY-RERUN).
  --verify-pre-approval         Require --base naming the fetched PR base for the full PR diff. Bind the review to the plan's exact angles and PR body, using the default artifact root and no suppression inputs.
  --tmp-root <path>              Root tmp directory. Omitted, the worktree-local gate-context
                                 bundle is written under the worktree's tmp/ while the prior-round
                                 findings-log ledgers are read from the MAIN worktree's tmp/ (the stable
                                 per-repo ledger location); an explicit path pins both. An explicit path that resolves outside the
                                 review worktree is refused before any write: the reviewer locality guard would block every reviewer.
Prior dispositions (no flag): every closed prior round of this gate on this PR (a findings-log ledger at any other head) contributes its reject/defer-disposed findings; the latest disposition of a finding wins. The cumulative list, scoped to angles re-running this round (not in --carried-angles), is written in full to <gate>-<headSha>.prior-dispositions.json and hash-bound as a required \`prior-dispositions\` read (a "do not re-raise" hint, skills/docs/gate-review-sub-loop-contract.md). A ledger that is unreadable, malformed, of a foreign identity, or not clean/findings_present contributes nothing; no usable ledger omits the read.
Output: the artifact summary on stdout. When the rebuild retired a stale round at this head it adds "retiredRound" ({ retirementDir, retired, sentinels, dispatchPromptRecords, findingsDirRetired }). A failure after that retirement carries the same key on stderr. An unchanged-prefix rebuild after a spec-decision stop with a changed spec retires nothing and adds "rejudge" ({ pinnedDigest }): the judge re-runs on the existing fan-in ledger (runbook step 3). A prefix-changing rebuild, or a changed PR body when the body is the spec, retires a posted PR-body-only round as a whole, so every unit reruns. The posted-verdict and live-round refusals of the stale-round retirement (exit 1) carry a "recovery" field with the runnable command or stop route. Any other round with a posted verdict, and any round with a live reviewer sentinel (no findings artifact newer than it), is refused, never retired.

${JQ_OUTPUT_USAGE}
`.trim();

function parseError(message) {
  return Object.assign(new Error(message), { usage: USAGE });
}

// Shared by the CLI's --angles parser AND writeGateContext's programmatic
// entrypoint (writeGateContext callers may pass options.angles
// directly, bypassing the CLI parser entirely): every angle name is validated
// and deduped through this ONE function, so both entrypoints fail closed with
// the same indexed message rather than the programmatic path silently
// accepting a non-string/blank angle that buildAngleRequestGroups would only
// reject AFTER the briefing prefix and volatile tail are already on disk.
function validateAngleList(parsed) {
  if (!Array.isArray(parsed)) {
    throw parseError("--angles must be a JSON array");
  }
  const trimmed = parsed.map((a, i) => {
    if (typeof a !== "string" || a.trim().length === 0) {
      throw parseError(`--angles[${i}] must be a non-empty string`);
    }
    return a.trim();
  });
  // Dedupe (first occurrence wins): a duplicated angle would otherwise mint
  // two dispatch units sharing one name downstream (resolveFanoutGroups),
  // which race the same reviewer-sentinel scope and per-angle artifact path.
  return [...new Set(trimmed)];
}

function parseAnglesJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw parseError("--angles must be valid JSON");
  }
  return validateAngleList(parsed);
}

export function parseWriteGateContextCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      harness: { type: "string" },
      "head-sha": { type: "string" },
      angles: { type: "string" },
      base: { type: "string" },
      "acceptance-criteria": { type: "string" },
      "validation-posture": { type: "string" },
      "pr-body": { type: "string" },
      "issue-body": { type: "string" },
      "prefix-file": { type: "string" },
      "validation-results": { type: "string" },
      "full-label": { type: "boolean" },
      "available-reviewers": { type: "string" },
      "carried-angles": { type: "string" },
      "known-findings": { type: "string" },
      "verify-pre-approval": { type: "boolean" },
      "tmp-root": { type: "string" },
      "operator-focus-file": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = {
    repo: undefined,
    pr: undefined,
    gate: undefined,
    harness: undefined,
    headSha: undefined,
    angles: undefined,
    rationale: [],
    base: null,
    acceptanceCriteria: null,
    validationPosture: null,
    prBody: null,
    issueBody: null,
    prefixFile: null,
    validationResultsPath: null,
    fullLabel: false,
    availableReviewers: null,
    carriedAngles: null,
    knownFindingsPath: null,
    // Default undefined (not "tmp") so an OMITTED --tmp-root reaches the
    // main-worktree ledger anchor at the prior-disposition read; every
    // worktree-local gate-context write site keeps its own `|| "tmp"` fallback,
    // and an explicit --tmp-root still overrides. A literal "tmp" default would
    // make the ledger-read fallback dead for the normal CLI path.
    tmpRoot: undefined,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw unknownArgumentError(token.value, parseError, { help: true });
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      return { help: true };
    }
    if (token.name === "repo") {
      const repo = requireTokenValue(token, parseError).trim();
      try {
        parseRepoSlug(repo);
      } catch (error) {
        throw parseError(error instanceof Error ? error.message : String(error));
      }
      options.repo = repo;
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "gate") {
      const gate = normalizeGate(requireTokenValue(token, parseError));
      if (!gate) throw parseError(`--gate must be one of: ${GATE_NAMES.join(", ")}`);
      options.gate = gate;
      continue;
    }
    if (token.name === "harness") {
      const harness = requireTokenValue(token, parseError).trim();
      if (!HARNESS_VALUES.includes(harness)) throw parseError(`--harness must be one of ${HARNESS_VALUES.join("|")} (got ${JSON.stringify(harness)})`);
      options.harness = harness;
      continue;
    }
    if (token.name === "head-sha") {
      const sha = normalizeHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError("--head-sha must be a 7-64 character hex SHA");
      options.headSha = sha;
      continue;
    }
    if (token.name === "angles") {
      options.angles = parseAnglesJson(requireTokenValue(token, parseError));
      continue;
    }
    if (token.name === "verify-pre-approval") {
      options.verifyPreApproval = true;
      continue;
    }
    if (token.name === "base") {
      const base = normalizeBaseRef(requireTokenValue(token, parseError));
      if (!base) throw parseError("--base must be a plausible git ref (no leading '-', no '..')");
      options.base = base;
      continue;
    }
    if (token.name === "acceptance-criteria") {
      // Whitespace-only counts as absent (same as omitting the flag): a caller-
      // provided pointer that carries no content must not suppress the GitHub
      // spec-of-record resolution, or the artifact would record a false spec
      // claim ("provided") with an empty pointer that still names the issue.
      const trimmed = requireTokenValue(token, parseError).trim();
      options.acceptanceCriteria = trimmed.length > 0 ? trimmed : null;
      continue;
    }
    if (token.name === "validation-posture") {
      options.validationPosture = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr-body") {
      // Whitespace-only counts as absent: a whitespace value must not trigger
      // the PR_BODY_ABSENT_SENTINEL render while short-circuiting the live-body
      // read — the sentinel may only appear when the resolved source genuinely
      // has no content.
      const raw = requireTokenValue(token, parseError);
      options.prBody = raw.trim().length > 0 ? raw : null;
      continue;
    }
    if (token.name === "issue-body") {
      // Whitespace-only counts as absent: it must not drop the linked-issue
      // section while the acceptance-criteria pointer still names the issue
      // (the exact indistinguishability ISSUE_BODY_ABSENT_SENTINEL exists to
      // prevent). Treating it as omitted lets resolution fetch the real body.
      const raw = requireTokenValue(token, parseError);
      options.issueBody = raw.trim().length > 0 ? raw : null;
      continue;
    }
    if (token.name === "prefix-file") {
      const trimmed = requireTokenValue(token, parseError).trim();
      if (trimmed.length === 0) {
        throw parseError("--prefix-file must not be empty/whitespace-only");
      }
      options.prefixFile = trimmed;
      continue;
    }
    if (token.name === "validation-results") {
      const trimmed = requireTokenValue(token, parseError).trim();
      if (trimmed.length === 0) {
        throw parseError("--validation-results must not be empty/whitespace-only");
      }
      options.validationResultsPath = trimmed;
      continue;
    }
    if (token.name === "full-label") {
      options.fullLabel = true;
      continue;
    }
    if (token.name === "available-reviewers") {
      const raw = requireTokenValue(token, parseError).trim();
      if (raw.length === 0) {
        throw parseError("--available-reviewers must not be empty/whitespace-only (pass a non-negative integer, or omit to leave the budget unexposed)");
      }
      // Shared helper (packages/core/src/cli/primitives.mjs): a strict
      // `/^\d+$/` match, so non-canonical spellings Number() would silently
      // accept ("0x10", "1e2", "+3", "3.0") are rejected here too.
      options.availableReviewers = parseNonNegativeInteger(raw, "--available-reviewers", parseError);
      continue;
    }
    if (token.name === "carried-angles") {
      // Mirrors consolidate-fanin.mjs's own --carried-angles vocabulary (JSON
      // array of non-empty angle-name strings) so the two CLIs agree on what
      // "carried" means. Unlike consolidate-fanin, no --carry-forward-plan-file
      // proof is required here: the caller is expected to be the fail-closed
      // carry-forward seam itself (resolve-angle-carry-forward.mjs's own
      // result), and a wrong/stale value can only shrink the dispatch plan
      // (never grow it): entry refusal below catches a mandatory/
      // ALWAYS_INCLUDE name, the coverage check catches a configured-
      // mandatory angle, and the merge check catches a stale current-head
      // verdict marker; a wrongly-carried non-mandatory angle under-dispatches
      // with no mechanical catch, traceable only through this artifact's own
      // carried-angle provenance.
      const raw = requireTokenValue(token, parseError);
      // Parse shared with consolidate-fanin.mjs's own --carried-angles flag
      // (issue 1782), so the two CLIs' accepted shape and wording can never
      // drift.
      options.carriedAngles = parseCarriedAnglesJsonArray(raw, parseError);
      continue;
    }
    if (token.name === "known-findings") {
      const trimmed = requireTokenValue(token, parseError).trim();
      if (trimmed.length === 0) {
        throw parseError("--known-findings must not be empty/whitespace-only");
      }
      options.knownFindingsPath = trimmed;
      continue;
    }
    if (token.name === "tmp-root") {
      options.tmpRoot = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "operator-focus-file") {
      const trimmed = requireTokenValue(token, parseError).trim();
      if (trimmed.length === 0) throw parseError("--operator-focus-file must not be empty/whitespace-only");
      options.operatorFocusFile = trimmed;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw unknownArgumentError(token.rawName, parseError, { help: true });
  }
  const missing = ["repo", "pr", "gate", "headSha"]
    .filter((k) => options[k] === undefined);
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  if (options.operatorFocusFile !== undefined && options.gate === "review") throw parseError("--operator-focus-file applies only to draft_gate and pre_approval_gate");
  return options;
}

// Deterministic artifact path for a gate-review context handoff — re-exported
// from the leaf path-scheme module (see its header for why the scheme must not
// live in either consumer). Exported for reuse by the fork fan-out reviewers so
// producer and consumer agree on the path.
export { buildGateContextPath };

// Deterministic per-angle findings-artifact directory a gate-review fan-out
// writes to (one `<angle>.json` per angle). Mirrors the path
// `consolidate-fanin.mjs` reads from. Exported for reuse by the same-head
// skip-completed resume scan.
export { buildGateReviewsDir };

// The body-only rerun set (GATE-EXEC-BODY-ONLY-RERUN) derives from the angle config: an angle is body-reading when its configured
// prompt or developer-checklist lines name the PR body or PR description, when its entry declares `readsPrBody: true`, when its surface is `always`, or when it is a
// verifiedItems angle (labels copied from the PR body checklists). An angle with no config entry fails closed to body-reading.
// Local to this path: angleReviewSurface keeps serving carry-forward.
const PR_BODY_PROMPT = /\b(?:PR|pull[ -]?request)(?:['’]s)?[\s-]+(?:body|bodies|description|descriptions)\b/i;
export function readsPrBody(angle, config) {
  const name = baseAngleName(String(angle).trim());
  if (angleReviewSurface(angle).kind === "always" || VERIFIED_ITEMS_ANGLES.has(name)) return true;
  // The same ungated lookup the dispatch emitter uses (resolveReviewerRole), so this check reads the entry.prompt the reviewer receives; the rendered checklist lines follow it, so they are tested with it.
  const entry = findAngleEntry(config, name);
  return !entry || entry.readsPrBody === true || PR_BODY_PROMPT.test([entry.prompt ?? "", ...(entry["developer-checklist"] ?? [])].join("\n"));
}

/**
 * AC3 — same-head skip-completed resume. Scan the per-angle findings
 * directory for this head and return the angle names that already have a terminal
 * artifact (verdict clean or findings_present; a blocked one is not terminal) stamped for this head. The preflight excludes groups whose angles are
 * all in this set, so a later session re-running the fan-out at the same head
 * dispatches only the shortfall (the groups not yet complete) instead of
 * restarting. A missing/empty directory (first round, or no prior partial run)
 * yields `[]` — the preflight then demands the full dispatch as before.
 *
 * Best-effort and fail-OPEN to `[]`: a read/parse error never blocks the gate
 * (the preflight proceeds with the full plan; the only consequence is re-review
 * of angles that were already complete — wasteful, not incorrect). This mirrors
 * the head-stamp compare `consolidate-fanin.mjs` uses (trim+lowercase).
 *
 * `repoRoot` is resolved the same way every sibling path in this module is
 * (defaults to `process.cwd()`, like every other `{ repoRoot }` runtime
 * option here) — never left to resolve against the caller's raw relative
 * `tmpRoot`, which would make the scan's result depend on the process's
 * working directory instead of the worktree being built for.
 *
 * When `prBodySha256` is given and differs from the pr-body read of the
 * previous context at this head (GATE-EXEC-BODY-ONLY-RERUN), the angles with
 * surface "always", the verifiedItems angles, contradiction-lens, scope and
 * correctness are not complete: they read the PR body, so they re-run (see
 * readsPrBody).
 *
 * An artifact that `validateAngleResult` rejects or that declares `carriedFromHead` is not complete (the fan-in refuses the same artifact).
 *
 * When `verifiedItemLabels` (the context's list) is given, an artifact with a `verifiedItems` entry outside it is not complete.
 *
 * @returns {Promise<string[]>} angle names with a terminal (clean or findings_present) artifact at this head
 */
export async function readCompletedAnglesForHead({ repo, pr, gate, headSha, tmpRoot = "tmp", prBodySha256 = null, newerThanMs = null, verifiedItemLabels = null }, { repoRoot = process.cwd(), config } = {}) {
  const priorBodySha256 = typeof prBodySha256 === "string" ? await readPriorPrBodySha256({ repo, pr, gate, headSha, tmpRoot }, { repoRoot }) : null;
  // A missing prior digest counts as changed: an always-angle artifact cannot be shown to have read this body.
  const bodyChanged = typeof prBodySha256 === "string" && priorBodySha256 !== prBodySha256;
  const dir = path.resolve(repoRoot, buildGateReviewsDir({ repo, pr, gate, headSha, tmpRoot }));
  const want = String(headSha).trim().toLowerCase();
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const completed = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    // newerThanMs: only artifacts written after that instant count (e.g. after the context was built).
    if (newerThanMs !== null && !((await stat(path.join(dir, entry)).catch(() => null))?.mtimeMs > newerThanMs)) continue;
    let parsed;
    try {
      parsed = JSON.parse(await readFile(path.join(dir, entry), "utf8"));
    } catch {
      continue;
    }
    if (validateAngleResult(parsed) === null && parsed.carriedFromHead === undefined && String(parsed.headSha ?? "").trim().toLowerCase() === want) {
      if (bodyChanged && readsPrBody(parsed.angle, config)) continue;
      // A verifiedItems entry outside the context's labels ticks nothing, so the unit re-runs (the fan-in refuses the same artifact).
      if (Array.isArray(verifiedItemLabels) && VERIFIED_ITEMS_ANGLES.has(baseAngleName(parsed.angle.trim())) && findUnknownVerifiedItems(parsed.verifiedItems, verifiedItemLabels).length > 0) continue;
      completed.push(parsed.angle);
    }
  }
  return completed;
}

/**
 * A same-head body edit also invalidates carried body-reading angles
 * (GATE-EXEC-BODY-ONLY-RERUN): a carried angle was proven on an earlier body, so
 * it is kept only while the pr-body digest still equals the head's sticky
 * baseline (the digest of the first context at this head, which later same-head
 * builds never overwrite). A missing baseline counts as changed, matching
 * readCompletedAnglesForHead.
 */
export async function dropBodyReadingCarriedAngles(carriedAngles, { repo, pr, gate, headSha, tmpRoot = "tmp", prBodySha256: bodySha256 = null }, { repoRoot = process.cwd(), config } = {}) {
  if (!Array.isArray(carriedAngles) || carriedAngles.length === 0 || typeof bodySha256 !== "string") return carriedAngles;
  const baseline = await readPrBodyBaselineSha256({ repo, pr, gate, headSha, tmpRoot }, { repoRoot });
  if (baseline === bodySha256) return carriedAngles;
  return carriedAngles.filter((angle) => !readsPrBody(angle, config));
}

/**
 * The body-aware angle state `main` reads: the angles with a terminal (clean or findings_present) artifact at this head and the carried
 * angles, each already adjusted for a changed PR body. A `--prefix-file` build carries no PR body, so it passes no digest.
 */
async function readBodyAwareAngleState({ repo, pr, gate, headSha, tmpRoot, prefixFile, prBody, issueBody, issueSections, carriedAngles, config }, { repoRoot }) {
  const verifiedItemLabels = resolveVerifiedItemLabels({ gate, prefixFile, prBody, issueBody, issueSections });
  const id = { repo, pr, gate, headSha, tmpRoot, ...(prefixFile ? {} : { prBodySha256: prBodySha256(prBody) }), ...(verifiedItemLabels ? { verifiedItemLabels } : {}) };
  return {
    completedAngles: await readCompletedAnglesForHead(id, { repoRoot, config }),
    carriedAngles: await dropBodyReadingCarriedAngles(carriedAngles, id, { repoRoot, config }),
  };
}

/**
 * The labels a `pre_approval_gate` reviewer may list in `verifiedItems`: every checked and unchecked AC and DoD row of the PR body plus
 * the AC checklist labels of each linked issue body the builder read. Undefined for any other gate and for a `--prefix-file` build,
 * which read no PR body, so the check stays off there.
 */
export function resolveVerifiedItemLabels({ gate, prefixFile, prBody, issueBody, issueSections }) {
  if (gate !== "pre_approval_gate" || prefixFile || typeof prBody !== "string") return undefined;
  const issueBodies = Array.isArray(issueSections) && issueSections.length > 0 ? issueSections.map((section) => section.body) : [issueBody];
  const issueLabels = issueBodies
    .filter((body) => typeof body === "string" && body !== ISSUE_BODY_ABSENT_SENTINEL)
    .flatMap((body) => detectIssueRefinementArtifact({ body }).acItems);
  return [...new Set([...extractPrBodyChecklistLabels({ body: prBody }), ...issueLabels])];
}

// The sticky baseline lives in its own file beside the context, so the failure path that removes the context file keeps it.
const buildPrBodyBaselinePath = (input) => buildGateArtifactPath({ ...input, suffix: ".pr-body-baseline" });

/**
 * The pr-body digest the head's first context recorded in its baseline file,
 * falling back to that context's `prBodyBaselineSha256` and its pr-body read; null when neither exists.
 */
export async function readPrBodyBaselineSha256(input, { repoRoot = process.cwd() } = {}) {
  const stored = (await readFile(path.resolve(repoRoot, buildPrBodyBaselinePath({ ...input, tmpRoot: input.tmpRoot || "tmp" })), "utf8").catch(() => "")).trim();
  if (/^[0-9a-f]{64}$/.test(stored)) return stored;
  const context = await readGateContext(input, { repoRoot }).catch(() => null);
  if (typeof context?.prBodyBaselineSha256 === "string") return context.prBodyBaselineSha256;
  return readPriorPrBodySha256(input, { repoRoot });
}

/**
 * The sha256 of the `pr-body` read recorded by the previous context at this
 * head, or null when there is no previous context or it records no such read.
 */
export async function readPriorPrBodySha256(input, { repoRoot = process.cwd() } = {}) {
  const context = await readGateContext(input, { repoRoot }).catch(() => null);
  const read = Array.isArray(context?.requiredReads) ? context.requiredReads.find((r) => r?.kind === "pr-body") : null;
  return typeof read?.sha256 === "string" ? read.sha256 : null;
}

// The sha256 of the newest pr-body read file of this head (every completed build rewrites its own), or null. A file-time tie takes a digest
// that differs from `current`, so it fails closed.
async function readNewestPrBodyReadSha256(input, current, { repoRoot }) {
  const dir = path.dirname(path.resolve(repoRoot, buildGateContextPath(input)));
  const prefix = path.basename(buildGateArtifactPath({ ...input, suffix: ".pr-body-" }));
  const names = await readdir(dir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const reads = await Promise.all(names.filter((name) => name.startsWith(prefix) && /^[0-9a-f]{12}\.md$/.test(name.slice(prefix.length))).map(async (name) => {
    const file = path.join(dir, name);
    return { mtimeMs: (await stat(file)).mtimeMs, sha256: createHash("sha256").update(await readFile(file)).digest("hex") };
  }));
  reads.sort((a, b) => b.mtimeMs - a.mtimeMs || Number(a.sha256 === current) - Number(b.sha256 === current));
  return reads[0]?.sha256 ?? null;
}

// Deterministic path for the FULL diff captured alongside the gate context
// artifact. Mirrors buildGateContextPath but with a `.diff` extension so
// scoped reviewers can read the entire change set (not just hunks). Exported
// for reuse by the fork fan-out reviewers.
export function buildGateDiffPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".diff" });
}

// Deterministic path for the rendered invariant briefing prefix
// (GATE-EXEC-BRIEFING-PREFIX): the byte-identical block every per-angle
// reviewer of this gate pass is seeded with, before their angle-specific
// suffix. Exported so the fan-out reviewers and
// `verify-fresh-review-context.mjs --prefix-file` agree on the path.
export function buildGateBriefingPrefixPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".briefing-prefix.txt" });
}

// Deterministic path for the referenced evidence file: the linked-issue bodies
// (the PR body is the separate round-bound pr-body read), a pointer to the filtered diff (never its bytes), the changed-files summary
// and the validation pointer. The briefing prefix binds it by sha256 in its
// `## Required reads` manifest; reviewers read it in full.
export function buildGateBriefingEvidencePath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".briefing-evidence.txt" });
}

// Deterministic path for a per-scope briefing companion file (AC3): a
// narrower slice of the same bundle for angles whose configured `scope` is
// not "full" (see GATE_ANGLE_SCOPES). `scope` must be a non-"full"
// GATE_ANGLE_SCOPES value (e.g. "changed-files" | "docs-only") — validated
// here since the shared internal builder has no scope-vocabulary awareness.
export function buildGateBriefingScopePath({ repo, pr, gate, headSha, scope, tmpRoot = "tmp" }) {
  if (scope === "full" || !GATE_ANGLE_SCOPES.includes(scope)) {
    throw new Error(`buildGateBriefingScopePath: scope must be a non-"full" GATE_ANGLE_SCOPES value, got ${JSON.stringify(scope)}`);
  }
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: `.briefing-${scope}.txt` });
}

// Deterministic path for the keyed emit-plan artifact
// (GATE-EXEC-FANOUT-DISPATCH-EMIT): emit-fanout-dispatch.mjs's own emitted
// round plan persisted as a keyed sibling of the gate-context bundle, so two
// concurrent emitters at different gates write distinct files by construction
// and a coordinator never hand-rolls a fixed-path stdout capture that collides
// across gates. Mirrors buildGateContextPath (same path-segment params); the
// body is the emitter's own result object, so the artifact is self-describing
// and key-stamped.
export { buildGateEmitPlanPath };

// Keyed sibling of the emit plan: consolidate-fanin.mjs's ledger object
// (verdict, findings, derived fan-out provenance) at the same round key.
export { buildGateFaninLedgerPath };

// Deterministic path for the keyed carry-forward plan artifact
// (GATE-EXEC-CARRY-FORWARD-PLAN-REQUIRED, `resolve-angle-carry-forward.mjs`):
// the resolver's own plan result persisted as a keyed sibling of the
// gate-context bundle at the CURRENT head (head B), so its mere presence is the
// deterministic proof that carry-forward was consulted before dispatch. The
// fan-out emitter refuses to spawn a reviewer on a re-gate head (a closed prior
// round of this gate exists at an earlier head) when this artifact is
// absent. Mirrors buildGateContextPath (same path-segment params); the body is
// the resolver's own result object (or a fail-closed full-fallback marker when
// the resolver refused), so the artifact is self-describing and key-stamped.
export function buildCarryForwardPlanPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".carry-forward-plan.json" });
}

// Issue 3647: the dispatch set is the head-resolved angles plus every mustRerun angle of this round's
// keyed carry-forward plan, so a mustRerun angle the head does not resolve is still dispatched. Both
// context builders call this; the fan-out emitter reads the resulting artifact. A missing, unreadable
// or foreign-keyed plan adds nothing. An added angle takes the configured angle's canonical casing; one with
// no resolvable prompt is skipped, because emit-fanout-dispatch refuses the whole round for it.
// Returns { angles, added, skipped }: the dispatch set and the base names the union added or skipped.
export async function unionMustRerunAngles(resolvedAngles, { repo, pr, gate, headSha, tmpRoot = "tmp", ledgerTmpRoot }, { repoRoot = process.cwd(), config } = {}) {
  const none = { angles: resolvedAngles, added: [], skipped: [] };
  if (gate === "review") return none;
  let plan;
  try {
    plan = JSON.parse(await readFile(path.resolve(repoRoot, buildCarryForwardPlanPath({ repo, pr, gate, headSha, tmpRoot })), "utf8"));
  } catch {
    return none;
  }
  const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
  if (plan?.ok !== true || !Array.isArray(plan.mustRerun) || !same(plan.repo, repo) || !same(plan.gate, gate) || !same(plan.headSha, headSha) || String(plan.pr) !== String(pr)) return none;
  const configured = ["draft", "preApproval", "spike"].flatMap((g) => (Array.isArray(config?.gates?.[g]?.angles) ? config.gates[g].angles : []))
    .map((a) => (typeof a === "string" ? a : a?.name)).filter((n) => typeof n === "string");
  // An angle whose every config entry is `enabled: false` stays undispatched, except `threat-model` (ADR 0195) and an open act item. The match is case-insensitive, like `same`.
  const isDisabled = (n) => { const own = configured.filter((c) => same(c, n)).map((c) => findAngleEntry(config, c)); return own.length > 0 && own.every((e) => e?.enabled === false); };
  // A sibling name (`<angle>-delta-at-<sha>`) maps to its base angle; the synthetic `copilot-body` and `adversarial` are no reviewers.
  const known = new Set(resolvedAngles.map((a) => a.trim().toLowerCase()));
  // A disabled angle still reruns when the latest closed round of this gate holds an open act item of it (issue 3817), so the fixed-act close can resolve its thread. A read failure keeps the skip.
  const actAngles = new Set();
  if (plan.mustRerun.length > 0) {
    try {
      // `ledgerTmpRoot` is the caller's raw --tmp-root; undefined keeps the main-anchored default (resolveGateArtifactTmpRoot). `tmpRoot` above is for the carry-plan path only.
      const latest = (await readClosedPriorRoundLogs({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot }, { repoRoot })).at(-1);
      for (const f of listOpenActItems(latest?.findings)) actAngles.add(baseAngleName(String(f.angle ?? "").trim()).toLowerCase());
    } catch { /* fail soft */ }
  }
  const added = [];
  const skipped = [];
  for (const m of plan.mustRerun) {
    const raw = typeof m?.angle === "string" ? baseAngleName(m.angle.trim()) : "";
    if (raw === "" || raw === COPILOT_BODY_ANGLE || (raw === SECOND_MODEL_ANGLE && !configured.some((n) => same(n, raw))) || known.has(raw.toLowerCase())) continue;
    known.add(raw.toLowerCase());
    const base = configured.find((n) => same(n, raw)) ?? raw;
    const prompt = resolveReviewerRole(config, base).prompt;
    (typeof prompt === "string" && prompt.trim().length > 0 && (!isDisabled(base) || same(base, "threat-model") || actAngles.has(base.toLowerCase())) ? added : skipped).push(base);
  }
  return { angles: [...resolvedAngles, ...added], added, skipped };
}

// Issue 3647: the rationale names every union-added angle (replacing its resolver `dropped` row) and every skipped one.
export function unionRationale(rationale, { added, skipped }) {
  const addedSet = new Set(added);
  const rows = rationale.filter((r) => !addedSet.has(r.angle));
  for (const angle of added) rows.push({ angle, action: "added", reason: "carry_forward_must_rerun" });
  for (const angle of skipped) {
    if (!rows.some((r) => r.angle === angle)) rows.push({ angle, action: "dropped", reason: "skipped: no_resolvable_prompt_or_disabled_entry" });
  }
  return rows;
}

// Deterministic path for the shared validation-results artifact
// (GATE-EXEC-VALIDATION-RESOLUTION, `run-gate-validation.mjs`): the record of
// this round's validation suites, run once and read (not re-run) by every
// per-angle reviewer via the briefing-prefix section. Exported so
// `run-gate-validation.mjs` (the producer) and this module's CLI/context
// artifact (the consumer that records the path) agree on the location.
export function buildValidationResultsPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".validation.json" });
}

/**
 * Build the deterministic path for the materialized VOLATILE tail block
 * (round-level values that sit AFTER the cache boundary the briefing prefix
 * establishes): a physically separate file sibling to the
 * briefing prefix, so the stable/volatile split is a real file boundary
 * rather than only a documented convention. Mirrors buildGateBriefingPrefixPath
 * (same path-segment params).
 */
export function buildGateBriefingVolatilePath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".briefing-volatile.txt" });
}

/**
 * Build the deterministic path for the dispatch-plan artifact — the
 * `buildReviewDispatchPlan` output from `@dev-loops/core/loop/review-dispatch-plan`,
 * fed `requestGroups` built by that module's `buildAngleRequestGroups` — the
 * per-round fingerprint of the complete observable request prefix, sibling to
 * the briefing prefix. Mirrors buildGateBriefingPrefixPath (same path-segment
 * params).
 */
export function buildGateRequestPlanPath({ repo, pr, gate, headSha, tmpRoot = "tmp" }) {
  return buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, suffix: ".dispatch-plan.json" });
}

/**
 * Size cap (bytes) above which the briefing evidence reports pointer mode for
 * the diff section. The diff text is never inlined in either mode (the
 * filtered diff is the required `diff` read); the cap only selects
 * prefixMode and the size disclosure. No `gates.*` config knob exists for this
 * yet — a named constant is the right size for a single fixed threshold;
 * promote to config only if a real need for tuning it emerges.
 */
export const BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES = 200 * 1024;

/**
 * Rendered when no PR body text reaches the prefix. Deliberately SOURCE-NEUTRAL:
 * it asserts only that no PR description is shown, never a GitHub-specific fact
 * ("empty on GitHub") — because it is also rendered by the exported
 * renderBriefingPrefix / writeGateContext programmatic path, which never
 * contacts GitHub and therefore cannot truthfully claim anything about the
 * live PR state. It is distinguishable from the old "(no PR body provided)",
 * which described the CALLER's arguments and could read as a claim about the
 * PR: the sentinel reads as an absence statement, not an argument audit. On
 * the CLI path the live body is resolved (resolvePrSpecContext) and an
 * unreadable PR fails closed, so the sentinel appears there only when a
 * resolved source is genuinely empty; programmatic callers that pass no
 * `prBody` land here by their explicit choice of a thin briefing.
 */
export const PR_BODY_ABSENT_SENTINEL = "(no PR description is shown)";

/**
 * The exact bytes of the round-bound `pr-body` read: the trimmed PR body, or
 * the absence sentinel when the body is empty. The writer and the judge work
 * order emitter both hash this rendering.
 *
 * @param {string|null} prBody
 * @returns {string}
 */
export function renderPrBodyRead(prBody) {
  const trimmed = typeof prBody === "string" ? prBody.replace(/\r\n?/g, "\n").trim() : "";
  return `${trimmed.length > 0 ? trimmed : PR_BODY_ABSENT_SENTINEL}\n`;
}

/** The sha256 of the rendered `pr-body` read. */
export function prBodySha256(prBody) {
  return createHash("sha256").update(renderPrBodyRead(prBody ?? null)).digest("hex");
}

/**
 * Rendered in place of an individual linked issue's body when that issue's
 * body text is absent. Deliberately SOURCE-NEUTRAL, mirroring
 * PR_BODY_ABSENT_SENTINEL's rationale above. A resolved-but-empty body must
 * read as a truthful, distinguishable statement rather than silently
 * collapsing the `## Linked issue` section (which would then read identically
 * to "the PR closes no issue" — the exact indistinguishability targets).
 */
export const ISSUE_BODY_ABSENT_SENTINEL = "(no issue body is shown)";

/**
 * Pick a fenced-code-block delimiter that cannot be prematurely closed by the
 * content it will wrap: CommonMark closes a fence at the first line that is a
 * run of backticks at least as long as the opening run, so a delimiter longer
 * than every backtick run already inside `text` always stays open until the
 * delimiter we emit ourselves. Minimum length 3 (the shortest valid fence).
 * @param {string} text
 * @returns {string}
 */
function pickFence(text) {
  const runs = String(text).match(/`+/g);
  const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

// ---------------------------------------------------------------------------
// AC8 — prefix hunk-collapse: a run of unified-diff hunks that is PROVABLY one
// pure single-token substitution (every changed-line pair in every hunk of the
// run replaces the SAME old token with the SAME new token, nothing else)
// collapses to one summary line. Fail-closed: any hunk not provably pure — an
// unequal add/remove count, a change that touches more than one token, or a
// second distinct substitution — renders in full. The collapsed text is only
// measured to select the inline/pointer mode and is never written to a
// briefing file; the persisted diff files are never touched, so a reviewer
// always reads the byte-exact filtered diff.
// ---------------------------------------------------------------------------

/**
 * File-header line prefixes AC8 collapse treats as carrying no reviewable
 * metadata of their own (identity/line-number bookkeeping only). Any header
 * line NOT matching one of these — `old mode`/`new mode`, `new file
 * mode`/`deleted file mode`, `similarity index`/`rename from`/`rename to`,
 * `Binary files ... differ`, etc. — makes the whole block's header
 * non-trivial (see {@link hasNonTrivialFileHeader}).
 */
const TRIVIAL_HEADER_LINE_PREFIXES = ["diff --git ", "index ", "--- ", "+++ "];

/**
 * A block's header is non-trivial when it carries any line beyond the bare
 * `diff --git`/`index`/`---`/`+++` identity lines — a mode change, a rename,
 * a similarity-index line, or a binary marker. Such a block is excluded from
 * AC8 collapse entirely (fail-closed): its metadata is not itself a hunk, so
 * hunk-purity analysis alone would never see it, and collapsing its hunks
 * would silently drop that metadata from the rendered prefix.
 * @param {string} header
 * @returns {boolean}
 */
function hasNonTrivialFileHeader(header) {
  return header.split("\n").some((line) => !TRIVIAL_HEADER_LINE_PREFIXES.some((prefix) => line.startsWith(prefix)));
}

/**
 * Split a unified diff into per-file blocks: `{ path, header, hunks }`, where
 * `header` is the file's own preamble (`diff --git`/`index`/`---`/`+++`, and
 * any rename/mode/binary lines) verbatim, and `hunks` is each `@@ ... @@`
 * section's raw text (header line + body), also verbatim. A file with no `@@`
 * section (binary diff, pure rename) yields `hunks: []`; its whole text is
 * carried in `header` so callers can still pass it through untouched.
 * @param {string} diffOutput
 * @returns {Array<{ path: string|null, header: string, hunks: string[] }>}
 */
export function parseDiffFileBlocks(diffOutput) {
  if (typeof diffOutput !== "string" || diffOutput.length === 0) return [];
  const lines = diffOutput.split("\n");
  const blocks = [];
  let current = null;
  let currentHunkLines = null;
  const closeHunk = () => {
    if (current && currentHunkLines) {
      current.hunks.push(currentHunkLines.join("\n"));
      currentHunkLines = null;
    }
  };
  const closeBlock = () => {
    closeHunk();
    if (current) {
      const { oldPath, newPath } = diffBlockPaths(current.headerLines);
      blocks.push({ path: newPath ?? oldPath, header: current.headerLines.join("\n"), hunks: current.hunks });
    }
    current = null;
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      closeBlock();
      current = { headerLines: [line], hunks: [] };
      continue;
    }
    if (!current) continue; // no leading preamble is expected in a `git diff` output
    if (line.startsWith("@@")) {
      closeHunk();
      currentHunkLines = [line];
      continue;
    }
    if (currentHunkLines) {
      currentHunkLines.push(line);
      continue;
    }
    current.headerLines.push(line);
  }
  closeBlock();
  return blocks;
}

/**
 * Compute the single differing token between two diff lines (prefix strip,
 * blank strip, keeping context/pairing 1:1), or `null` when the lines differ
 * by anything other than one contiguous whitespace-free run SITTING ON A
 * TOKEN BOUNDARY. Purity is token-level, not character-level: a run whose
 * neighboring character (in either line, on either side) is a word character
 * is a fragment of a larger identifier, not a whole token — `grossAmount` ->
 * `netAmount` and `grossRate` -> `netRate` both reduce to the character-level
 * run "gross" -> "net", but neither is a whole-token substitution (the "A"/"R"
 * immediately follows), so both return null here rather than being treated as
 * the SAME substitution. Used to decide whether a removed/added line pair is a
 * pure single-token substitution.
 * @param {string} oldLine
 * @param {string} newLine
 * @returns {{ oldToken: string, newToken: string }|null}
 */
function singleTokenDiff(oldLine, newLine) {
  if (oldLine === newLine) return null;
  const maxPrefix = Math.min(oldLine.length, newLine.length);
  let prefix = 0;
  while (prefix < maxPrefix && oldLine[prefix] === newLine[prefix]) prefix++;
  const maxSuffix = maxPrefix - prefix;
  let suffix = 0;
  while (
    suffix < maxSuffix &&
    oldLine[oldLine.length - 1 - suffix] === newLine[newLine.length - 1 - suffix]
  ) suffix++;
  const oldToken = oldLine.slice(prefix, oldLine.length - suffix);
  const newToken = newLine.slice(prefix, newLine.length - suffix);
  if (oldToken.length === 0 || newToken.length === 0) return null;
  if (/\s/.test(oldToken) || /\s/.test(newToken)) return null;
  const isWordChar = (ch) => typeof ch === "string" && /\w/.test(ch);
  if (
    isWordChar(oldLine[prefix - 1]) || isWordChar(oldLine[oldLine.length - suffix]) ||
    isWordChar(newLine[prefix - 1]) || isWordChar(newLine[newLine.length - suffix])
  ) {
    return null;
  }
  return { oldToken, newToken };
}

/**
 * Analyze one hunk's raw text (the `@@ ... @@` line plus body) for AC8
 * purity: every changed line must belong to a removed/added pair (equal
 * counts, paired by position — the common shape for a line-level
 * substitution), and every pair must be the SAME single-token substitution.
 * Any other shape (unequal add/remove counts, a multi-token or whitespace
 * change, an inconsistent pair) fails closed to impure. A `\ No newline at
 * end of file` marker is paired with the `+`/`-` line it immediately
 * follows rather than skipped unconditionally: it stays pure only when BOTH
 * sides carry the same count of these markers (the file simply has no EOF
 * newline, unchanged by the edit) — an unpaired marker means one side
 * gained or lost the trailing newline, a real content change, and fails
 * closed like any other impure shape.
 * @param {string} hunkText
 * @returns {{ pure: boolean, token: {oldToken: string, newToken: string}|null }}
 */
function analyzeHunkPurity(hunkText) {
  const removed = [];
  const added = [];
  let removedNoNewlineMarkers = 0;
  let addedNoNewlineMarkers = 0;
  let lastPolarity = null;
  for (const line of hunkText.split("\n")) {
    if (line.startsWith("@@")) { lastPolarity = null; continue; }
    if (line.startsWith("\\ No newline")) {
      if (lastPolarity === "+") addedNoNewlineMarkers++;
      else if (lastPolarity === "-") removedNoNewlineMarkers++;
      else return { pure: false, token: null }; // marker with no preceding +/- line — fail closed
      continue;
    }
    if (line.startsWith("+")) { added.push(line.slice(1)); lastPolarity = "+"; continue; }
    if (line.startsWith("-")) { removed.push(line.slice(1)); lastPolarity = "-"; continue; }
    if (line.startsWith(" ") || line === "") { lastPolarity = null; continue; }
    return { pure: false, token: null }; // unrecognized line shape — fail closed
  }
  if (removed.length === 0 || added.length === 0 || removed.length !== added.length) {
    return { pure: false, token: null };
  }
  if (removedNoNewlineMarkers !== addedNoNewlineMarkers) {
    return { pure: false, token: null }; // EOF-newline status differs between sides — fail closed
  }
  let token = null;
  for (let i = 0; i < removed.length; i++) {
    const diff = singleTokenDiff(removed[i], added[i]);
    if (!diff) return { pure: false, token: null };
    if (token === null) token = diff;
    else if (diff.oldToken !== token.oldToken || diff.newToken !== token.newToken) return { pure: false, token: null };
  }
  return { pure: true, token };
}

/**
 * Below this many hunks, a "pure" run stays uncollapsed and renders in full —
 * a lone semantic one-token change (e.g. a single renamed constant) must keep
 * its file, line, and real identifiers visible; collapsing exists to absorb
 * large mechanical runs, not to hide a single hunk's own diff.
 */
const MIN_COLLAPSE_RUN_LENGTH = 2;

/** Cap on file paths named in a collapsed-run summary line before "+N more". */
const COLLAPSED_SUMMARY_MAX_FILES = 8;

/**
 * Format the AC8 collapsed-run summary line, naming the affected file paths
 * (capped, with a "+N more" tail) so a reviewer can still tell WHERE the
 * mechanical run landed without reading the byte-exact diff. `scope.diffPath`
 * names the artifact JSON field where that byte-exact original lives, not a
 * rendered path value — every reviewer's context artifact carries that
 * pointer regardless of which briefing variant they were seeded with.
 * @param {{ hunkCount: number, filePaths: string[], oldToken: string, newToken: string }} input
 * @returns {string}
 */
function collapsedHunkSummaryLine({ hunkCount, filePaths, oldToken, newToken }) {
  const shown = filePaths.slice(0, COLLAPSED_SUMMARY_MAX_FILES);
  const overflow = filePaths.length - shown.length;
  const fileList = shown.join(", ") + (overflow > 0 ? `, +${overflow} more` : "");
  return `[collapsed: ${hunkCount} hunks across ${filePaths.length} files (${fileList}) — pure substitution "${oldToken}" → "${newToken}"; byte-exact diff at scope.diffPath]`;
}

/**
 * Collapse every run of consecutive, provably-pure, identical-substitution
 * hunks in a unified diff into one summary line each (AC8), but only when the
 * run spans at least {@link MIN_COLLAPSE_RUN_LENGTH} hunks — a run of exactly
 * one hunk renders in full instead, unchanged. A run may span file boundaries
 * (an intervening file header with no surviving hunks of its own still
 * flushes/breaks the run — see the write-gate-context tests for the pinned
 * behavior); a file with at least one hunk that breaks the run keeps its
 * header, emitted once, immediately before that hunk. Non-qualifying diffs
 * round-trip byte-identically — including a diff carrying a PREAMBLE before
 * its first `diff --git ` line (e.g. `git show`/`git format-patch` output,
 * never the sanctioned `git diff` capture path): parseDiffFileBlocks has no
 * representation for pre-first-header bytes, so collapsing would silently
 * drop them; fail open to the untouched input instead. A block whose header
 * is non-trivial ({@link hasNonTrivialFileHeader} — a mode change, rename, or
 * binary marker) never collapses even when every hunk in it is otherwise
 * pure: collapsing would render only the summary line and drop that
 * metadata, which no reviewer could then notice from the prefix alone. Pure
 * function: same input always yields the same output (prefix-hash
 * determinism).
 * @param {string} diffOutput
 * @returns {string}
 */
export function collapsePureSubstitutionRuns(diffOutput) {
  if (typeof diffOutput !== "string" || diffOutput.length === 0) return diffOutput ?? "";
  const firstLine = diffOutput.split("\n").find((l) => l.length > 0);
  if (firstLine !== undefined && !firstLine.startsWith("diff --git ")) return diffOutput;
  const blocks = parseDiffFileBlocks(diffOutput);
  if (blocks.length === 0) return diffOutput;
  const out = [];
  let run = null; // { token, entries: [{ block, hunkText }] }
  const headerEmittedFor = new Set(); // blocks whose header is already in `out`
  const emitHeaderOnce = (block) => {
    if (headerEmittedFor.has(block)) return;
    out.push(block.header);
    headerEmittedFor.add(block);
  };
  const flush = () => {
    if (!run) return;
    if (run.entries.length < MIN_COLLAPSE_RUN_LENGTH) {
      // Below the collapse floor — render every buffered hunk in full,
      // byte-identically to a diff that was never collapsed.
      for (const { block, hunkText } of run.entries) {
        emitHeaderOnce(block);
        out.push(hunkText);
      }
    } else {
      const uniqueBlocks = [...new Set(run.entries.map((e) => e.block))];
      out.push(collapsedHunkSummaryLine({
        hunkCount: run.entries.length,
        filePaths: uniqueBlocks.map((b) => b.path).filter((p) => typeof p === "string" && p.length > 0),
        oldToken: run.token.oldToken, newToken: run.token.newToken,
      }));
    }
    run = null;
  };
  for (const block of blocks) {
    if (block.hunks.length === 0) {
      flush();
      emitHeaderOnce(block);
      continue;
    }
    const blockHeaderIsTrivial = !hasNonTrivialFileHeader(block.header);
    for (const hunkText of block.hunks) {
      const analysis = analyzeHunkPurity(hunkText);
      const pure = analysis.pure && blockHeaderIsTrivial;
      if (pure && run && run.token.oldToken === analysis.token.oldToken && run.token.newToken === analysis.token.newToken) {
        run.entries.push({ block, hunkText });
        continue;
      }
      if (pure) {
        flush();
        run = { token: analysis.token, entries: [{ block, hunkText }] };
        continue;
      }
      flush();
      emitHeaderOnce(block);
      out.push(hunkText);
    }
  }
  flush();
  return out.join("\n");
}

/**
 * True when a path is a non-empty string with no control character, so it
 * can be rendered on an unfenced line without forging markdown structure.
 * @param {unknown} p
 * @returns {boolean}
 */
function isRenderablePath(p) {
  return typeof p === "string" && p.length > 0 && !/[\x00-\x1f\x7f]/.test(p);
}

/**
 * Push `- <label>` list lines for each renderable path, then one disclosure
 * line naming how many paths were withheld for a control character.
 * @param {string[]} lines
 * @param {Array<{ path: unknown, label: string }>} entries
 */
function pushPathListLines(lines, entries) {
  const withheld = entries.filter((e) => !isRenderablePath(e.path)).length;
  for (const e of entries) if (isRenderablePath(e.path)) lines.push(`- ${e.label}`);
  if (withheld > 0) lines.push(`(${withheld} paths with control characters withheld)`);
}

/**
 * List the doc-file paths of a unified diff (AC3 `docs-only` scope): each
 * file block whose path classifies as `docs` (classifyFile), deduplicated,
 * in original order. The hunks themselves stay in the required `diff` read.
 * Blocks whose path failed to parse are counted, never dropped silently.
 * @param {string} diffOutput
 * @param {import("@dev-loops/core/analysis/diff-analyzer").ClassifyRules|null} [rules] repository `classify` rules
 * @returns {{ docFiles: string[], unparsedCount: number }}
 */
function listDocFilesInDiff(diffOutput, rules) {
  // A decoded path with a control character counts as unparsed: rendered
  // unfenced, an embedded newline could forge a heading.
  const paths = parseDiffFileBlocks(diffOutput).map((b) => (isRenderablePath(b.path) ? b.path : null));
  const unparsedCount = paths.filter((p) => p === null).length;
  const docFiles = paths.filter((p) => p !== null && classifyFile(p, rules) === "docs");
  return { docFiles: [...new Set(docFiles)], unparsedCount };
}

/** Push the expansion's kept and dropped file lines (with sibling names) onto the briefing lines. */
function pushExpansionLines(lines, expansion) {
  if (!expansion || (expansion.files.length === 0 && expansion.dropped.length === 0)) return;
  lines.push(`Expansion files (${expansion.files.length}; cap ${expansion.maxFiles} files, ${expansion.maxBytes} bytes):`);
  pushPathListLines(lines, expansion.files.map((f) => ({ path: f.path, label: `${f.path} (${f.kind}${f.names ? `: ${f.names.join(", ")}` : ""})` })));
  if (expansion.dropped.length > 0) {
    lines.push(`Dropped by the expansion cap (${expansion.dropped.length}):`);
    pushPathListLines(lines, expansion.dropped.map((f) => ({ path: f.path, label: `${f.path} (${f.kind}${f.names ? `: ${f.names.join(", ")}` : ""})` })));
  }
}

/**
 * Render the "## Validation results at this head" section appended to a
 * rendered briefing (full prefix or scoped variant) when a validation-results
 * path was threaded in. Extracted so both renderers emit byte-identical text.
 * The procedure for the record lives in the stored review role template (agents/templates/review.md).
 * @param {string} validationResultsPath — non-empty, already-trimmed
 * @returns {string[]} lines to push (the caller pushes its own leading blank line)
 */
function renderValidationResultsSection(validationResultsPath) {
  return [
    "## Validation results at this head",
    "",
    "The gate preamble ran this round's validation suites once and recorded them here:",
    `  ${validationResultsPath}`,
  ];
}

/**
 * Render one `## Required reads` manifest line. `read.path` is stored
 * cwd-relative (or absolute) and rendered worktree-absolute. Shared with the
 * fan-out emitter's per-unit read so both render the same line shape.
 * @param {{ kind: string, path: string, sha256?: string, bytes?: number, required: boolean }} read
 * @param {string} worktreeRoot
 * @returns {string}
 */
export function renderRequiredReadLine(read, worktreeRoot) {
  const identity = typeof read.sha256 === "string" ? ` (sha256 ${read.sha256}, ${read.bytes} bytes)` : "";
  return `- ${read.required ? "required" : "optional"} ${read.kind}: \`${path.resolve(worktreeRoot, read.path)}\`${identity}`;
}

function renderRequiredReadsSection(requiredReads, worktreeRoot) {
  const reads = Array.isArray(requiredReads) ? requiredReads : [];
  return [
    "## Required reads",
    "",
    ...(reads.length > 0 ? reads.map((read) => renderRequiredReadLine(read, worktreeRoot)) : ["- (no required reads recorded)"]),
    // Not a `- ` line, so the manifest verifier ignores it.
    ...reads.filter((read) => read.oversized).map((read) => `Oversized diff part: \`${path.resolve(worktreeRoot, read.path)}\` (above the ${DIFF_PART_MAX_BYTES}-byte or ${DIFF_PART_MAX_LINES}-line part cap)`),
  ].join("\n");
}

/**
 * Render the invariant briefing-prefix text (GATE-EXEC-BRIEFING-PREFIX):
 * header (repo/PR/head/gate/worktree), the sentinel command, the context
 * artifact and findings directory values, and the `## Required reads` manifest
 * LAST, in that fixed order. It holds run values only: the reviewer procedure
 * lives in the stored review role template (agents/templates/review.md). Bulk evidence (issue bodies, diff pointer,
 * changed files, validation pointer) lives in the referenced evidence file
 * ({@link renderBriefingEvidence}); this prefix binds it by sha256 and byte
 * count. Pure and deterministic: identical input always renders identical
 * bytes. The CLI resolves live PR/issue bodies from GitHub before rendering the
 * evidence, so a same-head rebuild after a live description edit of the linked issue changes the
 * evidence hash and yields DIFFERENT prefix bytes (a PR-body edit does not: the
 * body is the separate round-bound pr-body read) — a conductor MUST NOT
 * rebuild the context while reviewers for that head are still running
 * (GATE-EXEC-BRIEFING-PREFIX in the gate-review sub-loop contract).
 *
 * @param {object} input
 * @param {string} input.worktreeRoot — absolute path reviewers run in
 * @param {string} input.contextPath — the sibling JSON artifact path
 * @param {string} input.briefingPrefixPath — this rendered file's own path
 * @param {{ kind: string, path: string, sha256?: string, bytes?: number, required: boolean }[]} [input.requiredReads]
 * @returns {{ text: string }}
 */
export function renderBriefingPrefix({
  repo, pr, gate, headSha, worktreeRoot, contextPath, briefingPrefixPath, requiredReads = [],
}) {
  const lines = [];
  lines.push("# Gate Review Briefing — invariant prefix (GATE-EXEC-BRIEFING-PREFIX)");
  lines.push("");
  lines.push(`repo: ${repo}`);
  lines.push(`pr: #${pr}`);
  lines.push(`gate: ${gate}`);
  lines.push(`head: ${headSha}`);
  lines.push(`worktree: ${worktreeRoot}`);
  lines.push("");
  // The procedure for these values lives in the stored review role template (agents/templates/review.md).
  lines.push(`Sentinel command: dev-loops-run --repo-root "${worktreeRoot}" scripts/github/verify-fresh-review-context.mjs --scope <scope> --context-path ${contextPath} --prefix-file ${briefingPrefixPath}`);
  lines.push(`Context artifact: ${contextPath}`);
  lines.push(`Findings directory: ${path.join(worktreeRoot, buildGateReviewsDir({ repo, pr, gate, headSha }))}`);
  lines.push("");
  lines.push(renderRequiredReadsSection(requiredReads, worktreeRoot));
  return { text: lines.join("\n") + "\n" };
}

// The diff section body shared by the evidence file and the changed-files
// variant: the filtered diff is the hash-bound required `diff` read, so these
// files only point at it and disclose its size, never repeat its bytes.
// `filteredBytes` is the size of the pointed-at file; `collapsedBytes` only
// explains the inline/pointer mode choice (AC8).
// writeGateContext persists the filtered diff newline-terminated, so the
// disclosed size counts that newline and equals the `diff` read's `bytes`.
function persistedDiffBytes(text) {
  return Buffer.byteLength(text, "utf8") + (text.endsWith("\n") ? 0 : 1);
}

function renderDiffPointerLines({ hasDiffText, prefixMode, capBytes, collapsedBytes, filteredBytes, diffPaths }) {
  if (!hasDiffText) return ["(no diff text captured for this bundle)"];
  const sizeNote = prefixMode === "pointer"
    ? `Filtered diff: ${filteredBytes} bytes. Its collapsed size (${collapsedBytes} bytes) exceeds the ${capBytes}-byte inline cap — pointer mode.`
    : `Filtered diff: ${filteredBytes} bytes.`;
  return [
    `${sizeNote} Filtered diff paths:`,
    ...(diffPaths.length > 0 ? diffPaths : ["(diff pointer unavailable — re-derive with git diff)"]).map((p) => `  ${p}`),
  ];
}

/**
 * `Excluded from the filtered diff (n):` lines for filterDiffForInline's
 * excludedFiles, or no lines when the list is empty. Paths go through
 * pushPathListLines, so a control-character path is withheld, never rendered.
 * @param {string[]} lines
 * @param {{path: string, reason: "default"|"configured"}[]} excludedFiles
 */
function pushExcludedFilesLines(lines, excludedFiles) {
  if (!Array.isArray(excludedFiles) || excludedFiles.length === 0) return;
  lines.push(`Excluded from the filtered diff (${excludedFiles.length}):`);
  pushPathListLines(lines, excludedFiles.map((f) => ({ path: f.path, label: `${f.path} (${f.reason})` })));
}

/**
 * Lines of the `## Cap-round residue` section; none when the residue is empty.
 * ADR 0208: what the draft cap round left open or closed by the cap, which this round judges. One line per item, whitespace collapsed so a title cannot forge a line. The full and the scoped evidence variants share it, so every reviewer sees the same section.
 * @param {object[]|null} residue
 * @returns {string[]}
 */
/** The scoped final round (GATE-EXEC-CAP-BRAKES): the prior act items (none in a base-merge round) and the round's facts. The review role template holds the verification procedure and the question. */
function renderScopedFinalRoundLines(closureRound) {
  if (!closureRound || typeof closureRound !== "object") return [];
  const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const lines = ["## Scoped final round", "", closureRound.baseMerge
    ? `The previous round at ${closureRound.fromHead} was clean and only the base merged since. The diff below is the whole PR-own diff against the base, not a fix delta.`
    : `The diff below is the PR-own change since ${closureRound.fromHead}.`];
  // The clean round already closed these items; the context artifact keeps them for the judge.
  for (const item of closureRound.baseMerge ? [] : closureRound.priorActItems ?? []) lines.push(`- ${oneLine(item.fingerprint)} | ${oneLine(item.file ?? "(no file)")}${Number.isInteger(item.line) ? `:${item.line}` : ""} | ${oneLine(item.title)}`);
  lines.push("");
  return lines;
}

/** The review follow-up round (ADR 2149): the diff holds only the PR-own change since the previous round head. Earlier items sit in the known-findings read. */
function renderFollowUpRoundLines(followUpRound) {
  if (!followUpRound || typeof followUpRound !== "object") return [];
  return ["## Follow-up round", "", `The diff below is the PR-own change since ${followUpRound.fromHead}, not the whole PR diff.`, ""];
}

function renderCapRoundResidueLines(residue) {
  if (!Array.isArray(residue) || residue.length === 0) return [];
  const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
  const lines = ["## Cap-round residue", "", `The draft_gate cap round left these unresolved: ${residue.length} items.`];
  for (const item of residue) lines.push(`- ${oneLine(item.fingerprint)} | ${oneLine(item.disposition)} | ${oneLine(item.file ?? "(no file)")}${Number.isInteger(item.line) ? `:${item.line}` : ""} | ${oneLine(item.title)}`);
  lines.push("");
  return lines;
}

// The `## Linked issue` section shared by the evidence file and the scoped variants. Structured
// per-issue data, not a pre-joined string: each `### <label>` heading is a plain line outside any
// fence and each body gets its OWN pickFence-sized block, so a hostile body in issue A's fence
// cannot forge issue B's heading.
function renderLinkedIssueLines({ issueRef, issueSections, issueBody }) {
  const lines = [];
  const hasIssueSections = Array.isArray(issueSections) && issueSections.length > 0;
  const hasIssueBody = !hasIssueSections && typeof issueBody === "string" && issueBody.trim().length > 0;
  if (hasIssueSections || hasIssueBody) lines.push(`## Linked issue${issueRef ? ` ${issueRef}` : ""}`, "");
  if (hasIssueSections) {
    for (const section of issueSections) {
      const text = typeof section?.body === "string" && section.body.trim().length > 0
        ? section.body.trim()
        : ISSUE_BODY_ABSENT_SENTINEL;
      const fence = pickFence(text);
      lines.push(`### ${section?.label}`, "", fence, text, fence, "");
    }
  } else if (hasIssueBody) {
    const trimmedIssueBody = issueBody.trim();
    const issueBodyFence = pickFence(trimmedIssueBody);
    lines.push(issueBodyFence, trimmedIssueBody, issueBodyFence, "");
  }
  return lines;
}

/**
 * Render the referenced evidence file: linked-issue body (when
 * present), a pointer to the filtered diff at the reviewed head (`diffPath`,
 * the required `diff` read; the diff bytes are never repeated here), a
 * changed-files/adjacent-code summary, and the validation pointer, in that
 * fixed order. The briefing prefix binds this file by sha256 in its
 * `## Required reads`; reviewers read it in full. Pure and deterministic.
 *
 * issueBody/issueSections are untrusted GitHub text (linked-issue author
 * controlled) and are each wrapped in their own
 * fenced code block, sized per pickFence(). A fenced block renders as inert
 * literal text, so a hostile body cannot forge a `##` heading (e.g. a second
 * "## Diff at reviewed head" or "## Changed files" section ahead of the real
 * one) or emit either ABSENT_SENTINEL string as if it were the renderer's own
 * statement, and an unbalanced fence inside the body text cannot leak out to
 * swallow a later section. This holds for the multi-issue case too: each
 * issue's `### <label>` heading is emitted by THIS function as a plain line
 * OUTSIDE any fence, immediately followed by that issue's OWN fenced block —
 * never inside another issue's fence — so a hostile issue body cannot forge a
 * `### <label>` heading for a DIFFERENT linked issue (issueSections is
 * structured data, not a pre-joined string carrying the delimiter inside the
 * untrusted region).
 *
 * @param {object} input
 * @param {string|null} [input.issueRef] — label for the linked-issue section heading (e.g. a single issue-reference label, or a comma-joined multi-issue list)
 * @param {string|null} [input.worktreeRoot] — reviewed application checkout, independent of artifact storage
 * @param {string|null} [input.issueBody] — single-issue body, rendered under `issueRef` with no `### <label>` sub-heading. Ignored when `issueSections` is given.
 * @param {{label: string, body: string}[]|null} [input.issueSections] — per-issue bodies for a multi-issue PR (structured, never pre-joined): each renders as a renderer-emitted `### <label>` line OUTSIDE any fence, followed by that issue's OWN pickFence-sized fenced block. Takes precedence over `issueBody` when non-empty.
 * @param {string|null} [input.diffOutput] — filtered diff text, when captured; sizes the pointer (prefixMode, diffBytes), never inlined
 * @param {string[]} [input.diffPaths] — persisted filtered diff parts, the required `diff` reads the pointer lines list
 * @param {string[]} [input.changedFiles]
 * @param {{path: string, reason: "default"|"configured"}[]} [input.excludedFiles] — filterDiffForInline
 *   excludedFiles; rendered as `Excluded from the filtered diff (n):` after the changed-files list, only when non-empty.
 * @param {object|null} [input.adjacentCode] — buildAdjacentBundle output
 * @param {string|null} [input.validationResultsPath] — absolute path to the
 *   run-gate-validation.mjs artifact for this head SHA (GATE-EXEC-VALIDATION-RESOLUTION).
 *   When non-empty, ONE additional `## Validation results at this head` section is
 *   appended LAST. Omitted entirely when absent.
 * @param {object[]|null} [input.capRoundResidue] — pre_approval_gate only: the
 *   draft cap round's unresolved items. When non-empty, a `## Cap-round residue`
 *   section lists them before the diff section, in the evidence file reviewers
 *   and the judge both read.
 * @param {number} [input.capBytes] — default BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES
 * @returns {{ text: string, prefixMode: "inline"|"pointer", diffBytes: number }}
 */
export function renderBriefingEvidence({
  repo, pr, gate, headSha, worktreeRoot = null,
  issueRef = null, issueBody = null, issueSections = null,
  diffOutput = null, diffPaths = [], changedFiles = [], excludedFiles = [], adjacentCode = null,
  validationResultsPath = null,
  capRoundResidue = null,
  closureRound = null,
  followUpRound = null,
  capBytes = BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES,
}) {
  const hasDiffText = typeof diffOutput === "string" && diffOutput.length > 0;
  // AC8: the inline/pointer mode is measured on the collapsed diff
  // (provably-pure hunk runs folded); the disclosed "Filtered diff" size is
  // the persisted filtered file's bytes (persistedDiffBytes).
  const diffBytes = hasDiffText ? Buffer.byteLength(collapsePureSubstitutionRuns(diffOutput), "utf8") : 0;
  const prefixMode = hasDiffText && diffBytes > capBytes ? "pointer" : "inline";

  const lines = [];
  lines.push("# Gate Review Briefing — referenced evidence (GATE-EXEC-BUILD-ONCE-SEED)");
  lines.push("");
  lines.push(`repo: ${repo}`);
  lines.push(`pr: #${pr}`);
  lines.push(`gate: ${gate}`);
  lines.push(`head: ${headSha}`);
  if (worktreeRoot) lines.push(`worktree: ${worktreeRoot}`);
  lines.push(`prefixMode: ${prefixMode}`);
  lines.push("");
  lines.push(...renderLinkedIssueLines({ issueRef, issueSections, issueBody }));
  lines.push(...renderCapRoundResidueLines(capRoundResidue));
  lines.push(...renderScopedFinalRoundLines(closureRound), ...renderFollowUpRoundLines(followUpRound));
  lines.push(`## Diff at reviewed head (${headSha})`);
  lines.push("");
  const filteredBytes = hasDiffText ? persistedDiffBytes(diffOutput) : 0;
  for (const line of renderDiffPointerLines({ hasDiffText, prefixMode, capBytes, collapsedBytes: diffBytes, filteredBytes, diffPaths })) lines.push(line);
  lines.push("");
  lines.push("## Changed files + adjacent-code summary");
  lines.push("");
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  lines.push(`Changed files (${files.length}):`);
  pushPathListLines(lines, files.map((f) => ({ path: f, label: f })));
  pushExcludedFilesLines(lines, excludedFiles);
  const adjacentFiles = adjacentCode && Array.isArray(adjacentCode.files)
    ? adjacentCode.files.filter((f) => f.role !== "changed")
    : [];
  if (adjacentCode) {
    lines.push(`Adjacent files (${adjacentFiles.length}):`);
    pushPathListLines(lines, adjacentFiles.map((f) => ({ path: f.path, label: `${f.path} (${f.role})` })));
    lines.push(
      `Stripped: ${adjacentCode.stripped?.length ?? 0}, Truncated: ${adjacentCode.truncated?.length ?? 0}, Missing: ${adjacentCode.missing?.length ?? 0}`,
    );
    pushExpansionLines(lines, adjacentCode.expansion);
  } else {
    lines.push("Adjacent files (0): (no adjacent-code bundle for this briefing)");
  }

  const trimmedValidationResultsPath = typeof validationResultsPath === "string"
    ? validationResultsPath.trim()
    : "";
  if (trimmedValidationResultsPath.length > 0) {
    lines.push("");
    for (const line of renderValidationResultsSection(trimmedValidationResultsPath)) lines.push(line);
  }

  return { text: lines.join("\n") + "\n", prefixMode, diffBytes };
}

/**
 * Render a per-scope briefing companion (AC3): a narrower slice of the
 * same context for an angle whose configured `scope` is not "full" (see
 * GATE_ANGLE_SCOPES). Always carries the PR body, linked-issue body/sections,
 * and the validation-results pointer (a narrow angle still needs its
 * mandatory inputs — AC1) plus a pointer BACK to the full referenced
 * evidence file so a reviewer can always widen. Every variant carries the same
 * pointer to the filtered diff (the required `diff` read) as the full evidence
 * file and never the diff bytes, and none carries the adjacent-code bundle or
 * the full evidence file's "Changed files + adjacent-code summary" section.
 * By scope:
 * - "changed-files": the pointer only (the diff itself names every changed
 *   file).
 * - "docs-only": the pointer plus the doc-file paths in the diff
 *   (classifyFile === "docs"), so the scope stays visible.
 * Pure and deterministic, mirroring renderBriefingEvidence's guarantee: same
 * input renders the same bytes.
 *
 * @param {"changed-files"|"docs-only"} scope
 * @param {object} input
 * @param {string} input.evidencePath — the full referenced evidence file, for the widen-back pointer
 * @param {string|null} [input.contextPath] — the sibling JSON context-artifact path, for the widen-back pointer
 * @param {string|null} [input.issueRef]
 * @param {string|null} [input.issueBody]
 * @param {{label: string, body: string}[]|null} [input.issueSections]
 * @param {string|null} [input.diffOutput] — full diff text, when captured
 * @param {string|null} [input.diffPath] — persisted unfiltered `.diff`, linked unconditionally in the widen-back paragraph
 * @param {string[]} [input.filteredDiffPaths] — persisted filtered diff parts (the pointer targets)
 * @param {{path: string, reason: "default"|"configured"}[]} [input.excludedFiles] — filterDiffForInline
 *   excludedFiles; rendered as `Excluded from the filtered diff (n):` after the diff pointers, only when non-empty.
 * @param {string|null} [input.validationResultsPath]
 * @param {object|null} [input.adjacentCode] — buildAdjacentBundle output; its `expansion` files and dropped files are listed
 * @param {number} [input.capBytes] — default BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES; sizes the pointer's disclosure
 * @returns {{ text: string }}
 */
export function renderScopedBriefingVariant(scope, {
  repo, pr, gate, headSha, evidencePath, contextPath = null,
  issueRef = null, issueBody = null, issueSections = null,
  diffOutput = null, diffPath = null,
  filteredDiffPaths = [], excludedFiles = [],
  validationResultsPath = null, adjacentCode = null,
  capBytes = BRIEFING_PREFIX_INLINE_DIFF_CAP_BYTES,
  rules = null,
  capRoundResidue = null,
  closureRound = null,
  followUpRound = null,
}) {
  if (!GATE_ANGLE_SCOPES.includes(scope) || scope === "full") {
    throw new Error(`renderScopedBriefingVariant: scope must be a non-"full" GATE_ANGLE_SCOPES value, got ${JSON.stringify(scope)}`);
  }
  const lines = [];
  lines.push(`# Gate Review Briefing — ${scope} scope variant`);
  lines.push("");
  lines.push(`repo: ${repo}`);
  lines.push(`pr: #${pr}`);
  lines.push(`gate: ${gate}`);
  lines.push(`head: ${headSha}`);
  lines.push(`scope: ${scope}`);
  lines.push("");
  lines.push(
    `Full referenced evidence file: ${evidencePath}`,
  );
  // GATE-EXEC-BRIEFING-PREFIX: a scoped variant also links the unfiltered
  // diff and the context artifact unconditionally, so a scoped reviewer can
  // widen straight to both without first reading the full prefix.
  lines.push(`Full diff (byte-exact): ${diffPath ?? "(diff pointer unavailable — re-derive with git diff)"}`);
  lines.push(`Context artifact: ${contextPath ?? "(context artifact path unavailable)"}`);
  pushExcludedFilesLines(lines, excludedFiles);
  pushExpansionLines(lines, adjacentCode?.expansion);
  lines.push("");
  lines.push(...renderLinkedIssueLines({ issueRef, issueSections, issueBody }));

  lines.push(...renderCapRoundResidueLines(capRoundResidue));
  lines.push(...renderScopedFinalRoundLines(closureRound), ...renderFollowUpRoundLines(followUpRound));
  // The filtered diff is the unit's required `diff` read, so every variant
  // points at it like the full evidence file does.
  const hasDiffText = typeof diffOutput === "string" && diffOutput.length > 0;
  lines.push(`## Diff at reviewed head (${headSha})`);
  lines.push("");
  const diffBytes = hasDiffText ? Buffer.byteLength(collapsePureSubstitutionRuns(diffOutput), "utf8") : 0;
  const prefixMode = diffBytes > capBytes ? "pointer" : "inline";
  const filteredBytes = hasDiffText ? persistedDiffBytes(diffOutput) : 0;
  for (const line of renderDiffPointerLines({ hasDiffText, prefixMode, capBytes, collapsedBytes: diffBytes, filteredBytes, diffPaths: filteredDiffPaths })) lines.push(line);
  if (scope === "docs-only") {
    const { docFiles, unparsedCount } = hasDiffText ? listDocFilesInDiff(diffOutput, rules) : { docFiles: [], unparsedCount: 0 };
    lines.push("");
    if (docFiles.length > 0) {
      lines.push(`Doc files in this diff (${docFiles.length}):`);
      for (const f of docFiles) lines.push(`- ${f}`);
    } else if (unparsedCount === 0) {
      lines.push("(no doc files in this diff)");
    }
    // An unparsed block may be a doc file, so absence is never claimed then.
    if (unparsedCount > 0) lines.push(`(${unparsedCount} file blocks with unparsed paths)`);
  }

  const trimmedValidationResultsPath = typeof validationResultsPath === "string"
    ? validationResultsPath.trim()
    : "";
  if (trimmedValidationResultsPath.length > 0) {
    lines.push("");
    for (const line of renderValidationResultsSection(trimmedValidationResultsPath)) lines.push(line);
  }

  return { text: lines.join("\n") + "\n" };
}

/**
 * The physical content-block boundary order this writer establishes, in
 * order: the materialized stable shared prefix, the cache boundary the
 * request plan's `cacheBoundary` field names, then the volatile tail. Fed
 * into `buildAngleRequestGroups`'s fingerprint as its `blockBoundaries` input
 * (a fixed, deterministic value here — a real per-dispatch value once a later
 * slice observes actual content-block boundaries at dispatch time).
 */
export const REQUEST_PLAN_BLOCK_BOUNDARIES = Object.freeze(["shared_prefix", "cache_boundary", "volatile_tail"]);

// Upper bound (chars) on --validation-posture, the one free-form caller value
// the volatile tail still inlines. Refused past the bound, never truncated, so
// the worst-case work order stays under the emitter's
// REVIEWER_WORK_ORDER_MAX_BYTES ceiling (pinned by a worst-case test).
export const VALIDATION_POSTURE_MAX_LENGTH = 500;

/**
 * Render the materialized VOLATILE tail block (GATE-EXEC-BRIEFING-PREFIX's
 * counterpart): round-level values that sit AFTER the cache boundary the
 * briefing prefix establishes, physically separated into their own file so
 * the stable/volatile split the request plan's `cacheBoundary` claims is a
 * real file boundary, not just a common substring.
 *
 * Rule for what belongs here: a value is volatile-tail material ONLY IF
 * {@link renderBriefingPrefix} never consumes it. `acceptanceCriteria` fails
 * that test (it reaches the stable prefix via `issueRef`'s `## Linked issue`
 * heading) and is NOT accepted here — it belongs to the stable prefix and to
 * the JSON artifact's `scope.acceptanceCriteria`. `validationPosture` passes
 * (only `validationResultsPath`, a pointer, reaches the prefix) and stays
 * here. `loggedAt` is a genuine per-write timestamp with no prefix
 * counterpart. `gate`/`head` are the one deliberate exception to the rule:
 * they ARE also stated by the prefix's own header, but are repeated here too
 * so a reader with only this file open can still identify the round without
 * cross-referencing the prefix.
 *
 * NOT itself deterministic (`loggedAt` changes on every write — only the
 * sibling `dispatch-plan.json` carries the byte-identical-for-identical-input
 * guarantee). Writing this file never touches the stable prefix bytes.
 *
 * `validationPosture` is free text from an untrusted caller (only
 * `.trim()`ed). Because this file is line-structured (`key: value` per
 * line), an embedded newline could forge additional lines (a second
 * `loggedAt:`, a fake `#` heading). Fails closed on a newline rather than
 * escaping it — an escape character is itself forgeable text. It also fails
 * closed past {@link VALIDATION_POSTURE_MAX_LENGTH} chars.
 *
 * AC3 (issue 2175, head-bump re-gate disposition memory): the prior-round
 * dispositions are referenced, never inlined. `priorDispositionsRead` is the
 * `prior-dispositions` required read {@link writeGateContext} hash-binds: the
 * full, untruncated list in a round-bound JSON file. This block renders only
 * its entry count and the read line. Absent, the rendered bytes carry no
 * dispositions block. The hint only ever ADDS a "do not re-raise" signal; it
 * never suppresses a finding or converts a reject into an approval.
 *
 * @param {string|null} [input.validationPosture] — must not contain a newline
 * @param {{ kind: "prior-dispositions", path: string, sha256: string, bytes: number, entries: number, required: true }|null} [input.priorDispositionsRead]
 * @param {{ kind: "known-findings", path: string, sha256: string, bytes: number, entries: number, required: true }|null} [input.knownFindingsRead]
 * @param {{ kind: "pr-body", path: string, sha256: string, bytes: number, required: true }|null} [input.prBodyRead]
 * @param {string} [input.worktreeRoot] — resolves the read's path worktree-absolute
 */
export function renderBriefingVolatile({ gate, headSha, loggedAt, validationPosture = null, priorDispositionsRead = null, knownFindingsRead = null, prBodyRead = null, worktreeRoot = process.cwd() }) {
  if (validationPosture != null && /[\r\n]/.test(validationPosture)) {
    throw new Error("renderBriefingVolatile: validationPosture must not contain a newline — an embedded newline could forge additional key: value lines in this line-structured file");
  }
  if (validationPosture != null && validationPosture.length > VALIDATION_POSTURE_MAX_LENGTH) {
    throw new Error(`renderBriefingVolatile: validationPosture is ${validationPosture.length} chars, over the ${VALIDATION_POSTURE_MAX_LENGTH}-char bound — pass a short posture and keep the details in --validation-results`);
  }
  const lines = [];
  lines.push("# Gate Review Briefing — volatile tail (after the cache boundary)");
  lines.push("");
  lines.push(`gate: ${gate}`);
  lines.push(`head: ${headSha}`);
  lines.push(`loggedAt: ${loggedAt}`);
  lines.push(`validationPosture: ${validationPosture ?? "(none)"}`);
  lines.push("");
  // The procedure for these reads lives in the stored review role template (agents/templates/review.md).
  if (prBodyRead) {
    lines.push("PR body: the PR description at this round, listed in this required read.");
    lines.push(renderRequiredReadLine(prBodyRead, worktreeRoot));
    lines.push("");
  }
  if (priorDispositionsRead) {
    lines.push(`Prior-round dispositions: ${priorDispositionsRead.entries} entries, listed in full in this required read.`);
    lines.push(renderRequiredReadLine(priorDispositionsRead, worktreeRoot));
    lines.push("");
  }
  if (knownFindingsRead) {
    lines.push(`Known findings: ${knownFindingsRead.entries} threads with full bodies, listed in this required read.`);
    lines.push(renderRequiredReadLine(knownFindingsRead, worktreeRoot));
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

/**
 * Pure extraction of the "do not re-raise" hint entries from the closed prior
 * rounds of one gate: the `reject`/`defer`-disposed findings
 * (`applyJudgeDispositions`'s `judgeDisposition`, @dev-loops/core/loop/gate-fanin)
 * attributed to an angle re-running THIS round. `logs` is ordered oldest
 * round first. Findings fold by `fingerprintFinding` identity plus a
 * non-empty disposition only, and the latest disposition wins, so any later
 * `act` removes an earlier reject (whatever its other fields hold) and a
 * later reject replaces an earlier defer. An `act` (still-open) disposition
 * is never surfaced: it is still live and belongs in the fresh findings a
 * reviewer files, not in a do-not-re-raise hint. Lossless: no entry cap and
 * no field truncation.
 *
 * FAIL-OPEN, never throws: a `null`/malformed log contributes nothing. The
 * field validity checks run only when an entry is emitted: a latest finding
 * with a non-string or empty angle/severity/summary, or an embedded newline
 * that would forge a line in the volatile tail's line-structured file, is
 * skipped individually. A fingerprintFinding failure skips that finding from
 * the fold. One bad entry never suppresses every other genuine hint.
 *
 * Attribution mirrors {@link buildCarryForwardPlan}'s own base-angle match
 * (`baseAngleName` + case-insensitive): a finding recorded under a
 * `<angle>-delta-at-...` re-review entry still attributes to its base angle.
 * The fingerprint excludes the angle, so an entry is emitted when ANY angle
 * that folded into the finding's latest disposition chain (consecutive folds
 * with the same disposition) re-runs this round.
 *
 * @param {object} input
 * @param {Array<object|null>} input.logs — closed prior findings-log JSONs, oldest round first
 * @param {string[]} input.rerunningAngles — this round's angle names that are
 *   actually re-running (NOT carried forward) — only findings attributed to one
 *   of these are surfaced; a carried angle's reviewer never re-runs, so it has
 *   no context to seed.
 * @returns {Array<{fingerprint: string, angle: string, severity: string, summary: string, judgeRationale?: string}>}
 */
export function resolvePriorDispositions({ logs, rerunningAngles }) {
  const rerunningBase = new Set(
    (Array.isArray(rerunningAngles) ? rerunningAngles : [])
      .filter((a) => typeof a === "string" && a.trim().length > 0)
      .map((a) => baseAngleName(a.trim()).toLowerCase()),
  );
  if (rerunningBase.size === 0) return [];
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const latest = new Map();
  for (const log of Array.isArray(logs) ? logs : []) {
    if (!log || typeof log !== "object" || !Array.isArray(log.findings)) continue;
    for (const finding of log.findings) {
      if (!finding || typeof finding !== "object") continue;
      const disposition = text(finding.judgeDisposition);
      if (disposition.length === 0) continue;
      let fingerprint;
      try {
        fingerprint = fingerprintFinding(finding);
      } catch {
        continue;
      }
      // The fingerprint excludes the angle, so every angle that disposed the
      // finding the same way in a row shares the latest disposition.
      const prior = latest.get(fingerprint);
      const angles = prior && prior.disposition === disposition ? prior.angles : new Set();
      const angle = text(finding.angle);
      if (angle.length > 0) angles.add(baseAngleName(angle).toLowerCase());
      // Delete first so the output order follows each finding's latest round.
      latest.delete(fingerprint);
      latest.set(fingerprint, { disposition, angles, finding, fingerprint });
    }
  }
  const entries = [];
  for (const { disposition, angles, finding, fingerprint } of latest.values()) {
    if (disposition !== "reject" && disposition !== "defer") continue;
    if (![...angles].some((a) => rerunningBase.has(a))) continue;
    const angle = text(finding.angle);
    const severity = text(finding.severity);
    const summary = text(finding.summary);
    const judgeRationale = text(finding.judgeRationale);
    if ([angle, severity, summary].some((v) => v.length === 0)) continue;
    if ([angle, severity, summary, judgeRationale].some((v) => /[\r\n]/.test(v))) continue;
    entries.push({ fingerprint, angle, severity, summary, ...(judgeRationale.length > 0 ? { judgeRationale } : {}) });
  }
  return entries;
}

/**
 * The shared finished-round predicate. The writer stamps `roundIdentity: { roundId, judgeExecution, completed }` on each ledger (the emit-plan round id and the judge execution identity, `null` when absent; `completed: true` on a finished round).
 * A stamp without `completed: true` (an intermediate or aborted write) is always an in-round rewrite: replaced, not retained, not counted.
 * A completed stamp is a rewrite only against a completed `incoming` write (`incoming.completed === true`) that shares its non-null `roundId` or `judgeExecution` (a repeated write of one round);
 * for a reader or an identity-less incoming write it is a finished round that counts and is retained.
 * Only a ledger written before the stamp (no `roundIdentity`) uses the earlier shape: at least one finding and no `judgeDisposition`.
 * Every other closed ledger, including a clean one with `findings: []`, is a finished round.
 */
export function isInRoundRewrite(log, incoming) {
  const stamp = log?.roundIdentity;
  if (stamp === undefined) return Array.isArray(log?.findings) && log.findings.length > 0 && !log.findings.some((f) => f?.judgeDisposition !== undefined);
  // An unfinished stamp (an intermediate or aborted unjudged write) is always replaced; the writer stamps `completed` on a finished round.
  if (stamp?.completed !== true) return true;
  const same = (a, b) => typeof a === "string" && a === b;
  return incoming?.completed === true && (same(stamp?.roundId, incoming.roundId) || same(stamp?.judgeExecution, incoming.judgeExecution));
}

/**
 * Discover the closed prior rounds of this gate on this PR: every
 * `<gate>-<fullSha>.json` findings-log ledger in the gate-findings directory
 * at a head other than `options.headSha` (either prefix direction, since
 * --head-sha may be abbreviated), plus, with `includeLiveCurrentHead`, the live
 * current-head ledger once it is a finished round (not an {@link isInRoundRewrite}). The ledgers live under the MAIN worktree
 * tmp/, so a re-gate inside a linked worktree still finds them; --tmp-root
 * still wins. Ordered oldest round first by the ledger's `loggedAt` (ties
 * by SHA) for {@link resolvePriorDispositions}'s latest-wins fold.
 *
 * A retained same-head round (`<gate>-<sha>.round-<n>.json`, kept when a head is
 * re-written) is a closed round at any other head. At the current head it is read only
 * with `includeRetainedCurrentHead` (the round count and {@link resolveCapRound}), so the disposition and act-item
 * readers keep their pre-retention view of the current head.
 * `includeLiveCurrentHead` reads the live current-head ledger (`<gate>-<sha>.json`) only when the shared finished-round
 * predicate holds, so it counts exactly when the writer will retain it.
 *
 * Filename SHAs match case-insensitively. FAIL OPEN on a path-resolution
 * error (no prior rounds). Per ledger: an unparseable or non-object file is
 * dropped and reported through `onUnreadable`. FAIL CLOSED on identity: a ledger whose recorded headSha differs
 * from its filename SHA, or whose recorded repo/pr/gate is absent or differs
 * from this invocation, is dropped (mirrors resolve-angle-carry-forward.mjs's own
 * recordedHead guard). FAIL CLOSED on verdict eligibility: only a `clean` or
 * `findings_present` verdict is a CLOSED round whose reject/defer
 * dispositions are settled memory; a `blocked` verdict is skipped silently,
 * and a missing or unknown verdict (a truncated write, a hand-edited ledger)
 * is dropped and reported through `onUnreadable` when its identity matches. A
 * missing directory (first round) yields `[]`. A sealed-ledger mismatch throws OUT_OF_BAND_WRITE, unless the caller passes `onOutOfBand`
 * (telemetry readers only): it receives the ledger file name and the read continues without that ledger.
 *
 * @returns {Promise<object[]>}
 */
export async function readClosedPriorRoundLogs(options, { repoRoot, onUnreadable, onOutOfBand, includeRetainedCurrentHead = false, includeLiveCurrentHead = false, withPaths = false }) {
  let ledgerDir;
  try {
    const sampleLogPath = buildLogPath({
      repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha,
      tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot),
    });
    ledgerDir = path.resolve(repoRoot, path.dirname(sampleLogPath));
  } catch {
    return [];
  }
  const names = (await readdir(ledgerDir).catch(() => [])).sort();
  const head = String(options.headSha).trim().toLowerCase();
  const namePrefix = `${options.gate}-`;
  const repo = options.repo.trim().toLowerCase();
  const gate = options.gate.trim().toLowerCase();
  const rounds = [];
  for (const name of names) {
    if (!name.startsWith(namePrefix) || !name.endsWith(".json")) continue;
    const retained = /\.round-\d+\.json$/.test(name);
    const sha = name.slice(namePrefix.length, -".json".length).replace(/\.round-\d+$/, "").toLowerCase();
    if (!FULL_HEAD_SHA_RE.test(sha) || ((retained ? !includeRetainedCurrentHead : !includeLiveCurrentHead) && (sha.startsWith(head) || head.startsWith(sha)))) continue;
    let log;
    try {
      log = JSON.parse(await readSealed(path.join(ledgerDir, name)));
    } catch (err) {
      if (err?.code === OUT_OF_BAND_WRITE) {
        if (!onOutOfBand) throw err;
        onOutOfBand(name);
        continue;
      }
      onUnreadable?.(name);
      continue;
    }
    if (!log || typeof log !== "object") {
      onUnreadable?.(name);
      continue;
    }
    const recordedHead = typeof log.headSha === "string" ? log.headSha.trim().toLowerCase() : null;
    const recordedRepo = typeof log.repo === "string" ? log.repo.trim().toLowerCase() : null;
    const recordedGate = typeof log.gate === "string" ? log.gate.trim().toLowerCase() : null;
    // An absent field fails closed: the repo slug in the ledger path is not injective.
    const identityMismatch =
      recordedHead !== sha
      || recordedRepo !== repo
      || recordedGate !== gate
      || log.pr === undefined || log.pr === null || Number(log.pr) !== Number(options.pr);
    if (identityMismatch) continue;
    const verdict = typeof log.verdict === "string" ? log.verdict.trim() : "";
    // A readable `blocked` ledger is a well-formed unclosed round: neither completed nor unreadable.
    if (verdict === "blocked") continue;
    if (verdict !== "clean" && verdict !== "findings_present") {
      onUnreadable?.(name);
      continue;
    }
    // A stamped ledger that never finished (an aborted or intermediate write) is no round at any head, current or earlier.
    if (log.roundIdentity !== undefined && log.roundIdentity?.completed !== true) continue;
    if (!retained && (sha.startsWith(head) || head.startsWith(sha)) && isInRoundRewrite(log, options.roundIdentity)) continue;
    // Rounds order by loggedAt, then head, then retained number; the live ledger (Infinity) sorts last among rounds of equal loggedAt and head.
    const retainedNumber = /\.round-(\d+)\.json$/.exec(name);
    rounds.push({ sha, loggedAt: typeof log.loggedAt === "string" ? log.loggedAt : "", round: retainedNumber ? Number(retainedNumber[1]) : Infinity, log, ledgerPath: path.join(ledgerDir, name) });
  }
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  rounds.sort((a, b) => cmp(a.loggedAt, b.loggedAt) || cmp(a.sha, b.sha) || cmp(a.round, b.round));
  return rounds.map((round) => (withPaths ? { log: round.log, ledgerPath: round.ledgerPath } : round.log));
}

/** The fingerprints the operator deferred or rejected in `options.operatorFocusFile`. */
const readOperatorClosed = async (options, repoRoot) => closedFingerprints(await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined));

const logHead = (log) => String(log.headSha).trim().toLowerCase();
const sameHead = (log, head) => logHead(log).startsWith(head) || head.startsWith(logHead(log));
// GATE-EXEC-BODY-ONLY-RERUN: a rerun is no cap round; the superseded round itself counts. A rerun is a ledger the emitter stamped `bodyOnlyRerun` that has an earlier
// ledger of its head, or an unstamped ledger right after a same-head round whose open act items are all PR-body items. The count never reads the operator focus file.
const isStampedRerun = (logs, i) => logs[i].bodyOnlyRerun === true && logs.slice(0, i).some((prior) => logHead(prior) === logHead(logs[i]));
const isRerunRound = (logs, i) => isStampedRerun(logs, i) || (i > 0 && logHead(logs[i - 1]) === logHead(logs[i]) && bodyOnlySupersededDigest(logs[i - 1], logs[i].prBodySha256) !== null);

/** Every round of the gate, live ledgers included, and the index of the live ledger of `options.headSha` (-1: none). */
async function readWithLiveRound(options, repoRoot) {
  const rounds = await readClosedPriorRoundLogs({ ...options, roundIdentity: undefined }, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead: true, withPaths: true });
  const head = String(options.headSha).trim().toLowerCase();
  return { logs: rounds.map((round) => round.log), live: rounds.findIndex((round) => !/\.round-\d+\.json$/.test(round.ledgerPath) && sameHead(round.log, head)) };
}

/** Closed rounds plus the current round. Unreadable ledgers count conservatively. `options.bodyOnlyRerun` is the emit-plan stamp of a current round that has no ledger yet. */
async function completedRoundState(options, { repoRoot, includeLiveCurrentHead = false }) {
  let unreadable = 0;
  const closed = await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead, onUnreadable: () => { unreadable += 1; } });
  // A caller counts the current round as the `+ 1`, unless that round is a rerun: its plan carries the stamp, or (for a caller that reads no live ledgers) its live ledger is one.
  const head = String(options.headSha).trim().toLowerCase();
  let current = options.bodyOnlyRerun === true && closed.some((log) => sameHead(log, head)) ? 0 : 1;
  if (current === 1 && !includeLiveCurrentHead) {
    const { logs, live } = await readWithLiveRound(options, repoRoot);
    if (live !== -1 && isRerunRound(logs, live)) current = 0;
  }
  const count = effectiveRounds(closed.filter((_, i) => !isRerunRound(closed, i))).length + unreadable + current;
  return { count, fromHead: closed.at(-1)?.headSha?.trim().toLowerCase() };
}

export async function countCompletedRounds(options, context) {
  return (await completedRoundState(options, context)).count;
}

/** The cap and the persisted cause must select the same context across checkouts. */
export async function readRoundBase(options, { repoRoot, contextTmpRoot }) {
  for (const root of new Set([contextTmpRoot, options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot), undefined])) {
    const recorded = (await readGateContext({ ...options, tmpRoot: root }, { repoRoot }).catch(() => null))?.baseFreshness?.base;
    if (typeof recorded === "string" && recorded) return recorded;
  }
}

/**
 * Round-cap state of the round being posted (GATE-EXEC-ROUND-CAP). This resolves the draft_gate cap only, so any
 * other gate is never past it; the pre_approval_gate cap lives in countCapRounds and decideCapRound (GATE-EXEC-CAP-BRAKES). One resolver for the judge pass, the ledger writer and the fixer emitter.
 * The round is a {@link countCapRounds} count, so a base-merge-forced round never counts. The PR base is `prBase`, else the base the head's gate-context artifact (under `contextTmpRoot`) recorded; with neither it refuses when a merge commit lies between the latest round and this head or the merge probe fails (an unknown head, a shallow clone, a timeout); `prBase: null` keeps the raw count.
 * @returns {Promise<{ pastCap: boolean, round: number, cap: number, lowFixCapped: boolean }>}
 */
export async function resolveDraftRoundCap(options, { repoRoot, includeLiveCurrentHead = false, prBase, contextTmpRoot }) {
  // GATE-EXEC-LOW-ROUND-FLOOR: a low defer floors at reject from round 2 on; pastCap only stops that floor and rejects an all-nit act. The pre_approval_gate round count is countCapRounds, not this resolver.
  if (options.gate !== "draft_gate") return { pastCap: false, round: 0, cap: 0, lowFixCapped: options.gate === "pre_approval_gate" };
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const cap = resolveGateConfig(config, "draft").maxReviewRounds;
  const base = prBase === undefined ? await readRoundBase(options, { repoRoot, contextTmpRoot }) : prBase;
  // Closed rounds already carry their cause. Only the current head needs git.
  let round;
  if (base === undefined) {
    const { count, fromHead: from } = await completedRoundState(options, { repoRoot, includeLiveCurrentHead });
    round = count;
    const head = String(options.headSha).trim().toLowerCase();
    const unresolved = (why) => new Error(`round_cap_base_unresolved: no gate-context artifact under --context-tmp-root, the ledger tmp root or the checkout tmp records the PR base, so a base-merge-forced round cannot be told from a real one${why}; pass --context-tmp-root (the tmp root that holds this head's gate-context artifact) (GATE-EXEC-ROUND-CAP).`);
    if (from && from !== head) {
      // Only exit 0 with empty stdout rules a merge out; a nonzero exit, a spawn error or a timeout (an unknown head, a shallow clone) is unresolved.
      const merges = await runGitCommand(["rev-list", "--merges", "--max-count=1", `${from}..${head}`], { repoRoot, timeout: 30_000 }).catch((error) => ({ code: null, stderr: String(error?.message ?? error) }));
      if (merges.code !== 0) throw unresolved(` (the merge probe ${from}..${head} failed: ${String(merges.stderr ?? "").trim() || `exit ${merges.code}`}; fetch the missing commit)`);
      if (merges.stdout.trim().length > 0) throw unresolved("");
    }
  } else {
    round = await countCapRounds(options, { repoRoot, prBase: base, includeLiveCurrentHead });
  }
  const pastCap = isPastRoundCap(round, cap);
  // A low defer floors at reject from round 2 on (ADR 0339); pastCap only stops that floor and rejects an all-nit act.
  return { pastCap, round, cap, lowFixCapped: false };
}

/** Act items of the closed prior rounds as `{ fingerprint, file, line, title }`, one per fingerprint. */
export async function listPriorActItems(options, { repoRoot }) {
  const items = new Map();
  for (const log of await readClosedPriorRoundLogs(options, { repoRoot })) {
    for (const f of listOpenActItems(log.findings)) {
      const fingerprint = fingerprintFinding(f);
      if (!items.has(fingerprint)) items.set(fingerprint, { fingerprint, file: resolveFindingFile(f) ?? null, line: Number.isInteger(f.line) ? f.line : null, title: f.judgeTitle ?? f.summary });
    }
  }
  return [...items.values()];
}

const CAP_STOP_RECOVERY = "stop: report_blocked with blockedOn operator_decision; the operator raises gates.<draft|preApproval>.maxReviewRounds (0 disables the ceiling) or retires the PR route (GATE-EXEC-CAP-BRAKES)";

/** The one closure-round fromHead derivation: the head of the latest closed ledger; throws when it is not a non-blank string. */
export function closureFromHeadOf(closed) {
  const last = closed.at(-1)?.headSha;
  if (typeof last !== "string" || last.trim().length === 0) {
    throw Object.assign(new Error("closure round reached but the latest closed prior round's head cannot be recovered (no closed round of this gate at another head is readable)"), {
      closureHeadUnrecoverable: true,
      recovery: CAP_STOP_RECOVERY,
    });
  }
  return last.trim().toLowerCase();
}

/**
 * The one past-cap closure round (GATE-EXEC-ROUND-CAP, GATE-EXEC-CAP-BRAKES): a round of `options.gate` whose cap-round count is cap+1 or cap+2.
 * Returns null for any other round; otherwise the head of the latest closed prior round (the fix delta starts there) and the prior act items to verify.
 */
export async function resolveClosureRound(options, { repoRoot, cap, round }) {
  if (!(cap > 0)) return null;
  const count = round ?? await countCapRounds(options, { repoRoot });
  if (decideCapRound({ round: count, cap }).action !== "scoped_final_round") return null;
  const closed = await readClosedPriorRoundLogs(options, { repoRoot });
  // No readable closed round at another head and at least one at the current head: no fix delta to scope, so the round runs in full.
  if (closed.length === 0 && (await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead: true })).length > 0) return null;
  return { fromHead: closureFromHeadOf(closed), priorActItems: await listPriorActItems(options, { repoRoot }) };
}

/** `head` is reached from `fromHead` by merges only (no non-merge commit outside the base), so a conflicted merge resolution is a forced round too. */
export async function isBaseMergeRound({ fromHead, head, mainRef, repoRoot }) {
  if (!fromHead || !head || fromHead === head) return false;
  const git = { repoRoot, timeout: 30_000 };
  const ancestor = await runGitCommand(["merge-base", "--is-ancestor", fromHead, head], git);
  if (ancestor.code !== 0) return false;
  // The range must advance the merged base: a merge-base already reachable from fromHead means no new base content.
  const base = await runGitCommand(["merge-base", head, mainRef], git);
  if (base.code !== 0) return false;
  const merged = await runGitCommand(["merge-base", "--is-ancestor", base.stdout.trim(), fromHead], git);
  if (merged.code !== 1) return false;
  const nonMerges = await runGitCommand(["rev-list", "--no-merges", "--count", `${fromHead}..${head}`, `^${mainRef}`], git);
  return nonMerges.code === 0 && nonMerges.stdout.trim() === "0";
}

/** Both gates discount a current base merge when the PR base is available. */
export async function countCapRounds(options, { repoRoot, prBase, includeLiveCurrentHead = false }) {
  const { count, fromHead } = await completedRoundState(options, { repoRoot, includeLiveCurrentHead });
  if (!prBase) return count;
  const head = String(options.headSha).trim().toLowerCase();
  return await isBaseMergeRound({ fromHead, head, mainRef: `origin/${prBase}`, repoRoot }) ? count - 1 : count;
}

/** The delta's start tree: `fromHead` merged with the current base, so what a base merge brought is not in the closure diff. A conflicted merge-tree, or a failed one (exit 128 or older git), keeps `fromHead`, so the diff then holds base hunks (an over-count). */
export async function closureDeltaFrom({ fromHead, headSha, prBase, repoRoot, runGit = runGitCommand }) {
  const mergedBase = await runGit(["merge-base", headSha, `origin/${prBase}`], { repoRoot, timeout: 30_000 });
  const virtual = mergedBase.code === 0 ? await runGit(["merge-tree", "--write-tree", "--no-messages", fromHead, mergedBase.stdout.trim()], { repoRoot, timeout: 30_000 }) : { code: 128 };
  return { conflicted: virtual.code === 1 && !virtual.signal, merged: virtual.code === 0, from: virtual.code === 0 ? virtual.stdout.split("\n")[0].trim() || fromHead : fromHead };
}

/** Sorted fingerprints of the acted clusters of one round ledger: the act list's unit (capRoundActList), the only fingerprints the emitter binds a focus item to. */
export const actFingerprintSet = (log) => capRoundActList(log.findings, log.headSha).map((a) => a.fingerprint).sort();

/** Whether the closed round at `fromHead`, another head than `options.headSha`, is clean (with a base-only merge since it, the round reviews the whole PR-own diff). */
async function isCleanRoundBefore(options, { repoRoot, fromHead, coordination }) {
  if (fromHead === options.headSha) return false;
  // The posted verdict can be clean while the ledger keeps findings_present (act items closed by operator or coordinator).
  const posted = coordination?.gateEvidence?.[options.gate === "draft_gate" ? "draftGate" : "preApprovalGate"];
  if (posted?.visible && posted.verdict === "clean" && posted.headSha && fromHead.startsWith(posted.headSha)) return true;
  const latest = (await readClosedPriorRoundLogs(options, { repoRoot })).at(-1);
  return Boolean(latest) && String(latest.headSha).trim().toLowerCase() === fromHead && isCleanCapRound({ log: latest });
}

/**
 * The open act items of the latest closed round of this gate, when only base merges (a conflicted one included) follow that round: `{ fromHead, items }`, else null.
 * An operator `defer` or `reject:`, a coordinator decline after that round's ledger and a posted clean verdict close an item.
 * The Copilot body finding is left out, because the detector carries it to the judge.
 */
export async function openItemsBeforeBaseMerge(options, { repoRoot, prBase, coordination }) {
  const ledger = { ...options, tmpRoot: undefined };
  const latest = (await readClosedPriorRoundLogs(ledger, { repoRoot })).at(-1);
  if (!latest) return null;
  const fromHead = String(latest.headSha).trim().toLowerCase();
  const open = listOpenActItems(latest.findings);
  const focus = await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined);
  const closed = new Set([...closedFingerprints(focus), ...declineClosedActFps({ ...coordination, currentHeadSha: fromHead }, [latest], open)]);
  const items = open.filter((f) => f.angle !== COPILOT_BODY_ANGLE && !closed.has(fingerprintFinding(f)));
  if (items.length === 0) return null;
  if (!(await isBaseMergeRound({ fromHead, head: options.headSha, mainRef: `origin/${prBase}`, repoRoot }))) return null;
  if (await isCleanRoundBefore(ledger, { repoRoot, fromHead, coordination })) return null;
  return {
    fromHead,
    items: items.map((f) => ({
      angle: f.angle, severity: f.severity, summary: f.summary, file: resolveFindingFile(f) ?? null, line: f.line ?? null,
      recommendation: f.recommendation ?? null, failingCase: f.failingCase ?? null, defectKey: f.defectKey ?? null, failOpen: f.failOpen === true,
    })),
  };
}

// The direct emitter command covers a merged head with no ledger of its own, where gate coordination can name no fixer step.
const emptyClosureDeltaRecovery = ({ repo, pr, gate, headSha, closureRound }) =>
  `rerun loop gate-coordination --repo ${repo} --pr ${pr} to route the act items of ${closureRound.fromHead} to the fixer; if it names no fixer step, run dev-loops-run scripts/loop/emit-fixer-work-order.mjs --harness <claude|pi|codex> --phase full --repo ${repo} --pr ${pr} --gate ${gate} --head-sha ${headSha} --act-list-file <judge-pass --out of the ${closureRound.fromHead} round>; or operator: close them with --operator-focus-file <path> (GATE-EXEC-CAP-BRAKES)`;

/** Old and unstamped ledgers keep their recorded history. */
export function effectiveRounds(closed) {
  return closed.filter((log) => log.roundCause !== "base_refresh");
}

/** Whether the direct operator focus file (`options.operatorFocusFile`) holds an operator focus decision for each act fingerprint `last` of the latest closed round. An issued fixer plan decides nothing. */
export async function operatorDecidedLatestRound(options, { repoRoot, last }) {
  const decided = new Set(((await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined))?.items ?? []).filter((item) => item.decision !== undefined).map((item) => item.fingerprint));
  return last.length > 0 && last.every((fp) => decided.has(fp));
}

/**
 * GATE-EXEC-CAP-BRAKES: the one operator-clear predicate of the cap stops. Whether the direct operator focus file covers every act fingerprint of the latest of the closed `logs`.
 * The decision names the round's own act items by fingerprint; nothing else is read, so a rerun at the same head gives the same answer.
 */
export const operatorClearsCapStop = (options, { repoRoot, logs }) => operatorDecidedLatestRound(options, { repoRoot, last: actFingerprintSet(logs.at(-1)) });

/** The act fingerprints of the latest closed round: the items a past-ceiling refusal names for the operator decision. */
export async function latestActFingerprints(options, { repoRoot, includeLiveCurrentHead = false }) {
  const latest = (await readClosedPriorRoundLogs(options, { repoRoot, includeLiveCurrentHead, includeRetainedCurrentHead: true })).at(-1);
  return latest ? actFingerprintSet(latest) : [];
}

/**
 * The grant facts of `round` (a countCapRounds value) of the gate and head in `options`, and whether the operator granted that round.
 * A grant binds repo, PR, gate, round and head, so a rerun at the same head reads it again and the next round or head does not.
 * @returns {{ granted: boolean, keyProblem: string|null, facts: object }}
 */
export function readOperatorRoundGrant(options, { round, env = process.env }) {
  const facts = { gate: options.gate, round, repo: options.repo, pr: options.pr, headSha: String(options.headSha).trim().toLowerCase() };
  return { ...readRoundGrant(facts, env), facts };
}

/** The `recovery` of a `round_cap_reached` refusal past the ceiling: the open act fingerprints of the latest closed round, the commands that take the operator focus file, and (with `grant`) the grant question filled with every fact. */
export function roundCapRecovery(fingerprints, focusFileSpent = false, grant = null) {
  const stop = "stop: report_blocked with blockedOn operator_decision (round_cap_reached)";
  const items = `the open act fingerprints of the latest closed round are ${fingerprints.join(", ") || "none recorded"}`;
  const focusFileCleared = !focusFileSpent && fingerprints.length > 0;
  const filled = grant ? ` ${describeGrantExit({ ...grant.facts, keyProblem: grant.keyProblem, focusFile: focusFileCleared })}` : "";
  if (!focusFileCleared) {
    return `${stop}; ${FOCUS_FILE_SPENT_TEXT}; ${items}. Commands accepting --operator-focus-file: ${OPERATOR_FOCUS_COMMANDS} (GATE-EXEC-CAP-BRAKES)${filled}`;
  }
  return `${stop}; ${items}; the operator passes --operator-focus-file <path> to ${OPERATOR_FOCUS_COMMANDS}; ${ROUND_CAP_ONCE_RULE} (GATE-EXEC-CAP-BRAKES)${filled}`;
}

/** Appends the grant and keyless exits of `grant` to the recovery of an unrecoverable closure head, next to the config key. */
function addGrantExit(error, grant) {
  if (error?.closureHeadUnrecoverable) error.recovery = `${error.recovery} ${describeGrantExit({ ...grant.facts, keyProblem: grant.keyProblem })}`;
  return error;
}

function closureFromHeadOrGrantExit(closed, grant) {
  try {
    return closureFromHeadOf(closed);
  } catch (error) {
    throw addGrantExit(error, grant);
  }
}

/**
 * The operator clear of the one round past the ceiling (GATE-EXEC-CAP-BRAKES). The latest closed round's act items count as cleared when the direct
 * operator focus file holds a decision for each fingerprint of a nonempty act list. `grant` is the ungranted grant read of this round.
 * Returns the scoped round input `{ fromHead, priorActItems }`, or null.
 */
async function resolveOperatorClearedRound(options, { repoRoot, includeLiveCurrentHead = false, grant }) {
  const last = await latestActFingerprints(options, { repoRoot, includeLiveCurrentHead });
  if (!(await operatorDecidedLatestRound(options, { repoRoot, last }))) return null;
  // The latest completed review authorizes the rebuild. The delta still starts at the preceding distinct head.
  const closed = await readClosedPriorRoundLogs(options, { repoRoot });
  return { fromHead: closureFromHeadOrGrantExit(closed, grant), priorActItems: await listPriorActItems(options, { repoRoot }) };
}

/**
 * Whether `round` of a gate with cap `cap` is past the ceiling (cap+2) and not cleared by the operator (GATE-EXEC-CAP-BRAKES): the shared refusal
 * of the draft_gate poster and detector, so the scoped rounds cap+1 and cap+2 are never refused. A clear opens round cap+3 only. `round` is a {@link countCapRounds} count.
 */
export async function refusesPastScopedRound(options, { repoRoot, cap, round, includeLiveCurrentHead = false, bodySha256 = null, env = process.env }) {
  // A poster passes the digest the rerun read: the retained round it superseded makes the post a body-only rerun, which is no cap round (GATE-EXEC-BODY-ONLY-RERUN).
  let bodyOnlyRerun = await isBodyOnlyRerun(options, { repoRoot, bodySha256, includeLiveCurrentHead });
  // The finished rerun of a mixed list: the poster reads no live ledger, so the stamp of the live ledger proves the rerun (never a later operator decision).
  if (!bodyOnlyRerun && !includeLiveCurrentHead) {
    const { logs, live } = await readWithLiveRound(options, repoRoot);
    bodyOnlyRerun = live !== -1 && isStampedRerun(logs, live);
  }
  const decision = decideCapRound({ round, cap, bodyOnlyRerun });
  if (decision.reason !== "round_cap_reached") return false;
  // The operator grant of exactly this round is checked before the cap+3 focus-file clear.
  const grant = readOperatorRoundGrant(options, { round, env });
  return !grant.granted && !(isOperatorClearRound(round, cap) && await resolveOperatorClearedRound(options, { repoRoot, includeLiveCurrentHead, grant }));
}

/**
 * Whether the head's latest ledger (live, or retained once the automatic retirement moved it) is a round of PR-body act items that read a PR body other than `bodySha256` (default: `options.prBody`'s digest; GATE-EXEC-BODY-ONLY-RERUN).
 * With a `config` (issue 3667) it also requires a body-reading angle in the head's gate context `resolvedAngles`, read from the writer's checkout tmp or the ledger tmp root; a missing or unreadable context, or a non-array `resolvedAngles`, gives false.
 */
export async function isBodyOnlyRerun(options, { repoRoot, bodySha256 = prBodySha256(options.prBody), includeLiveCurrentHead = true, config = null, operatorClosed = new Set() }) {
  if (typeof bodySha256 !== "string") return false;
  const head = String(options.headSha).trim().toLowerCase();
  const closed = await readClosedPriorRoundLogs(options, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead });
  const latest = closed.filter((log) => String(log.headSha).trim().toLowerCase().startsWith(head)).at(-1);
  if (!latest || bodyOnlySupersededDigest(latest, bodySha256, operatorClosed) === null) return false;
  if (config === null) return true;
  // The emitter retires only when a unit holds a body-reading angle (issue 3667); a missing or unreadable context keeps the earlier routing.
  // shortcut: reads the context's resolvedAngles, not the pending units after carry; upgrade if carried-only rounds matter.
  // The worktree-local live context wins: the writer keeps it under the tmp of the checkout it ran in, while the ledger is main-anchored, so probe every checkout's tmp and then the ledger tmp root.
  const contextPaths = [
    ...resolveLedgerCheckouts(repoRoot).map((root) => path.resolve(root, buildGateContextPath({ ...options, tmpRoot: options.tmpRoot || "tmp" }))),
    path.resolve(repoRoot, buildGateContextPath({ ...options, tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot) })),
  ];
  for (const contextPath of new Set(contextPaths)) {
    try {
      const { resolvedAngles } = JSON.parse(await readFile(contextPath, "utf8"));
      return Array.isArray(resolvedAngles) && resolvedAngles.some((angle) => readsPrBody(angle, config));
    } catch { /* absent or unreadable at this root: try the next */ }
  }
  return false;
}

/**
 * The scoped final round of a draft_gate or pre_approval_gate (GATE-EXEC-CAP-BRAKES): the one cap decision of the context writer.
 * Returns `{ fromHead, priorActItems }` for the scoped round, null for a full round, and throws the policy reason (with a `recovery` stop route) when the round goes to the operator.
 */
export async function resolveScopedFinalRound(options, { repoRoot, prBase, config, env = process.env }) {
  const cap = resolveGateConfig(config, mapGateToConfigKey(options.gate)).maxReviewRounds;
  if (!(cap > 0)) return null;
  const round = await countCapRounds(options, { repoRoot, prBase, includeLiveCurrentHead: true });
  // Issue 3604: the same-head rerun after a PR-body edit of a round of PR-body act items is no cap round and has no fix to budget.
  if (await isBodyOnlyRerun(options, { repoRoot, operatorClosed: await readOperatorClosed(options, repoRoot) })) return null;
  const decision = decideCapRound({ round, cap });
  if (decision.action === "operator") {
    // GATE-EXEC-CAP-BRAKES: a granted round past the ceiling is a full round, checked before the focus-file clear.
    const grant = readOperatorRoundGrant(options, { round, env });
    if (decision.reason === "round_cap_reached" && grant.granted) return null;
    // An operator clear of the latest round's act items opens exactly one more scoped round (round cap+3); a later round is refused again.
    const cleared = isOperatorClearRound(round, cap) ? await resolveOperatorClearedRound(options, { repoRoot, includeLiveCurrentHead: true, grant }) : null;
    if (cleared) return cleared;
    // The refusal names the open act items of the latest closed round, every command that takes the operator focus file and the grant question.
    const fingerprints = await latestActFingerprints(options, { repoRoot, includeLiveCurrentHead: true });
    const named = fingerprints.length > 0 ? ` Open act items: ${fingerprints.join(", ")}.` : "";
    throw Object.assign(new Error(`${describeCapStop(decision)}.${named} Report blocked with blockedOn operator_decision.`), { recovery: roundCapRecovery(fingerprints, isFocusFileSpent(round, cap), grant) });
  }
  if (decision.action !== "scoped_final_round") return null;
  try {
    return await resolveClosureRound(options, { repoRoot, cap, round });
  } catch (error) {
    if (!error?.closureHeadUnrecoverable) throw error;
    // Round cap+1 or cap+2 whose closure head cannot be recovered: a grant of this round runs it in full, else the refusal names the grant question next to the config key.
    const grant = readOperatorRoundGrant(options, { round, env });
    if (grant.granted) return null;
    throw addGrantExit(error, grant);
  }
}

/**
 * The act refs of a ledger's open act items, as the fixer act list yields them: clusters reduce as judge-pass.mjs does (the stamped grouping only when
 * every finding is stamped, else clusterFindings), dedupeActListByCluster keeps one finding per cluster, and a repeated
 * fingerprint gets a numeric suffix from its second occurrence. Returns a Map from each open act finding (every cluster member) to its cluster's ref.
 */
function capRoundActSet(findings, headSha) {
  const all = Array.isArray(findings) ? findings : [];
  const clusters = all.every((f) => Number.isInteger(f?.clusterId)) ? clustersFromStampedIds(all) : clusterFindings(all, { headSha }).clusters;
  const act = all.filter(isFixerActItem);
  const kept = dedupeActListByCluster(act, clusters, all);
  const counts = new Map();
  const refs = kept.map((f) => { const fp = fingerprintFinding(f), n = (counts.get(fp) ?? 0) + 1; counts.set(fp, n); return n > 1 ? `${fp}#${n}` : fp; });
  return { all, clusters, act, kept, refs };
}

function capRoundActRefs(findings, headSha) {
  const { all, clusters, act, refs } = capRoundActSet(findings, headSha);
  // kept follows first appearance of each cluster in act order; unresolvable membership stays one entry per finding.
  const clusterOf = new Map();
  clusters.forEach((c, ci) => c.memberIndices?.forEach((m) => clusterOf.set(all[m], ci)));
  const slotOfCluster = new Map();
  const out = new Map();
  let slot = 0;
  for (const f of act) {
    const ci = clusterOf.get(f);
    if (ci === undefined) { out.set(f, refs[slot++]); continue; }
    if (!slotOfCluster.has(ci)) slotOfCluster.set(ci, slot++);
    out.set(f, refs[slotOfCluster.get(ci)]);
  }
  return out;
}

/**
 * The cap round's open act list in the fixer act-list shape: one entry per acted cluster, its `ref` the same cluster ref capRoundActRefs yields.
 * Remediation scope fields are left out: there is no fixer plan or coverage record.
 */
export function capRoundActList(findings, headSha) {
  const { kept, refs } = capRoundActSet(findings, headSha);
  return kept.map((f, i) => ({
    ref: refs[i], fingerprint: fingerprintFinding(f), judgeDisposition: "act", angle: f.angle, severity: f.severity, summary: f.judgeTitle ?? f.summary,
    judgeRationale: f.judgeRationale, file: resolveFindingFile(f) ?? undefined, line: f.line,
    ...(f.remedyKind ? { remedyKind: f.remedyKind } : {}),
  }));
}

/**
 * A clean cap round (ADR 0250): the ledger verdict is `clean` and it holds no open act ref. `capClosed` residue (a past-cap judge defer or reject) does not make a round unclean.
 */
export const isCleanCapRound = (capRound) => capRound?.log?.verdict === "clean" && capRoundActRefs(capRound.log.findings, capRound.log.headSha).size === 0;

/**
 * The cap round of a draft_gate (ADR 0208): the last closed ledger when the completed rounds reached the cap (the count includes a finished live ledger at the current head; an unfinished or in-rewrite ledger never counts) and
 * that ledger is `findings_present` or `clean` (ADR 0250: a clean cap round has no act ref; its `residue` holds only `capClosed` items). Returns `{ log, residue }` or null. `residue` is the cap round's act items and `capClosed` items as
 * `{ fingerprint, file, line, title, disposition }`, the input `pre_approval_gate` receives.
 * `onFailClosed()` is called, with no argument, for an unreadable or missing ledger. The ledger reader returns only clean and findings_present ledgers, so a blocked ledger never reaches it: it does not count toward the cap.
 * The candidate set is the closed prior rounds plus the retained rounds of the current head. A finished live ledger at the current head counts and can be the cap round
 * (a PR-body-only edit leaves the head unchanged), the same count the coordination detector uses (`includeLiveCurrentHead`).
 */
export async function resolveCapRound(options, { repoRoot, onFailClosed = () => {} }) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const cap = resolveGateConfig(config, "draft").maxReviewRounds ?? 0;
  const draft = { ...options, gate: "draft_gate" };
  // The findings ledger is main-anchored: never read it from a relocated --tmp-root.
  const ledger = { ...draft, tmpRoot: undefined };
  if (!(cap > 0) || await countCompletedRounds(ledger, { repoRoot, includeLiveCurrentHead: true }) - 1 < cap) return null;
  // An unreadable ledger counts toward the cap but readClosedPriorRoundLogs drops it, so the cap-round authority could be an earlier round: fail closed.
  let unreadable = 0;
  const picked = (await readClosedPriorRoundLogs(ledger, { repoRoot, includeLiveCurrentHead: true, includeRetainedCurrentHead: true, withPaths: true, onUnreadable: () => { unreadable += 1; } })).at(-1);
  const log = picked?.log;
  // The persisted severity verdict can read `clean` for judge-act mediums whose posted review composes findings_present: an open act item makes the round a cap round too.
  if (unreadable > 0 || !log) { onFailClosed(); return null; }
  if (log.verdict !== "findings_present" && log.verdict !== "clean" && listOpenActItems(log.findings).length === 0) { onFailClosed(); return null; }
  const residue = (Array.isArray(log.findings) ? log.findings : []).filter((f) => isOpenActItem(f) || f?.capClosed).map((f) => ({
    fingerprint: fingerprintFinding(f), file: resolveFindingFile(f) ?? null, line: Number.isInteger(f.line) ? f.line : null, title: f.judgeTitle ?? f.summary, disposition: isOpenActItem(f) ? "act" : "cap_closed",
  }));
  return { log, residue, ledgerPath: picked.ledgerPath, round: cap };
}

/**
 * Known-findings block (GATE-EXEC-FINDING-THREADS): every open or resolved
 * review thread, any author, with full comment bodies, rendered from the
 * default `capture-review-threads.mjs --repo --pr` output. Delivered as a
 * hash-bound required read, never appended to a relayed work order.
 * Throws on a capture without `threads`/`comments` arrays (fail closed).
 *
 * @param {{ threads: Array<{ id: string, isResolved: boolean }>, comments: Array<{ threadId: string, author?: { login?: string }, body?: string }> }} capture
 * @returns {Array<{ threadId: string, isResolved: boolean, comments: Array<{ author: string, body: string }> }>}
 */
export function renderKnownFindings(capture, { viewerOnly = false } = {}) {
  if (!capture || !Array.isArray(capture.threads) || !Array.isArray(capture.comments)) {
    throw new Error("--known-findings must be capture-review-threads.mjs output with threads[] and comments[] arrays");
  }
  // ADR 0238: only trusted comments reach the gate angles. A capture without the `trusted` marker is untrusted.
  // The `review` gate lists only the threads the authenticated user opened and submitted (`viewerOnly`); a pending draft thread is excluded.
  return capture.threads.filter((thread) => thread.untrusted !== true && (!viewerOnly || (thread.viewerOpened === true && thread.pendingDraft !== true))).map((thread) => ({
    threadId: String(thread.id),
    isResolved: thread.isResolved === true,
    comments: capture.comments
      .filter((comment) => comment?.threadId === thread.id && comment.trusted === true)
      .map((comment) => ({ author: comment.author?.login ?? "", body: comment.body ?? "" })),
  }));
}

// A tool-posted thread body opens with HTML comment markers; the summary is the visible text after them.
// A longer text is cut at a word boundary and ends with "…", so the result holds at most `limit` code points.
const oneLineSummary = (text, limit = 160) => {
  const flat = String(text ?? "").replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim();
  const points = Array.from(flat);
  if (points.length <= limit) return flat;
  const head = points.slice(0, limit).join("");
  const space = head.lastIndexOf(" ");
  return `${(space > 0 ? head.slice(0, space) : points.slice(0, limit - 1).join("")).trimEnd()}…`;
};
const isOpenReviewFinding = (f) => f && (f.judgeDisposition === undefined || f.judgeDisposition === null || f.judgeDisposition === "unjudged" || f.judgeDisposition === "act");

/**
 * The earlier items of a `review` round (ADR 2149): the review threads the authenticated user opened and submitted (open or resolved), plus the open findings
 * and the not-addressed `priorItems` of the previous posted round's ledger that no such thread covers. A thread of another author or of a pending draft review is no earlier item.
 * A finding is covered by a thread whose comments carry its finding marker fingerprint.
 * @returns {Array<{ threadId: string, isResolved: boolean, summary: string, comments: Array<{ author: string, body: string }> }>}
 */
export function renderReviewEarlierItems(capture, priorLog) {
  // The summary starts with the location, so the reviewer can place a short inline comment (`src/a.mjs:12: text`, or the path alone without a line).
  const locate = (file, line) => (typeof file === "string" && file ? `${file}${Number.isInteger(line) ? `:${line}` : ""}: ` : "");
  const rawThreads = new Map((Array.isArray(capture?.threads) ? capture.threads : []).map((thread) => [String(thread.id), thread]));
  const covered = new Set();
  const items = renderKnownFindings(capture, { viewerOnly: true })
    .map((thread) => {
      const raw = rawThreads.get(thread.threadId);
      // The comments sort by id, so the opening comment is found by its recorded id (a capture without one falls back to the first comment).
      const root = raw?.rootCommentId ? capture.comments.find((comment) => comment.threadId === thread.threadId && comment.trusted === true && comment.id === raw.rootCommentId) : null;
      // Only the opening comment covers a finding: a reply by another trusted author must not hide an open finding by pasting its marker.
      collectFingerprints(raw?.rootCommentId ? root?.body : thread.comments[0]?.body, covered);
      return { ...thread, summary: `${locate(raw?.path, raw?.line)}${oneLineSummary(root ? root.body : thread.comments[0]?.body)}` };
    });
  const ids = new Set(items.map((item) => item.threadId));
  const ledgerItem = (id, text, location = "", cut = oneLineSummary) => ({ threadId: id, isResolved: false, summary: `${location}${cut(text)}`, comments: [{ author: "ledger", body: String(text ?? "") }] });
  for (const finding of Array.isArray(priorLog?.findings) ? priorLog.findings : []) {
    // ADR 3905: a gate-evidence finding is a tooling finding that stays with the operator, so it never becomes a posted earlier item.
    if (!isOpenReviewFinding(finding) || typeof finding.summary !== "string" || finding.angle === "gate-evidence") continue;
    const fp = fingerprintFinding(finding);
    if (covered.has(fp) || ids.has(`finding:${fp}`)) continue;
    ids.add(`finding:${fp}`);
    items.push(ledgerItem(`finding:${fp}`, finding.summary, locate(resolveFindingFile(finding), finding.line)));
  }
  for (const prior of normalizePriorItems(priorLog?.priorItems)) {
    const priorFp = /^finding:(.+)$/.exec(prior.id)?.[1];
    if (prior.status === "addressed" || ids.has(prior.id) || (priorFp && covered.has(priorFp))) continue;
    ids.add(prior.id);
    // 320 is 160 for the text plus 160 for the location prefix, so a summary that was cut at creation stays unchanged.
    items.push(ledgerItem(prior.id, prior.summary, "", (text) => oneLineSummary(text, 320)));
  }
  return items;
}

/**
 * The closed `review` ledgers that were posted (ADR 4162, 4167): the authenticated user holds a submitted review whose body carries the marker of the ledger's head,
 * directly followed by the review-ledger line with the ledger's `loggedAt`, and whose `submitted_at` is not earlier than that `loggedAt`. Only the newest ledger of a head can count (a later ledger in `logs` with the same head drops the earlier one). A pending draft is no submitted review. No ledger makes no GitHub read.
 * A read that fails stops the build with a rerun recovery, never a guess.
 */
export async function filterPostedReviewLogs(logs, { repo, pr }, { env, run }) {
  if (logs.length === 0) return logs;
  const runtime = { env, ghCommand: "gh", runChild: run };
  let reviews, login;
  try {
    reviews = await listPrReviews({ repo, pr }, runtime);
    login = await resolveAuthenticatedLogin(runtime);
  } catch (error) {
    throw Object.assign(new Error(`prior_round_posting_unreadable: could not read the reviews or the login of PR #${pr} in ${repo} (${error?.message ?? error}); refusing to pick the previous review round without knowing which round was posted.`), { recovery: "rerun this write-gate-context command once GitHub answers" });
  }
  const own = reviews.filter((review) => review.author === login).map((review) => ({ ...readReviewLedgerLine(review.body ?? ""), at: Date.parse(review.submitted_at) }));
  return logs.filter((log, index) => {
    const head = String(log.headSha).trim().toLowerCase();
    // Only the newest closed ledger of a head can count as posted: an older ledger of the same head is superseded, so a finding that only the newer one holds is never skipped.
    if (logs.slice(index + 1).some((later) => String(later.headSha).trim().toLowerCase() === head)) return false;
    const logged = Date.parse(log.loggedAt);
    return own.some(({ marker, ledger, at }) => marker && ledger === log.loggedAt && (head.startsWith(marker) || marker.startsWith(head)) && at >= logged);
  });
}

/**
 * The previous-round decision of a `review` round (ADR 2149). Returns `{ fromHead, paths }` for a follow-up round, else `{ reason }` for a full round:
 * no closed ledger of another head, a delta that cannot be computed or is empty, or a `review` angle the previous ledger does not hold (reviewed or carried).
 */
export async function resolveReviewFollowUp({ repoRoot, prBase, latest, reviewAngles }) {
  if (!latest) return { reason: "no_prior_round" };
  const fromHead = String(latest.headSha).trim().toLowerCase();
  const present = new Set((Array.isArray(latest.provenance?.perAngle) ? latest.provenance.perAngle : []).map((entry) => baseAngleName(String(entry?.angle ?? "").trim()).toLowerCase()));
  const absent = reviewAngles.find((angle) => !present.has(baseAngleName(angle).toLowerCase()));
  if (absent) return { reason: `angle_absent:${absent}` };
  let own;
  try {
    own = await captureMainRelativeChangedFilesSince({ base: fromHead, mainRef: `origin/${prBase}`, repoRoot });
  } catch {
    return { reason: "delta_not_computable" };
  }
  if (!own.reduced) return { reason: "delta_not_computable" };
  if (own.changedFiles.length === 0) return { reason: "delta_empty" };
  // A name that is not valid UTF-8 no longer matches its file as a literal pathspec, so the bundle would drop it silently: compare the exact names (-z) and fall back to the full round on a mismatch.
  const known = new Set(own.incrementalFiles);
  const exact = await runGitCommand(["diff", "--no-ext-diff", "--ignore-submodules=none", "--no-renames", "--name-only", "-z", fromHead, "HEAD"], { repoRoot, timeout: 30_000 }).catch(() => null);
  if (!exact || exact.code !== 0) return { reason: "delta_not_computable" };
  if (exact.stdout.split("\0").some((name) => name && (name.includes("�") || !known.has(name)))) return { reason: "delta_not_computable" };
  // The kept entries hold rename destinations only; the source joins the pathspec so git still pairs the rename in the bundle diff.
  return { fromHead, paths: [...new Set([...own.changedFiles, ...own.renameSources])] };
}

/**
 * The angles a follow-up round dispatches: what the dynamic resolution of both lifecycle gates selects for the delta (mandatory and always-run angles included),
 * every angle with a finding in the previous ledger, the angles that read a PR body that changed at this commit (`bodyChanged`, a same-commit rebuild after a body edit), and `pr-comments` when an earlier item exists.
 * The `gate:full` label (`fullLabel`) skips the diff-class tier and keeps the untiered dynamic selection; it does not dispatch every angle.
 * Every other angle of the `review` set carries from the previous round. Returns `{ dispatched, carried }` in `reviewAngles` order.
 */
export async function selectFollowUpAngles(config, { reviewAngles, latest, diff, hasEarlierItems, bodyChanged, fullLabel, seamInput }, repoRoot) {
  const keys = new Set();
  const add = (name) => keys.add(baseAngleName(String(name)).trim().toLowerCase());
  for (const gate of ["draft_gate", "pre_approval_gate"]) {
    const resolved = await resolveHeadAngles(config, gate, { diff, fullLabel: fullLabel === true, sizeOutcome: null, checkFloors: false, seamInput: { ...seamInput, gate } }, repoRoot);
    for (const angle of resolved?.recommendedAngles ?? []) add(angle);
  }
  for (const finding of Array.isArray(latest?.findings) ? latest.findings : []) if (typeof finding?.angle === "string") add(finding.angle);
  if (hasEarlierItems) add("pr-comments");
  const dispatched = reviewAngles.filter((angle) => keys.has(baseAngleName(angle).toLowerCase())
    || angleReviewSurface(baseAngleName(angle).toLowerCase()).kind === "always"
    || (bodyChanged && readsPrBody(angle, config)));
  return { dispatched, carried: reviewAngles.filter((angle) => !dispatched.includes(angle)) };
}

/**
 * Build the deterministic artifact object (no I/O). Exported for callers that
 * want the artifact shape without writing it.
 *
 * @param {object} options — parsed CLI options shape
 * @returns {object}
 */

// Programmatic entry contract for resolveFanoutDispatch's carriedAngles: an array
// or any iterable of angle names. Reject the two silent-corruption inputs the CLI
// parse already blocks but this seam did not (issue 1778): a bare string (would
// spread into per-character angles) and a non-iterable (would throw a raw
// TypeError on spread) — both with a named error. Returns a trimmed string[]
// (empty for null/undefined).
function normalizeCarriedAnglesArg(carriedAngles) {
  if (carriedAngles == null) return [];
  // A primitive string and a boxed String wrapper are both iterable and would
  // spread into per-character angles; reject both as a bare string.
  if (typeof carriedAngles === "string" || carriedAngles instanceof String) {
    throw new Error("carriedAngles must be an array (or iterable) of angle-name strings, not a bare string — a string spreads into per-character angles");
  }
  if (!Array.isArray(carriedAngles) && typeof carriedAngles[Symbol.iterator] !== "function") {
    throw new Error("carriedAngles must be an array (or iterable) of angle-name strings");
  }
  const list = Array.isArray(carriedAngles) ? carriedAngles : [...carriedAngles];
  return normalizeCarriedAngleElements(list, () => new Error("carriedAngles must contain only non-empty angle-name strings"));
}

/**
 * Resolve the fan-out dispatch plan for a gate round: the
 * dispatch units (`resolveFanoutGroups`), the bounded-concurrency wave plan
 * (`scheduleFanoutWaves` via `scheduleParallelWaves`), and the two knobs
 * (`maxAnglesPerGroup`, `maxConcurrent`). The conductor dispatches
 * wave-by-wave from this plan instead of fire-all-then-retry.
 *
 * Pure composition over the exported config/loop resolvers — this helper owns
 * no angle resolution (it consumes the already-resolved `resolvedAngles`) and
 * no I/O. `config` may be null (a `--angles` override with no loaded config);
 * in that case grouping degrades to auto-chunked singletons under the built-in
 * defaults and `maxConcurrent`/`maxAnglesPerGroup` fall back to their
 * shipped defaults (5/5). When the round's resolved angle set would
 * cap-split into more units than the effective concurrency, whole base units
 * of the DISPATCHABLE set (resolved units minus fully-carried groups) are
 * packed into one wave (see the packing block below), so a carried-forward
 * unit is never re-dispatched; a fully-carried round (an empty dispatchable
 * set) keeps the full grouping for the emitter's zero-unit path, and only a
 * dispatchable plan that itself cannot fit throws `GATE-EXEC-FANOUT-CAPACITY`.
 *
 * @param {import("@dev-loops/core/config").DevLoopConfig|null} config
 * @param {"draft"|"preApproval"} configGate
 * @param {string[]} resolvedAngles
 * @param {{ fullLabel?: boolean, availableReviewers?: number|null, completedAngles?: Iterable<string>, carriedAngles?: Iterable<string>, env?: Record<string, string|undefined>, singleWave?: boolean, unitBound?: number, sizeOutcome?: object|null, changedFiles?: string[]|null, harness?: string, recordedSizeTier?: object }} [options] — `env` defaults to `process.env`; injectable so a caller-boundary test can pin the harness deterministically instead of depending on the ambient environment. `singleWave` (default true) enables packing and the capacity refusal; the review gate passes false. `unitBound` is the same-head context's recorded bound, kept on resume; absent means the default, and a bound above the default survives only when a size tier applies. `harness` (default the env harness) drives the tier model partition. `recordedSizeTier` is the same-head context's `fanout.sizeTier`, reused when size evidence is unavailable.
 * @returns {{ groups: { name: string, angles: string[] }[], wavePlan: { name: string, angles: string[] }[][], maxAnglesPerGroup: number, maxConcurrent: number, unitBound: number, preflight: object, pendingGroups: { name: string, angles: string[] }[], pendingWavePlan: { name: string, angles: string[] }[][] }}
 */
export function resolveFanoutDispatch(config, configGate, resolvedAngles, { fullLabel = false, availableReviewers = null, completedAngles = null, carriedAngles = null, env = process.env, singleWave = true, unitBound: requestedUnitBound, sizeOutcome = null, changedFiles = null, harness: requestedHarness, recordedSizeTier: priorSizeTier } = {}) {
  // Angle-pool order, as the pairing guard re-derives it: auto-chunk
  // boundaries must not depend on the order the angles arrived in.
  const catalogOrder = resolveGateAngleContract(config, configGate).pool ?? [];
  const orderedAngles = orderAnglesByCatalog((Array.isArray(resolvedAngles) ? resolvedAngles : []).filter((a) => typeof a === "string").map((a) => a.trim()), catalogOrder);
  let groups = resolveFanoutGroups(config, configGate, orderedAngles, { fullLabel });
  const maxAnglesPerGroup = resolveMaxAnglesPerGroup(config);
  // Serial (one-at-a-time) dispatch of heavy reviewers when
  // `gates.fanout.sequential` is set — effective concurrency is 1 unit per wave
  // regardless of maxConcurrent, so each heavy reviewer completes and writes its
  // evidence artifact before the next starts. Kept as a distinct emitted field so
  // the gate-context artifact records both the configured cap and the applied
  // serial posture.
  const sequential = resolveFanoutSequential(config);
  const maxConcurrent = resolveFanoutMaxConcurrent(config);
  const effectiveConcurrency = resolveFanoutEffectiveConcurrency(config, env);
  // Mirrors consolidate-fanin.mjs's own --carried-angles mandatory-angle
  // refusal: a name whose review surface always re-runs (a configured
  // mandatory angle, or a hardcoded ALWAYS_INCLUDE evidence/security/
  // description angle) can never legitimately carry forward, so honoring it
  // here would silently drop that angle's dispatch unit from `pendingGroups`
  // with no reviewer ever assigned. Fail closed instead, before it reaches
  // the preflight. Unlike consolidate-fanin.mjs, an unmapped/unknown angle
  // name is NOT rejected here (this seam has no plan-proof cross-check to
  // validate an unrecognized name against, and resolveFanoutGroups already
  // treats an unresolved angle as ungrouped rather than erroring). Like
  // consolidate-fanin.mjs, the name is baseAngleName-collapsed (+lowercase)
  // BEFORE the check: a delta-suffixed always-include spelling (e.g.
  // `renderer-security-delta-at-<sha>`) must still resolve to its base and be
  // refused, not fall through as an unmapped/unknown angle.
  const carriedAnglesList = normalizeCarriedAnglesArg(carriedAngles);
  if (carriedAnglesList.length > 0) {
    const mandatoryAngles = resolveGateAngleContract(config, configGate).mandatoryAngles;
    for (const angle of carriedAnglesList) {
      const key = baseAngleName(angle).toLowerCase();
      const surface = angleReviewSurface(key, { alwaysRerun: mandatoryAngles });
      if (surface.kind === "always") {
        throw new Error(`--carried-angles names "${angle}", which can never legitimately carry forward: it always re-runs (a configured mandatory angle, or a hardcoded ALWAYS_INCLUDE evidence/security/description angle) — resolve-angle-carry-forward.mjs can never mark it carried, so refusing to exclude its dispatch unit here (fail-closed)`);
      }
    }
  }
  // Reviewer-budget preflight. The conductor reads `preflight.dispatch`
  // before spawning any reviewer; on `false` it records the shortfall (this
  // artifact is the resumable record) and stops without dispatching. `null`
  // budget (harness does not expose one) → proceed, no shortfall proven.
  // `completedAngles` (angles with a terminal (clean or findings_present) artifact already stamped at this
  // head) drives the same-head skip-completed resume; `carriedAngles`
  // (angles the fail-closed Phase 1.2 carry-forward seam has proven carried
  // from a prior clean head — resolve-angle-carry-forward.mjs's own result,
  // never guessed here) drives the head-bump half of the same resume:
  // groups whose angles are all complete-or-carried are excluded from
  // `preflight.requiredReviewers` and from `pendingGroups`, so the conductor
  // dispatches only the shortfall. A wrong/stale carriedAngles input can only
  // shrink the dispatch plan, never grow it past the true group count, so it
  // can under-dispatch but never over-spend the budget or fabricate a clean
  // verdict — entry refusal above catches a mandatory/ALWAYS_INCLUDE name,
  // the coverage check catches a configured-mandatory angle, and the merge
  // check catches a stale current-head verdict marker; a wrongly-carried
  // non-mandatory angle's under-dispatch is visible only in this artifact's
  // own carried-angle provenance. Pass the already-materialized
  // `carriedAnglesList`, not the raw `carriedAngles` option: the latter may be
  // a one-shot iterable already exhausted by the spread above, which would
  // silently exclude nothing and record empty provenance.
  // Single-wave packing: when the round's FULL resolved angle set would
  // cap-split into more than effectiveConcurrency dispatch units, merge whole
  // base units (packDispatchUnits) so the round stays one wave. The packing is
  // derived from the full resolved-angle grouping, NEVER from the
  // completed/carried-filtered pending set: packDispatchUnits is a pure function
  // of its input, so wave 1 and every same-head resume derive the IDENTICAL
  // packed units and the recorded membership (readContextFanout + dispatchUnitsFromFanout) still
  // admits the reviewers the completed wave was dispatched under — re-deriving
  // the grouping from a shrunk pending set re-planned a different membership and
  // refused a legitimate resume. The pending/shortfall subset is then whatever
  // those same packed units leave after completed-or-carried exclusion (a
  // partially-complete packed unit is re-dispatched whole — the unit-level
  // membership the pairing guard needs). It never runs when the count already
  // fits, under sequential dispatch, or in per-angle mode (both explicit
  // opt-outs). No fit refuses fail-closed before any artifact write.
  // `singleWave: false` (the standalone review gate, whose full-PR angle set
  // exceeds single-wave capacity) keeps the multi-wave plan unchanged.
  const perAngleMode = config?.gates?.fanout?.mode === "per-angle";
  let unitBound = resolveReviewerUnitBound(requestedUnitBound);
  // ADR 0278 size tier: an eligible round packs whole base units, per
  // resolved model, into units of at most the tier's bound. This replaces the
  // single-wave packing below; verification re-derives the unpacked base units.
  // An applied tier still packs under `sequential: true`; only the wave scheduler serializes the units.
  let tierDecision = resolveFanoutSizeTier(config, singleWave ? configGate : "review", { sizeOutcome, changedFiles, hasFullLabel: fullLabel });
  // A same-head rebuild without size evidence reuses the recorded applied tier, so the membership wave 1 dispatched on stays round-stable; any other reason re-derives.
  let reusedTier = false;
  if (tierDecision.reason === "size_outcome_unavailable" || tierDecision.reason === "changed_files_unavailable") {
    const recorded = priorSizeTier?.tier;
    const configured = (config?.gates?.fanout?.sizeTiers ?? []).find((t) => t.maxWholeLogicLoc === recorded?.maxWholeLogicLoc && t.maxAnglesPerUnit === recorded?.maxAnglesPerUnit);
    const presentLoc = sizeOutcome?.wholeLogicLoc;
    // Only absent evidence, or valid evidence within the recorded tier with unavailable changed files, reuses it. Present malformed evidence and evidence above the tier re-derive.
    const fits = sizeOutcome == null
      || (tierDecision.reason === "changed_files_unavailable" && typeof presentLoc === "number" && Number.isFinite(presentLoc) && presentLoc >= 0 && presentLoc <= configured?.maxWholeLogicLoc);
    if (configured && fits) {
      tierDecision = { tier: configured, reason: "size_tier_applied" };
      reusedTier = true;
    }
  }
  const sizeTierReasons = [tierDecision.reason];
  let tierPacked = false;
  if (tierDecision.tier) {
    const tierBound = resolveReviewerUnitBound(tierDecision.tier.maxAnglesPerUnit);
    const tierNames = configuredFanoutGroupNames(config);
    const carried = new Set(carriedAnglesList.map((a) => baseAngleName(a).trim().toLowerCase()));
    const dispatchable = groups.filter((g) => !(Array.isArray(g?.angles) && g.angles.length > 0 && g.angles.every((a) => carried.has(baseAngleName(String(a)).trim().toLowerCase()))));
    const harness = requestedHarness ?? resolveRuntimeHarness(env);
    const modelOf = (angle) => (config ? resolveRoleModel(config, { role: angle, harness, kind: "angle", gate: singleWave ? configGate : undefined }) : null);
    const byModel = new Map();
    let mixedBaseUnit = false;
    for (const unit of expandDispatchUnits(dispatchable, tierNames, tierBound)) {
      const models = new Set(unit.angles.map(modelOf));
      if (models.size > 1) mixedBaseUnit = true;
      const key = [...models][0] ?? null;
      byModel.set(key, [...(byModel.get(key) ?? []), unit]);
    }
    if (byModel.size === 0 || mixedBaseUnit) {
      sizeTierReasons[0] = mixedBaseUnit ? "mixed_model_base_unit" : "no_dispatchable_units";
    } else {
      // shortcut: first-fit decreasing is not guaranteed minimal for every set, upgrade when a measured case needs exact bin packing.
      const packed = [...byModel.values()].flatMap((units) => packDispatchUnits(units, Infinity, tierBound));
      if (singleWave && !sequential && expandDispatchUnits(packed, tierNames, tierBound).length > effectiveConcurrency) {
        // Keep the single-wave guarantee: the existing path below packs to one wave or throws GATE-EXEC-FANOUT-CAPACITY.
        sizeTierReasons[0] = "over_concurrency";
      } else {
        groups = packed;
        unitBound = tierBound;
        tierPacked = true;
        if (byModel.size > 1) sizeTierReasons.push("model_partition");
        if ([...byModel.values()].some((units) => units.reduce((n, u) => n + u.angles.length, 0) > tierBound)) sizeTierReasons.push("unit_bound_reached");
      }
    }
  }
  // No tier backs a recorded bound above the default, so existing grouping never inherits one from an earlier tiered build at this head.
  if (!tierPacked) unitBound = Math.min(unitBound, REVIEWER_UNIT_MAX_ANGLES);
  if (!tierPacked && singleWave && !sequential && !perAngleMode) {
    const configuredGroupNames = configuredFanoutGroupNames(config);
    const baseUnits = expandDispatchUnits(groups, configuredGroupNames, unitBound);
    if (baseUnits.length > effectiveConcurrency) {
      // The DISPATCHABLE set: the resolved units minus every group whose angles
      // are ALL carried forward — a set fixed for the whole round (proven for
      // this head), so wave 1 and every same-head resume derive the IDENTICAL
      // dispatchable plan. It deliberately excludes ONLY carried angles, never
      // the completed set (that grows after a partial wave, and re-planning on
      // it recorded a different membership — the round-2 regression this
      // derivation avoids), and never drops carried angles from a group that
      // still has fresh ones (the recorded membership keeps every angle;
      // reviewerBudgetPreflight strips carried angles from pendingGroups, issue 2511).
      const carriedKeys = new Set(carriedAnglesList.map((a) => baseAngleName(a).trim().toLowerCase()));
      const dispatchableGroups = groups.filter((g) => !(Array.isArray(g?.angles) && g.angles.length > 0 && g.angles.every((a) => carriedKeys.has(baseAngleName(String(a)).trim().toLowerCase()))));
      const dispatchableUnits = expandDispatchUnits(dispatchableGroups, configuredGroupNames, unitBound);
      if (dispatchableUnits.length > 0) {
        // Pack the DISPATCHABLE set, NEVER the full resolved set. The full set
        // still holds every fully-carried base unit, so packing it and
        // assigning `groups = packed` re-dispatched a fully-carried unit that a
        // full-set pack had merged with a fresh one — re-reviewing carried
        // angles on every packed re-gate and contradicting the carry-forward
        // rule ("subtract, never substitute: dispatch every current-head
        // resolved angle minus the plan's `carried` angles"). Carried angles
        // are round-stable (proven for this head), so packing them out keeps
        // this a round-stable packing input: a same-head resume re-derives the
        // IDENTICAL units (the growing COMPLETED set is still excluded).
        const packedDispatchable = dispatchableUnits.length > effectiveConcurrency ? packDispatchUnits(dispatchableUnits, effectiveConcurrency, unitBound) : null;
        if (dispatchableUnits.length > effectiveConcurrency && packedDispatchable === null) {
          // The dispatchable plan itself cannot fit one wave: refuse and name
          // the set actually counted (the resolved count and the fresh subset)
          // so a carry-forward round is never mislabeled as all-fresh.
          const resolvedAngleCount = baseUnits.reduce((sum, unit) => sum + unit.angles.length, 0);
          const freshAngleCount = dispatchableUnits.reduce((sum, unit) => sum + unit.angles.filter((a) => !carriedKeys.has(baseAngleName(String(a)).trim().toLowerCase())).length, 0);
          const capacity = effectiveConcurrency * unitBound;
          throw new Error(`GATE-EXEC-FANOUT-CAPACITY: refusing — the round resolves ${resolvedAngleCount} angles (${freshAngleCount} fresh, ${resolvedAngleCount - freshAngleCount} carried forward) in ${dispatchableUnits.length} base dispatch units that do not fit one wave of effective maxConcurrent ${effectiveConcurrency} units x ${unitBound} angles (capacity ${capacity}); raise gates.fanout.maxConcurrent, disable angles, or rely on dynamic pruning to shrink the round`);
        }
        // Emit the dispatchable plan — it IS what will be dispatched, so it is
        // what the recorded membership must name. Packed base units when
        // packing ran; the unsplit dispatchable grouping when it already fits
        // (mirrors the full-set path, which records `resolveFanoutGroups`
        // output and lets the emitter cap-split it).
        groups = packedDispatchable ?? dispatchableGroups;
      }
      // A fully-carried round (`dispatchableUnits` empty) keeps the full
      // grouping: nothing is dispatched, and the emitter's all-carried
      // zero-unit path keys on `fanout.groups` seeing every angle.
    }
  }
  // Issue 2511: the preflight strips carried angles per unit, so it must see the
  // cap-split dispatch units (each a subset of one recorded unit), never the
  // unsplit group: stripping before the split moved angles across a part boundary.
  const dispatchGroupNames = configuredFanoutGroupNames(config);
  const preflight = reviewerBudgetPreflight(expandDispatchUnits(groups, dispatchGroupNames, unitBound), availableReviewers, { completedAngles, carriedAngles: carriedAnglesList, unitBound });
  const wavePlan = scheduleFanoutWaves(groups, effectiveConcurrency);
  const pendingGroups = preflight.pendingGroups;
  const pendingWavePlan = scheduleFanoutWaves(pendingGroups, effectiveConcurrency);
  // The plan's size-tier record (AC4): present whenever the loaded config carries a sizeTiers list.
  const wholeLogicLoc = Number.isFinite(sizeOutcome?.wholeLogicLoc) ? sizeOutcome.wholeLogicLoc : (reusedTier && Number.isFinite(priorSizeTier?.wholeLogicLoc) ? priorSizeTier.wholeLogicLoc : null);
  const sizeTier = Array.isArray(config?.gates?.fanout?.sizeTiers)
    ? { wholeLogicLoc, tier: tierPacked ? tierDecision.tier : null, angleCount: groups.reduce((n, g) => n + g.angles.length, 0), unitCount: expandDispatchUnits(groups, dispatchGroupNames, unitBound).length, reasons: sizeTierReasons }
    : undefined;
  return { groups, wavePlan, sequential, maxAnglesPerGroup, maxConcurrent, effectiveConcurrency, unitBound, ...(sizeTier ? { sizeTier } : {}), preflight, pendingGroups, pendingWavePlan };
}

export function buildGateContextArtifact(options) {
  const artifact = {
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    ...(options.harness ? { harness: options.harness } : {}),
    resolvedAngles: [...options.angles],
    rationale: Array.isArray(options.rationale) ? options.rationale : [],
    scope: {
      headSha: options.headSha,
      changedFiles: Array.isArray(options.changedFiles) ? options.changedFiles : [],
      diffPath: options.diffPath ?? null,
      acceptanceCriteria: options.acceptanceCriteria ?? null,
      validationPosture: options.validationPosture ?? null,
      // Absolute path to the run-gate-validation.mjs artifact for this head SHA
      // (GATE-EXEC-VALIDATION-RESOLUTION), threaded into the rendered briefing
      // prefix's trailing "## Validation results at this head" section. Always
      // present (defaulting null) so every caller's scope object has the same
      // key set, unlike the conditionally-added acceptanceCriteriaSource/diffSource
      // fields below (which distinguish "never resolved" from "resolved absent").
      validationResultsPath: options.validationResultsPath ?? null,
    },
  };
  // Act items no fix pass handled before a base merge; consolidate-fanin adds them to the round's ledger.
  if (options.openBeforeMerge) artifact.scope.openBeforeMerge = options.openBeforeMerge;
  // AC3: each resolved angle's declared surface scope (fail-open
  // default "full" — resolveGateAngleScope). Only present when the caller
  // actually computed it (CLI main does, for a non-empty
  // angle set); a bare buildGateContextArtifact call that never resolved
  // scopes leaves this out entirely — backward compatible artifact shape.
  if (options.angleScopes && typeof options.angleScopes === "object" && Object.keys(options.angleScopes).length > 0) {
    artifact.angleScopes = options.angleScopes;
  }
  // AC3: scope name -> emitted companion-briefing-file path, for every
  // non-"full" scope this round actually resolved (declared by some angle
  // AND successfully rendered — see writeGateContext). Absent (never an
  // empty object) when every resolved angle is "full" or every variant
  // attempt failed, so a consumer can test `artifact.briefingVariants?.[x]`
  // without an extra emptiness check.
  if (options.briefingVariants && typeof options.briefingVariants === "object" && Object.keys(options.briefingVariants).length > 0) {
    artifact.briefingVariants = options.briefingVariants;
  }
  // How scope.acceptanceCriteria came to be — "provided" (caller flag,
  // regardless of whether an issue body was also fetched); "linked-issue"
  // (resolved from the PR's closing reference(s), and at least one resolved
  // issue carries the full refinement matrix — Acceptance criteria checklist +
  // DoD checklist + explicit Non-goals, or a linked refinement doc, per
  // detectIssueRefinementArtifact); "linked-issue-unrefined" (resolved, but
  // no linked issue carries the full refinement matrix — a distinguishable
  // "linked, unrefined or matrix-incomplete" marker); or "none"
  // (the PR closes no issue). Only the CLI path sets it, so a null
  // acceptanceCriteria WITH this field means "genuinely absent" and one
  // WITHOUT it means "never resolved".
  if (typeof options.acceptanceCriteriaSource === "string") {
    artifact.scope.acceptanceCriteriaSource = options.acceptanceCriteriaSource;
  }
  // An explicit posture marker distinguishing a full build-once
  // bundle from a thin briefing. Only set by the CLI (`--base` present → "base";
  // absent → "none"); programmatic `writeGateContext` callers
  // that never pass `diffSource` leave the field out entirely, so this stays
  // backward compatible with the artifact shape they already assert on.
  if (typeof options.diffSource === "string" && options.diffSource.length > 0) {
    artifact.scope.diffSource = options.diffSource;
  }
  if (Array.isArray(options.capRoundResidue) && options.capRoundResidue.length > 0) artifact.scope.capRoundResidue = options.capRoundResidue;
  if (options.closureRound && typeof options.closureRound === "object") {
    artifact.scope.closureRound = options.closureRound;
  }
  // ADR 2149: the review follow-up round never sets closureRound, which the judge work order reads as a lifecycle cap round.
  if (options.followUpRound && typeof options.followUpRound === "object") artifact.scope.followUpRound = options.followUpRound;
  if (typeof options.fullRoundReason === "string") artifact.scope.fullRoundReason = options.fullRoundReason;
  // The deterministic, neutral adjacent-code bundle. Only present
  // when the context-builder computed it — keeps the artifact shape backward
  // compatible for callers that build the artifact without an adjacency pass.
  if (options.adjacentCode && typeof options.adjacentCode === "object") {
    artifact.adjacentCode = options.adjacentCode;
  }
  // Whether the reviewed-head filtered diff fits the inline cap ("inline"),
  // exceeds it ("pointer"; the evidence file discloses the size either way and
  // only points at the required `diff` read), or (CLI-only,
  // `--prefix-file`) recorded an orchestrator-authored prefix verbatim
  // ("file" — see writeGateContextWithPrefix below). Only set when a caller
  // actually produced/recorded a prefix (writeGateContext does, always).
  if (typeof options.prefixMode === "string" && options.prefixMode.length > 0) {
    artifact.prefixMode = options.prefixMode;
  }
  // The fan-out dispatch plan — dispatch units (groups), the
  // bounded-concurrency wave plan, and the two knobs (maxAnglesPerGroup,
  // maxConcurrent). The conductor dispatches wave-by-wave from this plan
  // (see skills/docs/gate-review-sub-loop-contract.md). Only present when the
  // caller actually computed it (CLI main does, for a non-empty
  // angle set); a bare buildGateContextArtifact call that never resolved it
  // leaves it out entirely — backward compatible artifact shape.
  if (options.fanoutDispatch && typeof options.fanoutDispatch === "object") {
    artifact.fanout = options.fanoutDispatch;
  }
  // Stale-base preflight result (issue 2885); the CLI sets it on every run.
  if (options.baseFreshness) artifact.baseFreshness = options.baseFreshness;
  // The fan-in and the inline writer refuse a verifiedItems entry outside this list; its presence alone turns that check on.
  const verifiedItemLabels = resolveVerifiedItemLabels(options);
  if (verifiedItemLabels) artifact.verifiedItemLabels = verifiedItemLabels;
  return artifact;
}

/**
 * Resolve the diff-derived scope fields of the CLI `--base` path: the FULL
 * diff prepared for a deterministic `.diff` file, the parsed `changedFiles`,
 * and the neutral `adjacentCode` bundle built once from those changed files.
 *
 * @param {object} input
 * @param {{ nameStatusOutput: string, diffOutput?: string }} [input.diff]
 * @param {string} input.repo
 * @param {number|string} input.pr
 * @param {string} input.gate
 * @param {string} input.headSha
 * @param {string} input.tmpRoot
 * @param {{ repoRoot: string }} opts
 * @returns {Promise<{ diffPath: string|null, diffToWrite: object|null, changedFiles: string[], adjacentCode: object|null, diffOutput: string|null }>}
 */
export async function resolveDiffScope({ diff, repo, pr, gate, headSha, tmpRoot, expansion }, { repoRoot }) {
  const diffOutput = diff?.diffOutput;
  let diffPath = null;
  const changedFiles = parseChangedFiles(diff?.nameStatusOutput);
  if (typeof diffOutput === "string" && diffOutput.length > 0) {
    diffPath = buildGateDiffPath({ repo, pr, gate, headSha, tmpRoot });
  }

  // Build the deterministic, neutral adjacent-code bundle ONCE: for each
  // changed source file, include its 1-hop import out-edges (files it imports)
  // and in-edges (files that import it), plus the files outside the diff that
  // still name an identifier removed from a non-JS file (`references`), with size
  // guards (skip lockfiles/generated/binary/minified) recorded in a stripped manifest. The
  // bundle is an index (path, role, relatedTo, bytes), never file contents.
  // Every independent reviewer is seeded with this identical bundle instead of re-deriving it — work-dedup.
  // Best-effort: bundle computation must never block the context artifact.
  let adjacentCode = null;
  if (changedFiles.length > 0) {
    try {
      adjacentCode = await buildAdjacentBundle({
        changedFiles,
        repoRoot,
        diffText: typeof diffOutput === "string" ? diffOutput : "",
        expansion,
      });
    } catch (err) {
      process.stderr.write(`[gate-context] adjacent-code bundle failed (continuing without adjacentCode): ${err?.message ?? err}\n`);
      adjacentCode = null;
    }
  }

  // Persistence belongs to writeGateContext, after validation/refusal and
  // marker invalidation. The caller must leave prior referenced bytes intact.
  const diffToWrite = diffPath ? { path: diffPath, text: diffOutput.endsWith("\n") ? diffOutput : diffOutput + "\n" } : null;
  return { diffPath, diffToWrite, changedFiles, adjacentCode, diffOutput: typeof diffOutput === "string" ? diffOutput : null };
}

/**
 * Capture a diff against the effective `base` for the CLI `--base <ref>` flag
 * (bare branches use a resolvable origin counterpart; explicit remote refs and
 * revision expressions stay unchanged): `git diff
 * --name-status <base>...HEAD` and `git diff <base>...HEAD`, shaped as the
 * `{ nameStatusOutput, diffOutput }` input `resolveDiffScope`
 * expects. Uses execFileSync with an argv array (no shell), so `base` cannot
 * inject shell syntax; `parseWriteGateContextCliArgs` additionally validates it
 * looks like a plausible ref before this runs.
 *
 * Split posture:
 * - the `--name-status` capture is FAIL-CLOSED: it drives scope.changedFiles +
 *   the adjacentCode bundle, so an unresolvable base / non-git-repo throws and
 *   the CLI writes NO artifact (never a silent thin briefing).
 * - the FULL diff capture is BEST-EFFORT: if it fails (output exceeds maxBuffer,
 *   a rendering error, etc.) we warn and return an EMPTY diffOutput. downstream
 *   resolveDiffScope then leaves scope.diffPath null while still populating
 *   changedFiles + adjacentCode; reviewers fall back to re-deriving the diff
 *   (the existing safety net). scope.diffSource stays "base" — it IS a
 *   base-derived bundle, just without the persisted full diff.
 *
 * @param {string} base
 * @param {{ repoRoot: string, maxBuffer?: number }} opts — maxBuffer overridable for tests
 * @returns {{ nameStatusOutput: string, diffOutput: string }}
 */
// Isolate diff BYTES from ambient global/system gitconfig so every reviewer is
// seeded with an IDENTICAL neutral bundle (build-once). Shared verbatim with
// check-size-budget.mjs so the two capture paths cannot drift; each caller keeps
// its own runGit stdio and captured views. Why each flag:
// color.ui=false + color.diff=false strip ANSI; core.pager=cat neutralizes a
// configured pager; diff.noprefix=false + diff.mnemonicPrefix=false pin the a/ b/
// prefixes (the --no-ext-diff flag is passed per-call below, NOT here, since
// `-c diff.external=` would make git exec the empty string and die).
// Cross-environment reproducibility: diff.algorithm=myers + diff.context=3
// + core.abbrev=12 + core.autocrlf=false pin the diff body / hunk headers /
// blob-id length / line endings; diff.renames=true additionally pins rename
// DETECTION so a moved-and-edited file stays an R### pair in --name-status
// instead of a D+A pair, keeping the SET of changed names stable across boxes.
// core.quotePath=false pins non-ASCII names; readers decode the names git still quotes.
export const DIFF_ISOLATION_FLAGS = [
  "-c", "color.ui=false",
  "-c", "color.diff=false",
  "-c", "core.pager=cat",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.renames=true",
  "-c", "diff.algorithm=myers",
  "-c", "diff.context=3",
  "-c", "core.abbrev=12",
  "-c", "core.autocrlf=false",
  "-c", "core.quotePath=false",
];
export function captureDiffFromBase(base, { repoRoot, maxBuffer = 64 * 1024 * 1024, paths = [], twoDot = false, head = "HEAD" }) {
  const pathspec = paths.length > 0 ? ["--", ...paths] : []; // closure round (ADR 0197): only the PR-own files
  const range = twoDot ? [base, head] : [`${base}...${head}`]; // a merged-base tree is no commit, so it diffs two-dot
  const isolation = paths.length > 0 ? ["--literal-pathspecs", ...DIFF_ISOLATION_FLAGS] : DIFF_ISOLATION_FLAGS;
  const runGit = (args) => execFileSync("git", [...isolation, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer,
    // See gitEnvNoDirOverrides: without this, an inherited GIT_DIR/GIT_WORK_TREE
    // would resolve this diff against a DIFFERENT repo than the worktree-HEAD guard
    // (assertWorktreeAtHead, above) just validated.
    env: gitEnvNoDirOverrides(),
  });
  // FAIL-CLOSED: --name-status feeds changedFiles + adjacentCode (the bundle's core).
  let nameStatusOutput;
  try {
    nameStatusOutput = runGit(["diff", "--no-ext-diff", "--name-status", ...range, ...pathspec]);
  } catch (err) {
    throw new Error(`git diff against --base ${JSON.stringify(base)} failed: ${err?.message ?? err}`);
  }
  // BEST-EFFORT: the full diff only feeds the persisted scope.diffPath; on
  // failure degrade to an empty diffOutput (diffPath becomes null downstream).
  let diffOutput = "";
  try {
    diffOutput = runGit(["diff", "--no-ext-diff", ...range, ...pathspec]);
  } catch (err) {
    process.stderr.write(`[gate-context] full-diff capture against --base ${JSON.stringify(base)} failed (continuing without scope.diffPath): ${err?.message ?? err}\n`);
    diffOutput = "";
  }
  return { nameStatusOutput, diffOutput };
}

/**
 * Write both the JSON context artifact AND its sibling rendered briefing
 * prefix (GATE-EXEC-BRIEFING-PREFIX): the byte-identical invariant block every
 * per-angle reviewer of this gate pass is seeded with, plus the referenced
 * evidence file the prefix binds by sha256 in `artifact.requiredReads`. The
 * evidence `prefixMode` (inline|pointer, from the diff-size cap; or file, when
 * `--prefix-file` records an orchestrator-authored prefix verbatim) is
 * recorded on the JSON artifact so both files stay in sync.
 *
 * @param {object} options — parsed CLI options shape, optionally carrying
 *   `diffOutput`, `prBody`, `issueBody`/`issueSections` (all null-safe; a
 *   caller with none of these still gets a valid — if thin — prefix),
 *   `prefixFile` (a path to an ALREADY-rendered prefix whose exact bytes are
 *   recorded verbatim instead of self-rendering — see the CLI's
 *   `--prefix-file` doc above), and `validationResultsPath` (a path to the
 *   run-gate-validation.mjs artifact; fails closed when missing/unreadable —
 *   see the CLI's `--validation-results` doc above).
 * @param {{ repoRoot?: string }} [runtime]
 * @returns {Promise<{ ok: boolean, path: string, artifact: object, prefixPath: string, evidencePath: string|null, prefixHash: string, prefixMode: "inline"|"pointer"|"file", warning?: string, volatilePath: string, requestPlanPath: string, requestPlan: object }>}
 */
export async function writeGateContext(options, deps = {}) {
  const state = { retiredRound: null };
  try {
    return await writeGateContextBody(options, deps, state);
  } catch (error) {
    // Any failure after the stale-round retirement still tells the caller that state moved (the CLI copies the key into its stderr JSON).
    if (state.retiredRound && error && typeof error === "object") error.retiredRound = state.retiredRound;
    throw error;
  }
}

// The one read of the --known-findings capture file, shared by the review CLI path and writeGateContextBody.
async function readKnownFindingsCapture(knownFindingsPath, repoRoot) {
  try {
    return JSON.parse(await readFile(path.resolve(repoRoot, knownFindingsPath), "utf8"));
  } catch (err) {
    throw new Error(`--known-findings ${JSON.stringify(knownFindingsPath)} is unreadable or not JSON: ${err?.message ?? err}`);
  }
}

async function writeGateContextBody(options, { repoRoot = process.cwd() } = {}, state) {
  // Validate/dedupe options.angles BEFORE any file write. The CLI path
  // already validates via parseAnglesJson; a programmatic caller
  // (a direct writeGateContext call) may pass an
  // unvalidated array straight through, and buildAngleRequestGroups was
  // previously the first validator on that path — running only after the
  // briefing prefix and volatile tail were already written, so a bad angle
  // aborted mid-set and left a partial artifact behind. Both entrypoints now
  // fail closed with the same indexed message before any write happens.
  if (options.angles !== undefined) {
    options.angles = validateAngleList(options.angles);
  }
  // Zero-review-coverage refusal at the SHARED writer boundary every documented
  // entry point routes through (the CLI and a direct
  // writeGateContext call). Placed here, not in main(), because main() only
  // covers the CLI's dynamic-resolution path: `--gate review --angles '[]'`
  // takes the verbatim-override branch (validateAngleList accepts `[]`) and the
  // programmatic callers never pass through main() at all, so an entry-point-
  // local guard let a zero-angle bundle be persisted with zero dispatch groups
  // and zero review coverage — the exact hollow gate this refusal exists to
  // prevent. validateAngleList has already deduped, so an empty array is the
  // only empty outcome.
  if (Array.isArray(options.angles) && options.angles.length === 0) {
    throw new Error(
      `Angle resolution produced zero angles for gate ${options.gate}; refusing to write a gate-context bundle with no review coverage. Check the gate's configured angles/mandatoryAngles.`,
    );
  }
  let preApprovalVerificationId;
  if (options.verifyPreApproval) {
    if (options.gate !== "review" || options.knownFindingsPath || options.carriedAngles?.length || options.prefixFile || options.tmpRoot !== undefined) {
      throw new Error("--verify-pre-approval requires a worktree-local review bundle without known findings, carried angles or a custom prefix");
    }
    const receiptPath = path.resolve(repoRoot, buildPreApprovalVerificationPath(options));
    const receipt = JSON.parse(await readSealed(receiptPath, { requireSeal: true }).catch((cause) => {
      throw new Error("Run gate verify-pre-approval-acts without --ledger to plan a verification round first.", { cause });
    }));
    if (receipt.repo !== options.repo || receipt.pr !== options.pr || receipt.headSha !== options.headSha || !receipt.id
        || receipt.prBodySha256 !== prBodySha256(options.prBody)
        || JSON.stringify(receipt.angles) !== JSON.stringify(options.angles?.slice().sort())) {
      throw new Error("Use the verification plan's exact angles and current PR body. Rerun gate verify-pre-approval-acts to refresh the plan.");
    }
    if (!["base_current", "base_stale_integrate_first"].includes(options.baseFreshness?.status)
        || options.base !== `origin/${options.baseFreshness.base}` || options.closureRound
        || options.diffSource !== "base" || !options.diffToWrite || !options.changedFiles?.length) {
      throw new Error("--verify-pre-approval requires the full PR diff. Pass --base naming the PR's fetched base branch.");
    }
    preApprovalVerificationId = receipt.id;
  }
  const contextPath = buildGateContextPath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || "tmp",
  });
  const briefingPrefixPath = buildGateBriefingPrefixPath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || "tmp",
  });
  const evidencePath = buildGateBriefingEvidencePath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || "tmp",
  });
  const volatilePath = buildGateBriefingVolatilePath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || "tmp",
  });
  const requestPlanPath = buildGateRequestPlanPath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || "tmp",
  });

  // `--validation-results` (GATE-EXEC-VALIDATION-RESOLUTION): fail closed before
  // any write when the supplied path is missing/unreadable — a reviewer must
  // never be pointed at a validation record that does not actually exist.
  // Resolved to an ABSOLUTE path (independent of prefix mode: this feeds
  // scope.validationResultsPath and, in self-rendered mode below, the trailing
  // briefing-prefix section) so the artifact and prefix always agree with
  // whatever CWD produced them, regardless of a later reader's own CWD.
  // GATE-EXEC-VALIDATION-RESOLUTION (pointer half): when --validation-results is
  // omitted, derive the canonical path the producer (run-gate-validation.mjs via
  // buildValidationResultsPath) would have written and use it IF the artifact
  // exists. The export exists precisely so producer and consumer agree on the
  // path; the consumer just never called it. Omitting the flag with NO derived
  // artifact present stays byte-identical to the pre-flag behavior (no
  // validation section).
  if (typeof options.validationResultsPath !== "string" || options.validationResultsPath.length === 0) {
    const derivedValidationResultsPath = buildValidationResultsPath({
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.headSha,
      tmpRoot: options.tmpRoot || "tmp",
    });
    const resolvedDerivedValidationResultsPath = path.resolve(repoRoot, derivedValidationResultsPath);
    try {
      await readFile(resolvedDerivedValidationResultsPath);
      options.validationResultsPath = derivedValidationResultsPath;
    } catch (err) {
      // ENOENT (no derived artifact at the canonical path) is the expected miss:
      // leave validationResultsPath unset so no validation section renders
      // (byte-identical to the pre-derive behavior). Any OTHER read failure
      // (e.g. EACCES/EISDIR — the artifact exists but is unreadable) must fail
      // closed exactly like the explicit --validation-results path, never
      // silently strip the validation evidence a reviewer depends on.
      if (err?.code !== "ENOENT") {
        throw new Error(`GATE-EXEC-VALIDATION-RESOLUTION: derived validation-results ${JSON.stringify(derivedValidationResultsPath)} is unreadable: ${err?.message ?? err}`);
      }
    }
  }

  let validationBytes = null;
  if (typeof options.validationResultsPath === "string" && options.validationResultsPath.length > 0) {
    const resolvedValidationResultsPath = path.resolve(repoRoot, options.validationResultsPath);
    try {
      validationBytes = await readFile(resolvedValidationResultsPath);
    } catch (err) {
      throw new Error(`GATE-EXEC-VALIDATION-RESOLUTION: --validation-results ${JSON.stringify(options.validationResultsPath)} is unreadable: ${err?.message ?? err}`);
    }
    options.validationResultsPath = resolvedValidationResultsPath;
  }

  // `--prefix-file` (an orchestrator that already briefed reviewers with its
  // OWN rendered prefix cannot ever match verify-briefing-prefixes.mjs's
  // on-disk record if this module always writes ITS self-rendered prefix
  // instead): when given, record the supplied file's EXACT BYTES verbatim —
  // no rendering, no trailing-newline normalization — and hash THOSE bytes.
  // prefixMode reports "file" rather than inline|pointer. When omitted, the
  // load-bearing default self-rendered path below runs byte-identically to
  // before.
  let prefixBytes;
  let prefixMode;
  // ADR 0208: pre_approval_gate receives the cap round's residue as round input, in the artifact and in the evidence file its reviewers and judge read.
  const capRoundResidue = options.gate === "pre_approval_gate" ? (await resolveCapRound(options, { repoRoot }))?.residue : undefined;
  let pendingEvidence = null;
  let pendingFilteredDiffParts = [];
  let requiredReads = null;
  // AC3: scope.<name> -> emitted companion-file path. Only built in
  // self-rendered mode — under --prefix-file the CLI never resolves
  // prBody/issueBody, so a variant rendered here would carry the
  // absent-body sentinels even when the orchestrator's OWN recorded prefix
  // states real content (the same false-spec risk resolvePrSpecContext
  // exists to prevent).
  const briefingVariants = {};
  const pendingVariants = new Map();
  // Normalize angleScopes into a LOCAL COPY, before the --prefix-file branch,
  // never mutating the caller's own object: a retried write after a transient
  // variant-write failure below must not inherit a downgrade from a previous
  // call, and --prefix-file records a normalized angleScopes too even though
  // it renders no variant files. Trim (matching normalizeAngleEntry's
  // GATE_ANGLE_SCOPES membership test) and fail open to "full" for any
  // unrecognized/foreign value.
  const rawAngleScopes = options.angleScopes && typeof options.angleScopes === "object" ? options.angleScopes : {};
  const angleScopes = {};
  for (const [angle, scope] of Object.entries(rawAngleScopes)) {
    const trimmed = typeof scope === "string" ? scope.trim() : scope;
    angleScopes[angle] = trimmed !== "full" && !GATE_ANGLE_SCOPES.includes(trimmed) ? "full" : trimmed;
  }
  if (typeof options.prefixFile === "string" && options.prefixFile.length > 0) {
    try {
      prefixBytes = await readFile(path.resolve(repoRoot, options.prefixFile));
    } catch (err) {
      throw new Error(`--prefix-file ${JSON.stringify(options.prefixFile)} is unreadable: ${err?.message ?? err}`);
    }
    if (prefixBytes.length === 0) {
      throw new Error(`--prefix-file ${JSON.stringify(options.prefixFile)} is empty — refusing to record an empty invariant briefing prefix.`);
    }
    prefixMode = "file";
  } else {
    // The diff under review is FILTERED — lockfiles, generated/vendored
    // trees, and any gates.reviewDiff.excludeGlobs from the loaded config are
    // dropped whole-file. `<gate>-<headSha>.filtered.diff` persists it as the
    // required `diff` read in both modes, and the evidence file only points
    // at it (reviewers read the diff once) and lists each excluded path with
    // its reason, so the required read never scales with lockfile churn. The
    // unfiltered diff stays at options.diffPath (scope.diffPath) as the
    // optional `raw-diff` widening read.
    const diffFilter = typeof options.diffOutput === "string" && options.diffOutput.length > 0
      ? filterDiffForInline(options.diffOutput, { excludeGlobs: options.config?.gates?.reviewDiff?.excludeGlobs ?? [] })
      : null;
    const inlineDiffOutput = diffFilter ? diffFilter.filteredDiff : (options.diffOutput ?? null);
    // The filtered diff is persisted as parts that each fit one Read. A diff
    // that fits one part keeps the plain `.filtered.diff` name.
    const diffParts = typeof inlineDiffOutput === "string" && inlineDiffOutput.length > 0
      ? splitDiffIntoParts(inlineDiffOutput.endsWith("\n") ? inlineDiffOutput : `${inlineDiffOutput}\n`)
      : [];
    pendingFilteredDiffParts = diffParts.map((part, index) => ({
      path: buildGateArtifactPath({
        repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp",
        suffix: diffParts.length === 1 ? ".filtered.diff" : `.filtered.part-${index + 1}-of-${diffParts.length}.diff`,
      }),
      text: part.text,
      oversized: part.oversized,
    }));
    const evidence = renderBriefingEvidence({
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.headSha,
      worktreeRoot: reviewedWorktreeRoot(options.headSha, { repoRoot }),
      issueRef: options.acceptanceCriteria ?? null,
      issueBody: options.issueBody ?? null,
      issueSections: options.issueSections ?? null,
      diffOutput: inlineDiffOutput,
      diffPaths: pendingFilteredDiffParts.map((part) => part.path),
      changedFiles: options.changedFiles ?? [],
      excludedFiles: diffFilter?.excludedFiles ?? [],
      adjacentCode: options.adjacentCode ?? null,
      validationResultsPath: options.validationResultsPath ?? null,
      capRoundResidue,
      closureRound: options.closureRound,
      followUpRound: options.followUpRound,
    });
    prefixMode = evidence.prefixMode;
    pendingEvidence = { path: evidencePath, text: evidence.text };
    // Reference seeding: the prefix binds every bulk artifact by sha256 and
    // byte count, so the sentinel's prefix-hash check and the
    // no-rebuild-mid-fan-out guard cover the referenced bytes transitively.
    // The context JSON carries no hash, and it embeds no prefix identity
    // (sharedPrefixHash lives only in the request plan and on sentinels). It
    // is written LAST as the completion marker, and it contains this
    // requiredReads manifest itself plus a per-write loggedAt, so the prefix
    // cannot hash it. Consequence: the context JSON and its .adjacentCode are
    // not tamper-bound.
    const hashed = (kind, readPath, bytes, required) => ({
      kind, path: readPath, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: Buffer.byteLength(bytes), required,
    });
    requiredReads = [hashed("evidence", evidencePath, evidence.text, true)];
    for (const part of pendingFilteredDiffParts) requiredReads.push({ ...hashed("diff", part.path, part.text, true), ...(part.oversized ? { oversized: true } : {}) });
    if (options.diffPath) {
      // Optional widening read. A diff this call does not write binds the
      // on-disk bytes; an unreadable one is omitted, never required.
      let diffBytes = options.diffToWrite?.text;
      if (diffBytes === undefined) diffBytes = await readFile(path.resolve(repoRoot, options.diffPath)).catch(() => undefined);
      if (diffBytes !== undefined) requiredReads.push(hashed("raw-diff", options.diffPath, diffBytes, false));
    }
    if (validationBytes !== null) {
      const relative = path.relative(path.resolve(repoRoot), options.validationResultsPath);
      const outside = relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
      const storedPath = outside ? options.validationResultsPath : relative;
      // Read by field via jq, never whole; the sentinel still verifies the hash.
      requiredReads.push(hashed("validation", storedPath, validationBytes, false));
    }
    requiredReads.push({ kind: "context", path: contextPath, required: false });
    const rendered = renderBriefingPrefix({
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.headSha,
      worktreeRoot: path.resolve(repoRoot),
      contextPath,
      briefingPrefixPath,
      requiredReads,
    });
    prefixBytes = Buffer.from(rendered.text, "utf8");

    // AC3: render one companion file per DISTINCT non-"full" scope actually
    // declared by this round's resolved angles (never every GATE_ANGLE_SCOPES
    // value up front — an angle set that never declares "docs-only" gets no
    // docs-only file). Fail-open to full: any error building a variant
    // normalizes the affected angle(s) back to "full" in the local
    // angleScopes copy rather than leaving them dangling — those angles then
    // read the full prefix. Persistence waits until validation/refusal below.
    const declaredScopes = [...new Set(Object.values(angleScopes))].filter((s) => s !== "full");
    for (const scope of declaredScopes) {
      try {
        const scopePath = buildGateBriefingScopePath({
          repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha,
          scope, tmpRoot: options.tmpRoot || "tmp",
        });
        const variant = renderScopedBriefingVariant(scope, {
          repo: options.repo,
          pr: options.pr,
          gate: options.gate,
          headSha: options.headSha,
          evidencePath,
          contextPath,
          worktreeRoot: path.resolve(repoRoot),
          issueRef: options.acceptanceCriteria ?? null,
          issueBody: options.issueBody ?? null,
          issueSections: options.issueSections ?? null,
          diffOutput: inlineDiffOutput,
          diffPath: options.diffPath ?? null,
          filteredDiffPaths: pendingFilteredDiffParts.map((part) => part.path),
          excludedFiles: diffFilter?.excludedFiles ?? [],
          validationResultsPath: options.validationResultsPath ?? null,
          adjacentCode: options.adjacentCode ?? null,
          rules: resolveClassifyRules(options.config),
          capRoundResidue,
          closureRound: options.closureRound,
          followUpRound: options.followUpRound,
        });
        pendingVariants.set(scope, { path: scopePath, text: variant.text });
        briefingVariants[scope] = scopePath;
        // Pushed after the prefix render: the shared prefix never lists a
        // variant, but the sentinel verifies it and the emitter copies it.
        const { kind, ...identity } = hashed("scoped-evidence", scopePath, variant.text, false);
        requiredReads.push({ kind, scope, ...identity });
      } catch (err) {
        process.stderr.write(
          `[gate-context] scope variant "${scope}" failed to build (continuing without it; affected angles fail open to the full briefing): ${err?.message ?? err}\n`,
        );
        for (const [angle, s] of Object.entries(angleScopes)) {
          if (s === scope) angleScopes[angle] = "full";
        }
      }
    }
  }

  const fullPath = path.resolve(repoRoot, contextPath);
  const loggedAt = new Date().toISOString();
  // Write ORDER matters: stable references and prefix, then volatile-tail + dispatch-plan, then the
  // JSON completion marker LAST — downstream consumers (readGateContext, the
  // --context-path guard) key on the JSON marker's existence to tell a
  // complete artifact set from a partial one. Changed stable bytes unlink
  // the old marker up front; unchanged stable bytes keep it available to live
  // reviewers. Either path removes the marker on a write failure.
  const fullPrefixPath = path.resolve(repoRoot, briefingPrefixPath);
  const fullVolatilePath = path.resolve(repoRoot, volatilePath);
  const fullRequestPlanPath = path.resolve(repoRoot, requestPlanPath);
  await mkdir(path.dirname(fullPrefixPath), { recursive: true });
  // No-rebuild-mid-fan-out enforcement: a rebuild that would CHANGE the
  // recorded prefix bytes while a fan-out for this head is IN FLIGHT (this
  // gate's reviewer sentinels still live) is REFUSED, not warned — a same-head
  // rebuild after a live linked-issue edit yields DIFFERENT bytes (a PR-body edit does not: the body is the separate pr-body read) and
  // would strand every existing sentinel's hash mismatch after the reviewer
  // spend. The refusal throws BEFORE any bytes are written, so the existing
  // prefix and its in-flight reviewers are left intact.
  //
  // The sanctioned rebuild path is retire-THEN-rebuild (retire-gate-round
  // moves sentinels out of the live namespace first): a rebuild after the
  // round has retired — no live sentinels — proceeds unchanged, and an
  // idempotent same-bytes rerun never reaches the byte-differ branch. An
  // unreadable existing prefix (bytes cannot be compared) stays ADVISORY
  // (warn) rather than refused, since it cannot be proven to differ.
  const retireCommand = `node scripts/github/retire-gate-round.mjs --gate ${options.gate} --head-sha <full sha> --reason "<why>" [--findings-dir <round artifacts dir>] [--repo <owner/name> --pr <N> | --no-findings-artifacts]`;
  let existingBytes = null;
  let readError = null;
  try {
    existingBytes = await readFile(fullPrefixPath);
  } catch (err) {
    if (err.code !== "ENOENT") readError = err;
  }
  // THIS gate's live reviewer sentinels for the head (the other gate's live
  // round at the same head is not invalidated by this rebuild), matched on the
  // trailing full-SHA filename component with startsWith so a legitimately
  // abbreviated --head-sha still detects them. Only a missing tmp/ dir means
  // "no sentinels"; any other scan failure is returned as scanError.
  const scanLiveSentinels = async () => {
    const sentinelScopePrefix = `${CHECKPOINT_SENTINEL_PREFIX}${gateScopePrefix(options.gate)}`;
    const headPrefix = String(options.headSha).trim().toLowerCase();
    let scanError = null;
    const tmpDirEntries = await readdir(path.resolve(repoRoot, "tmp"), { withFileTypes: true }).catch((err) => {
      if (err.code === "ENOENT") return [];
      scanError = err;
      return [];
    });
    const names = tmpDirEntries.filter((e) => {
      if (!e.isFile() || !e.name.startsWith(sentinelScopePrefix) || !e.name.endsWith(".json")) return false;
      const shaComponent = e.name.slice(0, -".json".length).split("-").at(-1) ?? "";
      return FULL_HEAD_SHA_RE.test(shaComponent) && shaComponent.startsWith(headPrefix);
    }).map((e) => e.name);
    return { names, scanError };
  };
  // The sentinels and dispatch records live under the scanned root; the findings directory lives under --tmp-root.
  const scanRoot = path.resolve(repoRoot, "tmp");
  const findingsRoot = path.resolve(repoRoot, options.tmpRoot || "tmp");
  // The recovery for a refusal that fires while reviewers may still run, named by its one full head (taken from the sentinel names when
  // --head-sha is abbreviated). The bare retire command goes out only when every named sentinel has a finished artifact; otherwise
  // the coordinator, which runs a recovery that names no `operator`, is told to wait and the retire command waits behind `operator:`.
  // When no single full head resolves, the recovery is an explicit stop route.
  const liveRoundRecovery = async (names, why = "was in flight when the briefing prefix changed") => {
    const heads = new Set(names.map((n) => n.slice(0, -".json".length).split("-").at(-1)));
    const given = String(options.headSha).trim().toLowerCase();
    const head = heads.size === 1 ? [...heads][0] : heads.size === 0 && FULL_HEAD_SHA_RE.test(given) ? given : null;
    if (head === null) return `stop: no single full head names the live ${options.gate} round for ${options.headSha}; list tmp/ for its sentinels, then run dev-loops-run scripts/github/retire-gate-round.mjs for that full head`;
    const findingsDir = buildGateReviewsDir({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: head, tmpRoot: findingsRoot });
    const retire = { gate: options.gate, headSha: head, tmpRoot: scanRoot, findingsDir: existsSync(findingsDir) ? findingsDir : null, repo: options.repo, pr: options.pr };
    const unfinished = names.length === 0 ? names : await findUnfinishedSentinels({ repo: options.repo, pr: options.pr, gate: options.gate, tmpRoot: scanRoot, findingsTmpRoot: findingsRoot, names }).catch(() => names);
    return names.length > 0 && unfinished.length === 0
      ? buildRetireCommand({ ...retire, reason: `the ${options.gate} round at ${head} ${why}` })
      : buildLiveRoundRecovery({ ...retire, roundId: await readBoundRoundId({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: head, planRoot: findingsRoot, tmpRoot: scanRoot }) });
  };
  const staleRoundArgs = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: scanRoot, findingsTmpRoot: findingsRoot, verdictRoots: [findingsRoot, scanRoot, resolveGateArtifactTmpRoot(repoRoot)], liveOnly: true, operatorClosed: await readOperatorClosed(options, repoRoot) };
  let rebuildWarning = null;
  let retiredRound = null;
  let rejudge = null;
  let changedSpecBodySha256 = null;
  // A PR whose spec-of-record is the PR body (no linked issue) treats a body edit as a spec edit.
  const bodyIsSpec = options.acceptanceCriteriaSource === "none" || options.hasClosingIssue === false || options.bodyNamesClosingIssue === false;
  if (readError !== null) {
    rebuildWarning = `Could not read the existing briefing prefix (${readError.code ?? readError.message}) before overwriting it — if the new bytes differ and reviewer sentinels of ${options.gate} exist for head ${options.headSha}, every one of them now fails closed. Retire the round explicitly before re-fanning: ${retireCommand}`;
    process.stderr.write(`WARNING: ${rebuildWarning}\n`);
  } else if (existingBytes !== null && !existingBytes.equals(prefixBytes)) {
    // The rebuild would CHANGE the recorded prefix bytes.
    const { names: liveSentinelNames, scanError } = await scanLiveSentinels();
    const priorPrefixHash = createHash("sha256").update(existingBytes).digest("hex");
    const newPrefixHash = createHash("sha256").update(prefixBytes).digest("hex");
    // Only a missing tmp/ dir means "no sentinels". Any other scan failure
    // (EACCES, ENOTDIR, ...) could hide live sentinels, and this
    // enforcement must not be bypassable by a broken scan — fail closed by
    // refusing the rebuild (the operator can fix the scan or retire first).
    if (scanError !== null) {
      throw new Error(`Refusing to rebuild the briefing prefix with DIFFERENT bytes at head ${options.headSha} (${options.gate}): the live-sentinel scan failed (${scanError.code ?? scanError.message}) — cannot rule out an in-flight fan-out for this head, and a rebuild that splits a live round must not be allowed through a broken scan. The existing (recorded) prefix hash is ${priorPrefixHash}; the attempted rebuild would write hash ${newPrefixHash}. Fix the scan first (make tmp/ listable again — restore read permission on the tmp/ directory or remove a file/blocker masquerading as it), then either retire the round explicitly before rebuilding (retire-gate-round moves sentinels out of the live namespace, so a rebuild then sees no live sentinels) or confirm no fan-out is in flight: ${retireCommand}`);
    } else {
      // Issue 3416: retire the undispatched or partial round at this head automatically, so the fresh round starts clean.
      // A live round has sentinels or dispatch records; a posted verdict is never retired here, except a round of PR-body act items whose body changed (issue 3604, 3684) and a round whose recorded spec digest differs from the loaded digests.
      // The prefix changed, so every unit's verdict was reviewed against the old briefing: the whole round retires and every unit reruns. Any other posted round keeps the refusal, with its recovery.
      const stale = await retireStaleRound({ ...staleRoundArgs, ...loadedSpecDigests(options), currentPrBodySha256: options.prefixFile ? null : prBodySha256(options.prBody), wholeRound: true });
      if (stale.refusal) throw Object.assign(new Error(`${stale.refusal.error} recovery: ${stale.refusal.recovery}`), { recovery: stale.refusal.recovery });
      retiredRound = stale.retiredRound;
      state.retiredRound = retiredRound;
      const { names: stillLive } = await scanLiveSentinels();
      if (stillLive.length > 0) {
        // AC2: name the in-flight head and point at the reviewers already briefed on the prior bytes (their sentinel files + the recorded hash they carry).
        const recovery = await liveRoundRecovery(stillLive);
        throw Object.assign(new Error(`Refusing to rebuild the briefing prefix with DIFFERENT bytes while a fan-out for head ${options.headSha} is in flight (${options.gate}): ${stillLive.length} reviewer sentinel(s) of ${options.gate} for head ${options.headSha} exist — every one was briefed on the prior prefix hash ${priorPrefixHash} and would fail closed on the new hash ${newPrefixHash}, splitting the round. Reviewers already briefed on the prior bytes: ${stillLive.map((n) => `tmp/${n}`).sort().join(", ")}. Retire the round explicitly before rebuilding: ${recovery}`), { recovery });
      }
    }
    // No live round remains (already retired, undispatched or never fanned out). AC3: a rebuild after the round has
    // completed is unaffected — proceed to overwrite the frozen artifact.
  } else if (existingBytes !== null) {
    // Same prefix bytes: a round that stopped for a spec decision and whose spec changed stays in place and reports `rejudge`; any other round is untouched.
    const digests = loadedSpecDigests(options);
    if (digests.currentSpecDigest !== null) {
      // retireStaleRound swallows probe errors here; a spec-decision stop retires nothing.
      rejudge = (await retireStaleRound({ ...staleRoundArgs, ...digests, specDecisionOnly: true })).rejudge ?? null;
    }
    // GATE-EXEC-BODY-ONLY-RERUN: the prefix never holds the PR body, so a spec edit in the body arrives with equal bytes. A posted round of only PR-body act items retires as a whole before the plan below, so every unit reruns. Any other posted round gets the refusal of retireStaleRound.
    const currentPrBodySha256 = prBodySha256(options.prBody);
    let reviewedPrBodySha256 = bodyIsSpec && !rejudge ? await readPriorPrBodySha256(options, { repoRoot }) : null;
    let log;
    if (bodyIsSpec && !rejudge && reviewedPrBodySha256 !== currentPrBodySha256) {
      // The latest log (live, or retained when a retirement stopped halfway) must be the log of the round this context briefed: it recorded the reviewed digest.
      const logs = await readClosedPriorRoundLogs({ ...options, tmpRoot: undefined }, { repoRoot, includeRetainedCurrentHead: true, includeLiveCurrentHead: true });
      log = logs.filter((entry) => String(entry.headSha).trim().toLowerCase().startsWith(String(options.headSha).trim().toLowerCase())).at(-1);
      // A failed base fetch deletes the context file and keeps the round. The newest pr-body read then names the last briefed body; a log or the
      // baseline file can name the body of an earlier run, so they apply only when no pr-body read exists.
      reviewedPrBodySha256 ??= (await readNewestPrBodyReadSha256({ ...options, tmpRoot: options.tmpRoot || "tmp" }, currentPrBodySha256, { repoRoot }))
        ?? (typeof log?.prBodySha256 === "string" ? log.prBodySha256 : await readPrBodyBaselineSha256(options, { repoRoot }));
    }
    if (reviewedPrBodySha256 !== null && reviewedPrBodySha256 !== currentPrBodySha256) {
      changedSpecBodySha256 = reviewedPrBodySha256;
      const { names: liveSentinels, scanError } = await scanLiveSentinels(); // a failed scan refuses in the body-only rebuild below
      let superseded = log?.prBodySha256 === reviewedPrBodySha256 && bodyOnlySupersededDigest(log, currentPrBodySha256, staleRoundArgs.operatorClosed) !== null;
      if (superseded) {
        // An earlier round can record the same digest, so loggedAt (a retained copy keeps it, unlike the file time) must be later than every sentinel of the gate at the head, finished or not.
        const loggedMs = Date.parse(log.loggedAt);
        superseded = Number.isFinite(loggedMs) && (await Promise.all(liveSentinels.map((name) => stat(path.join(scanRoot, name))))).every((sentinel) => sentinel.mtimeMs < loggedMs);
      }
      const posted = liveSentinels.length > 0 && staleRoundArgs.verdictRoots.some((tmpRoot) => existsSync(buildLogPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot })));
      if (scanError === null && (superseded || posted)) {
        // liveOnly false: a retirement that stopped before the findings directory moved finishes here.
        const stale = await retireStaleRound({ ...staleRoundArgs, liveOnly: false, currentPrBodySha256: superseded ? currentPrBodySha256 : null, wholeRound: true });
        if (stale.refusal) throw Object.assign(new Error(`${stale.refusal.error} recovery: ${stale.refusal.recovery}`), { recovery: stale.refusal.recovery });
        retiredRound = stale.retiredRound;
        state.retiredRound = retiredRound;
      }
    }
  }
  const prefixHash = createHash("sha256").update(prefixBytes).digest("hex");
  // The caller computed the fan-out plan from the findings the retirement just moved away, so it plans again over what remains.
  if (retiredRound && typeof options.replanFanout === "function") {
    const fanoutDispatch = await options.replanFanout();
    options = { ...options, fanoutDispatch };
  }
  // A round dispatched under the old grouping records no applied `fanout.sizeTier.tier`. A rebuild at the same head that now packs a tier would name different units than its live reviewers, so it refuses until the round retires. A recorded context that cannot be read (any error but ENOENT) refuses the same way while sentinels are live.
  if (options.fanoutDispatch?.sizeTier?.tier) {
    let priorFanout = null;
    let contextReadError = null;
    try {
      priorFanout = (await readGateContext(options, { repoRoot }))?.fanout ?? null;
    } catch (err) {
      contextReadError = err;
    }
    if (contextReadError !== null || (priorFanout && !priorFanout.sizeTier?.tier)) {
      const { names: oldRoundSentinels, scanError } = await scanLiveSentinels();
      if (scanError !== null || oldRoundSentinels.length > 0) {
        const cause = contextReadError !== null
          ? { why: "has a recorded context that cannot be read", text: `the recorded context could not be read (${contextReadError.code ?? contextReadError.message}), so the round's grouping is unknown and a mixed plan could split it across two memberships` }
          : { why: "was dispatched under the old grouping before the size tier applied", text: "the recorded round was dispatched under the old grouping, and a mixed plan would split it across two memberships" };
        const recovery = await liveRoundRecovery(oldRoundSentinels, cause.why);
        throw Object.assign(new Error(`Refusing to rebuild the ${options.gate} dispatch plan at head ${options.headSha} under a size tier: ${cause.text}. Retire the round before rebuilding: ${recovery}`), { recovery });
      }
    }
  }

  // Request plan: angles partition by concrete resolved model via
  // resolveRoleModel(config, { role: angle, harness, kind: "angle" }), the
  // dispatch-time resolution of a size-tier unit and of a Pi/Codex fan-out. On
  // Claude a unit OUTSIDE a size tier whose angles resolve to different models
  // dispatches at the `review` role model (contract Per-angle Claude model
  // tiers), so the per-angle models recorded here can differ from what that
  // unit uses. The Claude default is `models.roles.review` / `models.roleTiers.review`,
  // then the high tier (ADR 0278). (angle model on Pi → angle tier → built-in tier → null=inherit), unlike
  // resolveReviewerRole's `.model`, which ignores `tier` and can merge/split
  // groups wrongly. Harness defaults to the active runtime (override via
  // options.harness). Without a config every angle resolves to inherit
  // (never guessed), so such a plan is evidence only of "no config consulted."
  //
  // The angle universe is restricted to the PENDING set (options.fanoutDispatch,
  // when present, else the full resolved angle set — a bare writeGateContext
  // call with no fanoutDispatch has no pending/completed distinction to
  // restrict by). Both sides of the intersection are trimmed the same way, or
  // a whitespace-padded angle would silently drop out of the plan while the
  // round still dispatches it.
  //
  // Built — and validated (buildAngleRequestGroups/buildReviewDispatchPlan
  // throw on a bad angle/model/capability shape) — BEFORE any destructive
  // write below, so a config-reachable bad model spelling fails closed here
  // rather than after the stale-sibling unlink.
  const harness = options.harness ?? resolveRuntimeHarness();
  options.harness = harness;
  const pendingAngleNames = options.fanoutDispatch?.pendingGroups
    ? new Set(options.fanoutDispatch.pendingGroups.flatMap((g) => g.angles).map((a) => String(a).trim()))
    : null;
  const angleUniverse = Array.isArray(options.angles) ? options.angles : [];
  const pendingAngles = pendingAngleNames ? angleUniverse.filter((a) => pendingAngleNames.has(a)) : angleUniverse;
  const angleModels = pendingAngles.map((angle) => ({
    angle,
    model: !options.config ? null : resolveRoleModel(options.config, { role: angle, harness, kind: "angle", gate: options.gate === "review" ? undefined : resolveGateAngleCatalogKey(options.gate) }),
  }));
  // Harness capability, routed through the canonical 4-dimension model
  // (breakpointControl/barrierSignal/cacheTtlControl/usageTelemetry) — a
  // capability missing a dimension, or carrying a typo'd value, fails closed
  // here rather than silently deriving a wrong TTL default.
  const capabilities = normalizeHarnessCapabilities({ harness });
  // TTL intent by capability: only a harness whose cache-TTL control is
  // caller-selectable (cacheTtlControl "5m_1h") may pick an explicit TTL
  // (defaulting to "5m"); every other posture (fixed/opaque) is
  // harness-managed — the caller cannot honestly claim a TTL it does not
  // control.
  const ttlIntent = capabilities.cacheTtlControl === "5m_1h" ? "5m" : "harness_managed";
  const requestGroups = buildAngleRequestGroups({
    angleModels,
    // sha256:-prefixed, matching requestPrefixFingerprint's own format (one
    // format for both hash fields in this artifact) — distinct from the
    // bare-hex `prefixHash` this function returns/uses for the
    // no-rebuild-mid-fan-out enforcement's sentinel-hash comparisons above, which is an independent, older
    // contract this artifact does not own.
    sharedPrefixHash: `sha256:${prefixHash}`,
    blockBoundaries: REQUEST_PLAN_BLOCK_BOUNDARIES,
    ttlIntent,
  });
  const requestPlan = buildReviewDispatchPlan({
    gate: options.gate,
    headSha: options.headSha,
    harness,
    sharedPrefixPath: briefingPrefixPath,
    sharedPrefixHash: `sha256:${prefixHash}`,
    requestGroups,
    capabilities,
  });

  // Head-bump re-gate disposition memory: seed the angles re-running THIS
  // round (options.angles minus options.carriedAngles) with the cumulative
  // reject/defer dispositions of every closed prior round of this gate.
  // Never suppresses a finding, never converts a reject into an approval —
  // see {@link resolvePriorDispositions}.
  // Under pr_body authority a rejudge keeps the stopped round's reads, so the body-aware carry drop in main() must not change the disposition scope: use the stopped round's recorded carried set.
  const stoppedCarried = rejudge && (options.acceptanceCriteriaSource === "none" || options.hasClosingIssue === false || options.bodyNamesClosingIssue === false)
    ? (options.carriedPriorGroups !== undefined ? options.carriedPriorCarriedAngles : (await readGateContext(options, { repoRoot }).catch(() => null))?.fanout?.preflight?.carriedAngles)
    : null;
  // The rewritten context records the stopped carry set, so a later rebuild at this head starts from the same set.
  if (Array.isArray(stoppedCarried) && options.fanoutDispatch?.preflight) {
    options = { ...options, fanoutDispatch: { ...options.fanoutDispatch, preflight: { ...options.fanoutDispatch.preflight, carriedAngles: stoppedCarried } } };
  }
  const carriedSet = new Set(
    (Array.isArray(stoppedCarried) ? stoppedCarried : Array.isArray(options.carriedAngles) ? options.carriedAngles : [])
      .filter((a) => typeof a === "string")
      .map((a) => a.trim().toLowerCase()),
  );
  const rerunningAngles = (Array.isArray(options.angles) ? options.angles : [])
    .filter((a) => typeof a === "string" && !carriedSet.has(a.trim().toLowerCase()));
  const priorDispositions = preApprovalVerificationId ? [] : resolvePriorDispositions({
    logs: await readClosedPriorRoundLogs(options, { repoRoot }),
    rerunningAngles,
  });
  // Reference seeding, lossless: the full list goes to a round-bound file,
  // hash-bound as a required read. The shared prefix never lists it (it is
  // round-level, after the cache boundary); the volatile tail and every work
  // order do, and the sentinel verifies it.
  let pendingDispositions = null;
  let priorDispositionsRead = null;
  if (priorDispositions.length > 0) {
    const text = `${JSON.stringify(priorDispositions, null, 2)}\n`;
    const dispositionsPath = buildGateArtifactPath({
      repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp", suffix: ".prior-dispositions.json",
    });
    pendingDispositions = { path: dispositionsPath, text };
    priorDispositionsRead = {
      kind: "prior-dispositions", path: dispositionsPath, sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text), entries: priorDispositions.length, required: true,
    };
    (requiredReads ??= []).push(priorDispositionsRead);
  }
  // Known-findings block, same transport: a round-bound hash-bound read
  // (only when threads exist). Unreadable or malformed input fails closed.
  let pendingKnownFindings = null;
  let knownFindingsRead = null;
  // The `review` CLI path resolves its earlier items once (options.earlierItems, ADR 2149); every other caller renders the capture.
  const reviewItemsGiven = options.gate === "review" && Array.isArray(options.earlierItems);
  if (reviewItemsGiven || (typeof options.knownFindingsPath === "string" && options.knownFindingsPath.length > 0)) {
    let knownFindings;
    if (reviewItemsGiven) {
      knownFindings = options.earlierItems;
    } else {
      knownFindings = renderKnownFindings(await readKnownFindingsCapture(options.knownFindingsPath, repoRoot));
    }
    if (knownFindings.length > 0) {
      const text = `${JSON.stringify(knownFindings, null, 2)}\n`;
      // Digest-keyed like the pr-body read: a capture that gained a thread never rewrites a file a live sentinel pinned.
      const knownFindingsSha256 = createHash("sha256").update(text).digest("hex");
      const knownFindingsPath = buildGateArtifactPath({
        repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp", suffix: `.known-findings-${knownFindingsSha256.slice(0, 12)}.json`,
      });
      pendingKnownFindings = { path: knownFindingsPath, text };
      knownFindingsRead = {
        kind: "known-findings", path: knownFindingsPath, sha256: knownFindingsSha256, bytes: Buffer.byteLength(text), entries: knownFindings.length, required: true,
      };
      (requiredReads ??= []).push(knownFindingsRead);
    }
  }
  // PR body: a digest-keyed round-bound read, never in the prefix or the evidence
  // file, so a body-only edit changes neither hash. Self-rendered contexts only.
  let pendingPrBody = null;
  let prBodyRead = null;
  if (!options.prefixFile) {
    const text = renderPrBodyRead(options.prBody ?? null);
    const sha256 = prBodySha256(options.prBody);
    const prBodyPath = buildGateArtifactPath({
      repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp", suffix: prBodyReadSuffix(sha256),
    });
    pendingPrBody = { path: prBodyPath, text };
    prBodyRead = { kind: "pr-body", path: prBodyPath, sha256, bytes: Buffer.byteLength(text), required: true };
    (requiredReads ??= []).push(prBodyRead);
  }
  const pendingRoundReads = [...(pendingPrBody ? [pendingPrBody] : []), ...(pendingDispositions ? [pendingDispositions] : []), ...(pendingKnownFindings ? [pendingKnownFindings] : [])];
  // The prefix never lists the prior-dispositions, known-findings or scoped-variant reads, so
  // the prefix-byte guard above cannot see them change. Refuse the same way
  // when a same-head rebuild would rewrite one under live sentinels: reviewers
  // past the sentinel would read bytes that differ from the sha256 their work
  // order names. An unreadable existing file counts as changed (fail closed).
  const changedOutOfPrefix = [];
  for (const pending of [...pendingVariants.values(), ...pendingRoundReads]) {
    try {
      if ((await readFile(path.resolve(repoRoot, pending.path), "utf8")) !== pending.text) changedOutOfPrefix.push(pending.path);
    } catch (err) {
      if (err.code !== "ENOENT") changedOutOfPrefix.push(pending.path);
    }
  }
  if (changedOutOfPrefix.length > 0) {
    const { names, scanError } = await scanLiveSentinels();
    if (scanError !== null || names.length > 0) {
      const cause = scanError !== null
        ? `the live-sentinel scan failed (${scanError.code ?? scanError.message}), so an in-flight fan-out cannot be ruled out`
        : `${names.length} reviewer sentinel(s) of ${options.gate} for head ${options.headSha} exist: ${names.map((n) => `tmp/${n}`).sort().join(", ")}`;
      const recovery = await liveRoundRecovery(names);
      throw Object.assign(new Error(`Refusing to rewrite required read(s) ${changedOutOfPrefix.join(", ")} with DIFFERENT bytes while a fan-out for head ${options.headSha} may be in flight (${options.gate}): ${cause}. Retire the round explicitly before rebuilding: ${recovery}`), { recovery });
    }
  }

  // Render the volatile tail before destructive writes, so malformed inputs
  // preserve any prior valid context. It is physically separate from the prefix.
  // acceptanceCriteria is deliberately NOT threaded here — see
  // {@link renderBriefingVolatile} for the rule.
  const volatileText = renderBriefingVolatile({
    gate: options.gate,
    headSha: options.headSha,
    loggedAt,
    validationPosture: options.validationPosture ?? null,
    priorDispositionsRead,
    knownFindingsRead,
    prBodyRead,
    worktreeRoot: path.resolve(repoRoot),
  });

  // Body-only rebuild (GATE-EXEC-BODY-ONLY-RERUN): a changed pr-body digest at
  // this head (or no readable prior digest) sends every pending dispatch unit
  // that holds a body-reading angle (readsPrBody) back to a fresh run, as a whole unit. Runs after the
  // volatile render so a malformed input throws before anything retires. A
  // finished unit with a live sentinel retires (sentinel, dispatch record, findings artifacts) so
  // its re-run reviewer starts uncontaminated: every pending unit that holds a body-reading angle, and every
  // pending non-body unit that finished with a live sentinel (it is re-emitted too). A unit with a live sentinel whose artifacts are not
  // all valid findings for this head and angle is in flight and refuses the rebuild. A body-reading unit
  // without a live sentinel still loses its stale artifacts. Other clean units keep their sentinels and artifacts.
  let bodyOnlyRerun = null;
  // The full-diff-failure rebuild removes the context file, so it carries the prior body digest and the prior carried set read here.
  let priorBodyState = null;
  if (prBodyRead && options.fanoutDispatch?.pendingGroups) {
    const priorBodySha256 = options.carriedPriorBodySha256 !== undefined ? options.carriedPriorBodySha256 : await readPriorPrBodySha256(options, { repoRoot });
    // The earlier round dispatched its recorded groups (packed under its own carried set), so the in-flight check reads that membership, never this build's.
    const priorFanout = options.carriedPriorGroups !== undefined ? { groups: options.carriedPriorGroups, unitBound: options.carriedPriorUnitBound, preflight: { carriedAngles: options.carriedPriorCarriedAngles } } : (await readGateContext(options, { repoRoot }).catch(() => null))?.fanout;
    const priorCarriedAngles = priorFanout?.preflight?.carriedAngles ?? [];
    const priorGroups = Array.isArray(priorFanout?.groups) ? priorFanout.groups : options.fanoutDispatch.groups ?? [];
    // Groups from the current fanout take the current bound; groups from a prior context take that context's recorded bound.
    const priorUnitBound = Array.isArray(priorFanout?.groups) ? priorFanout.unitBound : options.fanoutDispatch.unitBound;
    priorBodyState = { priorBodySha256, priorCarriedAngles, priorGroups, priorUnitBound };
    // ADR 3531: a rejudge keeps the round and only the judge re-runs. Under issue authority a changed PR body clears rejudge: the body-only rerun below retires and re-runs the body-reading units, keeps the other units, and the judge re-runs after the next fan-in.
    if (rejudge && priorBodySha256 !== prBodyRead.sha256 && !bodyIsSpec) rejudge = null;
    if (priorBodySha256 !== prBodyRead.sha256 && !rejudge) {
      const { names: liveSentinels, scanError } = await scanLiveSentinels();
      if (scanError !== null) {
        const recovery = "make tmp/ listable again (restore its read permission), then rerun this write-gate-context command";
        throw Object.assign(new Error(`GATE-EXEC-BODY-ONLY-RERUN: refusing a body-only rebuild at head ${options.headSha} (${options.gate}): the live-sentinel scan failed (${scanError.code ?? scanError.message}), so an in-flight fan-out cannot be ruled out; ${recovery}`), { recovery });
      }
      // Every angle was reviewed against the old spec, so a rerun of the body units alone is not enough (AC3, existing spec-digest refusal).
      const specBodySha256 = priorBodySha256 ?? changedSpecBodySha256;
      if (bodyIsSpec && specBodySha256 !== null && liveSentinels.length > 0) {
        const recovery = await liveRoundRecovery([]); // no names: the retire command then always stands behind `operator:` or `stop:`
        throw Object.assign(new Error(`GATE-EXEC-BODY-ONLY-RERUN: refusing a body-only rebuild at head ${options.headSha} (${options.gate}): the PR body is the spec of record (the PR closes no issue, or on the all-flags path the body has no Closes, Fixes or Resolves keyword, so the rebuild fails closed) and its digest changed from ${specBodySha256.slice(0, 12)} to ${prBodyRead.sha256.slice(0, 12)} while ${liveSentinels.length} reviewer sentinel(s) are live, so every angle was reviewed against the old spec. Retire the round explicitly before rebuilding: ${recovery}`), { recovery });
      }
      const fullSha = (name) => name.slice(0, -".json".length).split("-").at(-1);
      const reviewsDir = path.resolve(repoRoot, buildGateReviewsDir({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp" }));
      const scopes = [];
      const findingsFiles = [];
      let retireHead = null;
      const sentinelOf = (scope) => liveSentinels.find((name) => name.startsWith(`${CHECKPOINT_SENTINEL_PREFIX}${scope}-`) && /^[0-9a-f]{40,64}$/.test(name.slice(CHECKPOINT_SENTINEL_PREFIX.length + scope.length + 1, -".json".length)));
      const artifactOf = (angle) => path.join(reviewsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`);
      const wantHead = String(options.headSha).trim().toLowerCase();
      // An artifact proves its unit finished only when it is newer than the sentinel (an older one belongs to an earlier round)
      // and parses as findings JSON that names this head and this angle; a truncated or foreign file is still in flight.
      const finishedArtifact = (angle, sentinel) => isFinishedArtifact({
        file: artifactOf(angle),
        sentinelFile: path.resolve(repoRoot, "tmp", sentinel),
        wantHead,
        sameAngle: (parsedAngle) => parsedAngle.trim().toLowerCase() === String(angle).trim().toLowerCase(),
      });
      const refuseInFlight = (scope) => {
        throw new Error(`GATE-EXEC-BODY-ONLY-RERUN: refusing a body-only rebuild at head ${options.headSha} (${options.gate}) while unit ${scope} is in flight; wait for it to write its findings, or retire the round: ${retireCommand}`);
      };
      // A unit whose terminal (clean or findings_present) artifact is stamped for this head is absent from pendingGroups, yet a re-dispatch may be in flight
      // (live sentinel newer than the artifact). Refuse on it too.
      const pendingScopes = new Set(options.fanoutDispatch.pendingGroups.map((unit) => dispatchUnitScope(options.gate, unit)));
      // Iterate the cap-split dispatch units: an oversized group runs as <name>-partN sub-units with their own sentinels.
      // A carried angle is never dispatched (reviewerBudgetPreflight strips it), so the dispatched membership drops it before the scope and artifacts derive.
      const configuredGroupNames = configuredFanoutGroupNames(options.config);
      // The dispatched membership is the earlier round's, so both loops strip the prior context's carried set, never the current build's.
      const priorCarried = new Set(priorCarriedAngles.map((angle) => String(angle).trim().toLowerCase()));
      // The earlier round's recorded units (its own packing, its carried set stripped) are what its sentinels and artifacts belong to.
      // A unit is pending now when its scope is pending or any of its angles sits in a pending unit (a newly carried angle keeps the group scope; a new packing renames it).
      const keyOf = (angle) => String(angle).trim().toLowerCase();
      const pendingKeys = new Set(options.fanoutDispatch.pendingGroups.flatMap((unit) => (Array.isArray(unit?.angles) ? unit.angles : []).map(keyOf)));
      const covered = new Set();
      for (const group of expandDispatchUnits(priorGroups, configuredGroupNames, priorUnitBound)) {
        if (!Array.isArray(group?.angles)) continue;
        const unit = { ...group, angles: group.angles.filter((angle) => !priorCarried.has(keyOf(angle))) };
        unit.angles.forEach((angle) => covered.add(keyOf(angle)));
        if (unit.angles.length === 0) continue;
        const scope = dispatchUnitScope(options.gate, unit);
        const sentinel = sentinelOf(scope);
        const pending = pendingScopes.has(scope) || unit.angles.some((angle) => pendingKeys.has(keyOf(angle)));
        // A pending unit that holds no body-reading angle but finished with a live sentinel (a blocked
        // artifact) is re-emitted too, so its sentinel must retire or the reviewer's fresh-context guard refuses it.
        if (sentinel) {
          // Any unfinished unit refuses: a non-body unit left live would be re-dispatched by the next --pending emission under a new execution.
          if (!(await Promise.all(unit.angles.map((angle) => finishedArtifact(angle, sentinel)))).every(Boolean)) refuseInFlight(scope);
          if (!pending) continue;
          scopes.push(scope);
          retireHead = fullSha(sentinel);
        } else if (!pending || !unit.angles.some((angle) => readsPrBody(angle, options.config))) {
          continue;
        }
        findingsFiles.push(...unit.angles.map(artifactOf).filter((file) => existsSync(file)));
      }
      // A pending body-reading angle the earlier round never recorded has no sentinel but may hold a stale artifact.
      for (const unit of options.fanoutDispatch.pendingGroups) {
        const fresh = (Array.isArray(unit?.angles) ? unit.angles : []).filter((angle) => !covered.has(keyOf(angle)));
        if (fresh.some((angle) => readsPrBody(angle, options.config))) findingsFiles.push(...fresh.map(artifactOf).filter((file) => existsSync(file)));
      }
      if (scopes.length > 0 || findingsFiles.length > 0) {
        if (retireHead === null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(options.headSha)) {
          throw new Error(`GATE-EXEC-BODY-ONLY-RERUN: refusing a body-only rebuild at head ${options.headSha} (${options.gate}): no unit holds a live sentinel to name the full head, and retirement needs the FULL 40- or 64-char head SHA; rerun with --head-sha <full sha>`);
        }
        const retirement = await retireGateRound({
          gate: options.gate,
          headSha: retireHead ?? options.headSha,
          reason: `GATE-EXEC-BODY-ONLY-RERUN: pr-body ${(priorBodySha256 ?? "none").slice(0, 12)} to ${prBodyRead.sha256.slice(0, 12)}`,
          scopes,
          findingsFiles,
          noFindingsArtifacts: true,
          tmpRoot: path.resolve(repoRoot, "tmp"),
        });
        bodyOnlyRerun = { retired: retirement.retired, retirementDir: retirement.retirementDir, scopes };
      }
    }
  }
  // The full-diff-failure rebuild below runs after the context file is removed, so it carries the baseline read here.
  const prBodyBaselineSha256 = prBodyRead ? options.carriedPrBodyBaselineSha256 ?? (await readPrBodyBaselineSha256(options, { repoRoot })) ?? prBodyRead.sha256 : null;
  if (prBodyBaselineSha256) {
    // First write wins ("wx"); a retry after a failed write finds the earlier baseline and keeps it.
    const baselinePath = path.resolve(repoRoot, buildPrBodyBaselinePath({ ...options, tmpRoot: options.tmpRoot || "tmp" }));
    await mkdir(path.dirname(baselinePath), { recursive: true });
    // Atomic: write a private temp file, then link it into place (link fails with EEXIST when a baseline exists), so a reader never sees a partial baseline.
    const tempPath = `${baselinePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${prBodyBaselineSha256}\n`, "utf8");
      await link(tempPath, baselinePath);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    } finally {
      await rm(tempPath, { force: true });
    }
  }
  const artifact = { ...buildGateContextArtifact({ ...options, angleScopes, prefixMode, briefingVariants, capRoundResidue }), ...(requiredReads ? { requiredReads } : {}), ...(prBodyBaselineSha256 ? { prBodyBaselineSha256 } : {}), ...(preApprovalVerificationId ? { preApprovalVerificationId } : {}), loggedAt };
  // Keep the marker available only when prefix AND referenced stable files
  // are unchanged on disk (the prefix hash-binds the evidence and full diff).
  let markerUnchanged = existingBytes !== null && existingBytes.equals(prefixBytes);
  const referencedWrites = [...(pendingEvidence ? [pendingEvidence] : []), ...pendingFilteredDiffParts, ...pendingVariants.values(), ...(options.diffToWrite ? [options.diffToWrite] : []), ...pendingRoundReads];
  for (const pending of referencedWrites) {
    if (!markerUnchanged) break;
    try {
      markerUnchanged = (await readFile(path.resolve(repoRoot, pending.path), "utf8")) === pending.text;
    } catch {
      markerUnchanged = false;
    }
  }
  if (!markerUnchanged) {
    await rm(fullPath, { force: true });
  }
  try {
    if (options.diffToWrite) {
      try {
        await writeFile(path.resolve(repoRoot, options.diffToWrite.path), options.diffToWrite.text, "utf8");
      } catch (error) {
        // Preserve the existing best-effort diff fallback, but rebuild every
        // pointer/hash/plan without the failed path before publishing a marker.
        process.stderr.write(`[gate-context] full-diff capture failed (continuing without scope.diffPath): ${error.message}\n`);
        await rm(fullPath, { force: true });
        return await writeGateContext({ ...options, diffPath: null, diffToWrite: null, carriedPrBodyBaselineSha256: prBodyBaselineSha256, ...(priorBodyState ? { carriedPriorBodySha256: priorBodyState.priorBodySha256, carriedPriorCarriedAngles: priorBodyState.priorCarriedAngles, carriedPriorGroups: priorBodyState.priorGroups, carriedPriorUnitBound: priorBodyState.priorUnitBound } : {}) }, { repoRoot });
      }
    }
    for (const part of pendingFilteredDiffParts) await writeFile(path.resolve(repoRoot, part.path), part.text, "utf8");
    if (pendingEvidence) await writeFile(path.resolve(repoRoot, pendingEvidence.path), pendingEvidence.text, "utf8");
    for (const [scope, variant] of pendingVariants) {
      try {
        await writeFile(path.resolve(repoRoot, variant.path), variant.text, "utf8");
      } catch (error) {
        await rm(fullPath, { force: true });
        delete briefingVariants[scope];
        artifact.requiredReads = artifact.requiredReads.filter((read) => !(read.kind === "scoped-evidence" && read.scope === scope));
        process.stderr.write(`[gate-context] scope variant "${scope}" failed to build (continuing without it; affected angles fail open to the full briefing): ${error.message}\n`);
        for (const [angle, s] of Object.entries(angleScopes)) {
          if (s === scope) angleScopes[angle] = "full";
        }
      }
    }
    if (Object.keys(briefingVariants).length === 0) delete artifact.briefingVariants;
    await writeFile(fullPrefixPath, prefixBytes);
    for (const pending of pendingRoundReads) await writeFile(path.resolve(repoRoot, pending.path), pending.text, "utf8");
    await writeFile(fullVolatilePath, volatileText, "utf8");
    await writeFile(fullRequestPlanPath, JSON.stringify(requestPlan, null, 2) + "\n", "utf8");
    await writeFile(fullPath, JSON.stringify(artifact, null, 2) + "\n", "utf8");
  } catch (error) {
    // Retain landed siblings and round history for diagnosis, but never let
    // readers mistake this failed write for a complete context set.
    try {
      await rm(fullPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Gate-context write failed: ${error.message}; completion-marker cleanup failed: ${cleanupError.message}`, { cause: error });
    }
    throw error;
  }

  return {
    ok: true,
    path: contextPath,
    artifact,
    prefixPath: briefingPrefixPath,
    evidencePath: pendingEvidence ? evidencePath : null,
    prefixHash,
    prefixMode,
    volatilePath,
    requestPlanPath,
    requestPlan,
    ...(rebuildWarning ? { warning: rebuildWarning } : {}),
    ...(bodyOnlyRerun ? { bodyOnlyRerun } : {}),
    ...(retiredRound ? { retiredRound } : {}),
    ...(rejudge ? { rejudge } : {}),
  };
}

/**
 * Context-builder entrypoint: resolve the dynamic review-angle set via the
 * canonical resolver and persist the handoff artifact.
 *
 * Angle selection is delegated entirely to `resolveGateAnglesDynamic` (the
 * single source of truth, which honors the mandatory-angle floor and falls back
 * to the static configured pool when dynamic angle resolution is off or no diff is
 * given). This function only maps that result into the artifact and writes it.
 *
 * @param {object} input
 * @param {import("@dev-loops/core/config").DevLoopConfig} input.config — merged dev-loop config
 * @param {string} input.gate — draft_gate | pre_approval_gate
 * @param {{ nameStatusOutput: string, diffOutput?: string }} [input.diff] — diff for dynamic resolution; when `diffOutput` is present it is also persisted to `scope.diffPath` and parsed into `scope.changedFiles`
 * @param {string} input.repo — owner/name
 * @param {number|string} input.pr
 * @param {string} input.headSha
 * @param {string|null} [input.acceptanceCriteria]
 * @param {string|null} [input.validationPosture]
 * @param {string|null} [input.prBody] — PR description text, written to the round-bound `pr-body` read (`<gate>-<headSha>.pr-body-<digest12>.md`), never into the evidence file
 * @param {string|null} [input.issueBody] — linked-issue body text, inlined under `acceptanceCriteria`'s label; omitted when absent
 * @param {number|null} [input.availableReviewers] — harness remaining reviewer budget for the preflight; null/omitted = unexposed (proceed, no shortfall proven)
 * @param {string[]|null} [input.carriedAngles] — angle names the fail-closed Phase 1.2 carry-forward seam (resolve-angle-carry-forward.mjs) has proven carried from a prior clean head; excluded from the preflight's `requiredReviewers`/`pendingGroups` alongside `completedAngles`; null/omitted = no carried angles known
 * @param {string} [input.tmpRoot]
 * @param {{ repoRoot?: string }} [opts]
 * @returns {Promise<{ ok: boolean, path: string, artifact: object, prefixPath: string, evidencePath: string, prefixHash: string, prefixMode: "inline"|"pointer", resolver: object, warning?: string, volatilePath: string, requestPlanPath: string, requestPlan: object }>}
 *   prefixMode is never "file" here — this programmatic entrypoint never threads a
 *   `prefixFile` into its internal writeGateContext() call, so it always self-renders.
 *   "file" mode is CLI-only (main()'s `--prefix-file` flag).
 *
 * The artifact additionally carries a deterministic, neutral `adjacentCode`
 * bundle when changed files are present: 1-hop import in/out-edges of the
 * changed files, plus the files outside the diff that still name a removed
 * identifier (role `references`), as an index with a stripped manifest.
 * Reviewers read it by reference through the `context` entry of
 * `requiredReads`, instead of re-deriving the adjacent code. It is an optional
 * navigation aid, except that reading the `references` and expansion files is
 * expected.
 */
// Review-gate coverage guard: hasAcChecklist reflects "an AC checklist
// exists" (acItems.length > 0), independent of the Non-goals floor the
// refinement predicate also enforces — a PR body with a real AC checklist but
// no Non-goals still keeps the acceptance-criteria angle. Reads `acItems`
// directly since the PR body carries only list-form AC/DoD checklists, never
// a matrix; the matrix floor is an issue-side concern.
function passesRequireSpecFromBody(body) {
  try {
    requireSpecFromBody(body);
    return true;
  } catch {
    return false;
  }
}

// The spec digest of the one spec source the builder loaded: the single linked issue body, else the PR description.
// Null when there is no single source or it holds no spec, so the stopped-round retirement never fires on a guess.
// The plan pins the digest of whichever source the conductor gave spec-context (issue body, or the PR body under pr_body), so the
// retirement gets every digest the builder can compute: the loaded one (issue body first) and the other candidate.
function loadedSpecDigests(options) {
  const digestOf = (compute) => {
    try {
      return compute();
    } catch {
      return null;
    }
  };
  if (options.issueSections) return { currentSpecDigest: null, otherSpecDigests: [] };
  const issueDigest = typeof options.issueBody === "string" && options.issueBody !== ISSUE_BODY_ABSENT_SENTINEL ? digestOf(() => specDigestFromBody(options.issueBody)) : null;
  const prDigest = typeof options.prBody === "string" ? digestOf(() => specDigestFromBody(options.prBody, { prDescription: true })) : null;
  const [currentSpecDigest = null, ...otherSpecDigests] = [issueDigest, prDigest].filter((d) => d !== null);
  return { currentSpecDigest, otherSpecDigests };
}

function detectRefinementHasAcChecklist(prBody) {
  const artifact = detectIssueRefinementArtifact({ body: prBody });
  return artifact.acItems.length > 0;
}

// SECURITY_SENSITIVE_SEAM override scope: a draft round, or a pre_approval round
// at a head where no draft_gate round ran threat-model (its gate-context
// artifact is missing, unreadable, or does not list threat-model).
export async function seamFirstRoundFor({ gate, repo, pr, headSha, tmpRoot }, repoRoot) {
  if (gate === "draft_gate") return true;
  if (gate !== "pre_approval_gate") return false;
  try {
    const draftPath = buildGateContextPath({ repo, pr, gate: "draft_gate", headSha, tmpRoot: tmpRoot || "tmp" });
    const { resolvedAngles } = JSON.parse(await readFile(path.resolve(repoRoot, draftPath), "utf8"));
    return !(Array.isArray(resolvedAngles) && resolvedAngles.includes("threat-model"));
  } catch {
    return true;
  }
}

const FULL_LABEL_READ_TIMEOUT_MS = 30_000;

/**
 * The live PR's gate:full label, shared by the context builder and the carry-forward resolver so both resolve the same angles.
 * `secondModelLabel` is present only on a PR that carries gate:adversarial; the dispatch resolver reads it.
 * Any failure of the bounded read (gh, spawn, timeout, bad JSON) fails closed to labelled (`error` carries the cause); only a programming error (TypeError, ReferenceError, RangeError) propagates.
 */
export async function readFullLabel({ repo, pr }, { run = runChild } = {}) {
  const bounded = (command, args, env, stdin) => run(command, args, env, stdin, { timeoutMs: FULL_LABEL_READ_TIMEOUT_MS });
  try {
    const { pr: view } = await viewPr({ repo, pr, fields: "labels" }, { run: bounded });
    const has = (wanted) => Array.isArray(view?.labels) && view.labels.some((label) => (label?.name ?? label) === wanted);
    return { fullLabel: has(GATE_FULL_LABEL), ...(has(SECOND_MODEL_LABEL) ? { secondModelLabel: true } : {}) };
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError) throw error;
    return { fullLabel: true, error };
  }
}

/** The size-budget outcome of the base diff; it fails closed to null, which checkFloors treats as ambiguous. */
export async function readSizeOutcome({ base, repoRoot, head = "HEAD" }, { evaluateSize = evaluatePrSizeBudget } = {}) {
  try {
    return await evaluateSize({ base, head, repoRoot });
  } catch {
    return null;
  }
}

/** The dynamic angle resolution of one head: the one call the context builder and the carry-forward resolver both make. */
export async function resolveHeadAngles(config, gate, { diff, fullLabel, sizeOutcome, checkFloors, explicitAngles, seamInput }, repoRoot) {
  return resolveGateAnglesDynamic(config, mapGateToConfigKey(gate), {
    diff, hasFullLabel: fullLabel === true, checkFloors, sizeOutcome, explicitAngles, seamFirstRound: await seamFirstRoundFor(seamInput, repoRoot),
  });
}

/**
 * Read a previously-written gate context artifact. Returns null when absent.
 *
 * @param {object} input — { repo, pr, gate, headSha, tmpRoot }
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<object|null>}
 */
/** The size-tier record the same-head context artifact recorded (`fanout.sizeTier`); undefined when no readable artifact records one. */
async function recordedSizeTier(input, repoRoot) {
  return (await readGateContext(input, { repoRoot }).catch(() => null))?.fanout?.sizeTier;
}

/** The unit bound the same-head context artifact recorded (`fanout.unitBound`); undefined when no readable artifact records one. */
async function recordedUnitBound(input, repoRoot) {
  return (await readGateContext(input, { repoRoot }).catch(() => null))?.fanout?.unitBound;
}

export async function readGateContext(input, { repoRoot = process.cwd() } = {}) {
  const contextPath = buildGateContextPath({
    repo: input.repo,
    pr: input.pr,
    gate: input.gate,
    headSha: input.headSha,
    tmpRoot: input.tmpRoot || "tmp",
  });
  const fullPath = path.resolve(repoRoot, contextPath);
  try {
    const raw = await readFile(fullPath, "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Fail-closed precondition for the CLI `--base` path: verify the CWD git
 * worktree's HEAD equals the caller-declared `--head-sha` BEFORE we resolve a
 * diff from that worktree. `--head-sha` is otherwise just metadata; the diff,
 * changed-file set, and output path all come from whatever worktree the shell
 * CWD happens to be in. Run from the WRONG worktree (a CWD persisted from a
 * prior PR's build), `git diff <base>...HEAD` silently resolves the wrong diff
 * and every fan-out reviewer only fails closed AFTER dispatch on the mislocated
 * bundle. This turns the head SHA into an enforced precondition so the mistake
 * is caught at build time (no artifact written) instead.
 *
 * `headSha` may be abbreviated (7-64 hex, per normalizeHeadSha); the worktree
 * HEAD is the full-length rev-parse output (40 hex for SHA-1, 64 for SHA-256),
 * so accept `headSha` when it is a prefix of that HEAD rather than requiring
 * exact equality.
 *
 * @param {string} headSha — the declared --head-sha (already normalized lowercase)
 * @param {{ repoRoot: string }} opts
 */
export function assertWorktreeAtHead(headSha, { repoRoot }) {
  // reviewedWorktreeRoot (below) is the non-throwing sibling used by the briefing evidence.
  // Fail-closed self-guard: the abbreviation prefix-match below (declared must be a
  // prefix of the full-length HEAD) FALSE-ACCEPTS an
  // empty/too-short `headSha` (an empty string is a prefix of every HEAD). The sole
  // caller (main) pre-validates via normalizeHeadSha, but re-validate here so this
  // exported boundary stays fail-closed for any future importer.
  const declared = String(headSha).trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(declared)) {
    throw new Error(
      `assertWorktreeAtHead: headSha ${JSON.stringify(headSha)} is not a 7-64 character hex SHA — refusing to prefix-match against the worktree HEAD (an empty/short value would false-accept).`,
    );
  }
  let actualHead;
  try {
    actualHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      // See gitEnvNoDirOverrides: an inherited GIT_DIR/GIT_WORK_TREE would
      // resolve a DIFFERENT repo than `repoRoot`, so this guard and the diff it
      // gates could pass/fail against two different repos. Scrub both here too.
      env: gitEnvNoDirOverrides(),
    }).trim().toLowerCase();
  } catch (err) {
    throw new Error(
      `--base was given but the current working directory (${repoRoot}) is not inside a git worktree (git rev-parse HEAD failed: ${err?.message ?? err}). cd into the PR's worktree — the one checked out at --head-sha ${headSha} — before building its gate context.`,
    );
  }
  // `git rev-parse HEAD` always returns the full-length SHA, so the only valid
  // match is `declared` being a prefix of it. Accepting the reverse direction
  // (declared longer than HEAD) would false-accept a --head-sha whose first
  // chars merely happen to equal HEAD (e.g. a 64-char value vs a SHA-1 HEAD).
  const matches = actualHead.startsWith(declared);
  if (!matches) {
    throw new Error(
      `worktree HEAD ${actualHead} does not match --head-sha ${declared}: the current working directory is the WRONG worktree for this PR, so \`git diff <base>...HEAD\` would resolve the WRONG diff. cd into the worktree checked out at ${declared} and re-run.`,
    );
  }
}

/**
 * Absolute git toplevel of `repoRoot` when its HEAD is the reviewed head, else null.
 * The briefing evidence names a worktree only when verified, never a bare cwd.
 */
export function reviewedWorktreeRoot(headSha, { repoRoot }) {
  try {
    const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", env: gitEnvNoDirOverrides(), stdio: ["ignore", "pipe", "ignore"] }).trim();
    const declared = String(headSha).trim().toLowerCase();
    if (!/^[0-9a-f]{7,64}$/.test(declared) || !git("rev-parse", "HEAD").toLowerCase().startsWith(declared)) return null;
    return git("rev-parse", "--show-toplevel");
  } catch {
    return null;
  }
}

/**
 * Resolve the spec-of-record text the briefing prefix states as fact — the PR
 * description, every issue the PR closes, and each issue's body — from
 * GitHub, so a caller that simply omits the flags can never seed every
 * fan-out reviewer with the claim that the PR has no description and no
 * acceptance criteria. Explicit flags win: only fields still
 * unset are fetched, and a caller that passes all three never touches the
 * network.
 *
 * `acceptanceCriteria` is resolved from the PR's closing reference(s) ONLY
 * when the caller did not supply `--acceptance-criteria` itself: auto-fetching
 * an issue body and attaching it under a caller-provided (and possibly
 * unrelated, e.g. a doc path) pointer would attribute the wrong document as
 * its source, which is the same false-spec class this resolver exists to
 * remove. When the caller DID supply the AC pointer, `acceptanceCriteriaSource`
 * is always "provided", regardless of whether the PR happens to close an
 * issue or whether `--issue-body` was also given.
 *
 * Every closing issue is resolved (via the same detector the enqueue gate
 * uses, `resolveLinkedIssuesFromPr`: deduped, ordered, n>0 guarded, falls back
 * to `Closes/Fixes/Resolves #N` body keywords, then a `Refs #N [slice: <id>]` line), not just the first — an
 * umbrella PR closing several issues previously briefed reviewers with only
 * one issue's ACs and no signal that others were dropped. Each resolved
 * issue's body is fetched from ITS OWN repository (cross-repo closing
 * references are real) and classified via `detectIssueRefinementArtifact`
 * (the same detector the enqueue gate uses) so `acceptanceCriteriaSource`
 * distinguishes "linked issue carries a real refinement artifact" from
 * "linked issue is prose-only" (AC4) — the latter stamped
 * `"linked-issue-unrefined"`.
 *
 * Fails closed with a named error when the PR read fails. An unresolvable body
 * must not degrade into an assertion of absence — the whole defect being fixed
 * is that "the caller passed nothing" was rendered as "the PR has nothing".
 *
 * @param {object} options — parsed CLI options shape (mutated in place)
 * @param {{ run?: Function, env?: object, ghCommand?: string }} [deps]
 * @returns {Promise<object>} the same options object
 */
export async function resolvePrSpecContext(options, { run = runChild, env = process.env, ghCommand = "gh" } = {}) {
  // `== null` on purpose: an omitted field (undefined) means the caller
  // supplied nothing just as much as an explicit null does. Treating undefined
  // as "provided" would skip resolution and stamp the artifact `provided`
  // anyway — the false-spec claim this whole path exists to prevent.
  const needsBody = options.prBody == null;
  const acProvided = options.acceptanceCriteria != null;
  const needsIssue = !acProvided;
  if (!needsBody && !needsIssue) {
    // No gh call here: hasClosingIssue stays undefined (unknown, so angle resolution fails closed), because a
    // sidebar-linked issue is invisible to the body. The body's Closes/Fixes/Resolves keyword feeds only the
    // body-only rebuild's PR-body-spec refusal, so that refusal never fails open on an unresolved closing issue.
    options.bodyNamesClosingIssue = resolveLinkedIssuesFromPr({ body: options.prBody }).length > 0;
    options.acceptanceCriteriaSource = "provided";
    return options;
  }

  let pr;
  try {
    ({ pr } = await viewPr(
      { repo: options.repo, pr: options.pr, fields: "body,closingIssuesReferences" },
      { env, ghCommand, run },
    ));
  } catch (error) {
    const missing = needsBody && needsIssue
      ? "the PR has no description and no acceptance criteria"
      : needsBody
        ? "the PR has no description"
        : "the PR has no acceptance criteria";
    throw new Error(
      `gate-context spec resolution failed: could not read PR #${options.pr} in ${options.repo} (${error?.message ?? error}). Refusing to write a bundle whose briefing prefix would state ${missing}. Pass --pr-body (and --issue-body/--acceptance-criteria) explicitly to build without GitHub access.`,
    );
  }
  // An empty string here is a RESOLVED fact (the PR genuinely has no
  // description) and renders as PR_BODY_ABSENT_SENTINEL. That is distinct from
  // the throw above, which is the unresolvable case.
  if (needsBody) options.prBody = typeof pr.body === "string" ? pr.body : "";
  const isReview = options.gate === "review";
  if (isReview) options.hasFormalPrSpec = passesRequireSpecFromBody(options.prBody);

  // Recorded whenever `pr` was actually fetched (regardless of the acProvided
  // short-circuit below), for the `review` gate's own angle resolution
  // (AC2): whether this PR closes an issue at all, independent of whether the
  // caller also supplied an --acceptance-criteria pointer.
  const closingNumbers = resolveLinkedIssuesFromPr(pr);
  options.hasClosingIssue = closingNumbers.length > 0;

  if (!needsIssue) {
    options.acceptanceCriteriaSource = "provided";
    return options;
  }

  if (closingNumbers.length === 0) {
    if (isReview) options.hasFormalIssueSpec = false;
    // Genuinely no closing reference (and no body-keyword fallback match) —
    // recorded as such, so a consumer can tell "this PR closes no issue" from
    // "nobody fetched the issue".
    options.acceptanceCriteriaSource = "none";
    return options;
  }

  // Identity is (repository, number), never the number alone: a PR closing
  // owner/repo#5 and owner/other#5 references two different issues, and keying
  // by number would silently drop one from the spec-of-record. GraphQL's
  // closingIssuesReferences carries the repository, so it is the source of
  // truth whenever present; the bare numbers from resolveLinkedIssuesFromPr are
  // the body-keyword fallback and can only mean this PR's own repo.
  const graphqlRefs = (Array.isArray(pr.closingIssuesReferences) ? pr.closingIssuesReferences : [])
    .filter((entry) => Number.isInteger(entry?.number));
  const seen = new Set();
  const targets = [];
  for (const entry of graphqlRefs.length > 0 ? graphqlRefs : closingNumbers.map((number) => ({ number }))) {
    const repo = entry.repository?.owner?.login && entry.repository?.name
      ? `${entry.repository.owner.login}/${entry.repository.name}`
      : options.repo;
    const key = `${repo.toLowerCase()}#${entry.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Same-repo refs render bare (e.g. `#N`). The comparison is case-insensitive
    // because `--repo Owner/Repo` and the API's `owner/repo` name one repo.
    const sameRepo = repo.toLowerCase() === options.repo.toLowerCase();
    targets.push({ repo, number: entry.number, label: sameRepo ? `#${entry.number}` : `${repo}#${entry.number}` });
  }
  options.acceptanceCriteria = targets.map((t) => t.label).join(", ");
  // Several closing issues never merge into one spec, so only a single closing issue can be formal.
  if (isReview && targets.length !== 1) options.hasFormalIssueSpec = false;

  if (options.issueBody == null) {
    const bodies = [];
    // "unrefined" means the pointer leads nowhere: EVERY linked issue is
    // prose-only. One refined issue among several still gives a reviewer real
    // criteria to read, so a mixed set is "linked-issue".
    let anyRefined = false;
    for (const { repo, number, label } of targets) {
      let issue;
      try {
        ({ issue } = await viewIssue({ repo, issue: number, fields: "body" }, { env, ghCommand, run }));
      } catch (error) {
        throw new Error(
          `gate-context spec resolution failed: PR #${options.pr} closes issue ${label} but its body could not be read (${error?.message ?? error}). Refusing to write a bundle whose briefing prefix would omit the acceptance criteria it claims to carry. Pass --issue-body/--acceptance-criteria explicitly to build without GitHub access.`,
        );
      }
      const body = typeof issue.body === "string" ? issue.body : "";
      if (isReview && targets.length === 1) options.hasFormalIssueSpec = passesRequireSpecFromBody(body);
      // "gives a reviewer real criteria to read" — true when the linked issue
      // is refined (`hasACs`: a valid AC→DoD matrix + Non-goals, or a linked
      // refinement doc + Non-goals; a linked doc counts only when the caller
      // passes a `resolveLinkedDoc` callback, which this call does not) OR
      // simply carries AC content (`acItems`). Both are checked: a
      // linked-doc-refined issue intentionally returns `acItems: []`
      // (criteria live in the doc), so `acItems` alone would
      // misclassify it as unrefined. This is
      // "provides criteria", NOT the refinement floor the draft gate enforces
      // separately.
      const artifact = detectIssueRefinementArtifact({ body });
      if (artifact.hasACs || artifact.acItems.length > 0) anyRefined = true;
      bodies.push({ label, body });
    }
    // A single linked issue renders exactly as before (no redundant `### #N`
    // sub-heading duplicating the `## Linked issue #N` heading above it,
    // via options.issueBody). A multi-issue PR instead hands the renderer
    // structured per-issue data (options.issueSections) rather than a
    // pre-joined string: renderBriefingPrefix — not this resolver — owns
    // emitting each `### <label>` heading OUTSIDE any fence, so one issue's
    // hostile body can never forge another issue's label (renderer-security).
    if (bodies.length === 1) {
      options.issueBody = bodies[0].body.trim().length > 0 ? bodies[0].body.trim() : ISSUE_BODY_ABSENT_SENTINEL;
    } else {
      options.issueSections = bodies;
    }
    options.acceptanceCriteriaSource = anyRefined ? "linked-issue" : "linked-issue-unrefined";
  } else {
    if (isReview && targets.length === 1) options.hasFormalIssueSpec = passesRequireSpecFromBody(options.issueBody);
    // Caller supplied the issue body text directly (without also supplying
    // --acceptance-criteria) — classify it as given rather than making a
    // network call whose result would be discarded. Uses `hasACs ||
    // acItems.length` (same predicate as the multi-issue loop above) so
    // a linked-doc-refined body (`hasACs` true, `acItems: []`) is not
    // misclassified as linked-issue-unrefined.
    const suppliedArtifact = detectIssueRefinementArtifact({ body: options.issueBody });
    options.acceptanceCriteriaSource = suppliedArtifact.hasACs || suppliedArtifact.acItems.length > 0
      ? "linked-issue"
      : "linked-issue-unrefined";
  }
  return options;
}

/**
 * CLI entrypoint. Exported (argv + repoRoot both overridable) so tests can
 * drive the `--base` diff-capture path against a throwaway git repo fixture
 * without spawning a subprocess. `run` is the injectable child-process runner
 * the GitHub spec-resolution reads go through. `loadCoordination` is the
 * injectable coordination-facts reader the ordering tripwire consults (default:
 * `loadPrGateCoordinationContext`).
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string, run?: Function, loadCoordination?: Function, env?: Record<string, string|undefined> }} [runtime]
 */
export async function main(
  argv = process.argv.slice(2),
  {
    repoRoot = process.cwd(),
    env = process.env,
    run = runChild,
    // Injectable so the tripwire test can supply the raw coordination facts
    // directly instead of stubbing the whole gh coordination surface. The
    // default reads the raw coordination context (loadPrGateCoordinationContext):
    // the ordering tripwire needs only the PR's draft state (prData.isDraft),
    // whether a clean draft_gate verdict exists (gateEvidence.draftGateSatisfied,
    // read by pre_approval_gate), and the unfolded draft_gate verdict fact
    // (gateEvidence.draftGate verdict/headSha, read by draft_gate) — never the evaluated forbiddenActions, whose run-context-specific guards
    // (Copilot-cycle / internal-only / lightweight) diverge from the verdict
    // post. Consuming only the raw ordering facts is what keeps this check
    // impossible-to-false-block.
    // The default reuses the gate-coordination pre-flight snapshot when it matches the `--head-sha` head.
    loadCoordination = async (opts, reuse) => (await loadPrGateCoordinationContextReusingSnapshot(opts, { runChild: run, repoRoot, cwd: repoRoot, coordinationSnapshotRoot }, reuse)).context,
    coordinationSnapshotRoot,
    checkBaseFreshness = checkBaseFreshnessDefault,
  } = {},
) {
  let options;
  try {
    options = parseWriteGateContextCliArgs(argv);
    options.harness ??= resolveRuntimeHarness(env);
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const preflightError = preflightJqFilter(options.jq) ?? preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent });
  if (preflightError !== undefined) {
    process.exitCode = preflightError;
    return;
  }
  try {
    // Refuse a --tmp-root the reviewer locality guard would reject, before any read or write.
    if (options.tmpRoot) {
      const resolvedTmpRoot = path.resolve(repoRoot, options.tmpRoot);
      if (!isWithinDirectory(resolvedTmpRoot, repoRoot)) {
        throw Object.assign(new Error(`--tmp-root "${options.tmpRoot}" resolves to ${resolvedTmpRoot}, outside the review worktree; reviewers refuse a gate-context bundle outside their working directory. Expected a root inside ${path.join(repoRoot, "tmp")}.`), {
          recovery: "rerun without `--tmp-root`, and drop the same `--tmp-root`/`--context-tmp-root` from the round's later gate CLIs",
        });
      }
    }
    // Gate-ORDERING tripwire — the FIRST action, before any spec-of-record read,
    // diff capture, gate-context tmp artifact, or fan-out dispatch plan. Refuse a
    // pre_approval_gate (exit non-zero, naming run_draft_gate) when the draft gate
    // is not yet satisfied, and refuse a draft_gate on a non-draft PR whose draft
    // gate is already satisfied (naming the Copilot re-request and
    // run_pre_approval_gate), so a mis-ordered fan-out never spends reviewers.
    // DELIBERATELY scoped to ordering preconditions that use only raw draft-state +
    // draft-gate evidence. Every run-context-specific gate legality (Copilot-cycle /
    // internal-only / lightweight) stays at the verdict post
    // (upsert-checkpoint-verdict.mjs, the authoritative fail-closed backstop).
    // review carries no ordering obligation, so it triggers no lookup. Skipped
    // under --prefix-file (skips the spec reads, same invariant that skips spec-of-
    // record resolution). A coordination-load FAILURE proceeds silently: an unread
    // state is not an ordering violation, a genuine read problem surfaces right
    // after at resolvePrSpecContext (fail-closed for every non-prefix-file mode),
    // and the verdict post is the authoritative backstop.
    // Also read by the closure round's clean-round test; null leaves the ledger as the only source.
    let coordination = null;
    if ((options.gate === "pre_approval_gate" || options.gate === "draft_gate") && !options.prefixFile) {
      try {
        coordination = await loadCoordination({ repo: options.repo, pr: options.pr }, { expectedHeadSha: options.headSha, matchLightweight: false });
      } catch {
        coordination = null;
      }
      if (coordination) {
        // draft_gate reads the raw draft state (unknown never refuses). Both gates read the
        // UNFOLDED clean-draft-verdict fact, matching the detector and the verdict post's
        // draftGateAlreadySatisfied (open gate threads never change it).
        const isDraftGate = options.gate === "draft_gate";
        const draftVerdict = coordination.gateEvidence?.draftGate;
        const refusal = prematureGateOrderingRefusal({
          gate: options.gate,
          isDraft: isDraftGate ? coordination.prData?.isDraft : Boolean(coordination.prData?.isDraft),
          draftGateSatisfied: isCleanDraftVerdict(draftVerdict),
          repo: options.repo,
          pr: options.pr,
        });
        if (refusal) throw new Error(refusal);
      }
    }
    // GATE-EXEC-OPERATOR-FOCUS: a missing or malformed focus file refuses on every round, before any artifact write.
    await readOperatorFocusFile(options.operatorFocusFile ? path.resolve(repoRoot, options.operatorFocusFile) : undefined);
    // Resolve the spec-of-record (PR body, linked issue(s) + their bodies)
    // BEFORE any diff work: a bundle that cannot state the spec truthfully must
    // not be written at all, and failing here costs nothing.
    // Skipped under --prefix-file: the recorded prefix bytes are the supplied
    // file's EXACT bytes (writeGateContext never renders prBody/issueBody into
    // them in that mode), so a GitHub read here would be spent resolving text
    // that can never reach the record — an orchestrator that already rendered
    // its own prefix must not gain a new hard GitHub dependency for the spec (the baseRefName read still runs).
    if (!options.prefixFile) {
      await resolvePrSpecContext(options, { run });
    }
    // AC3: the CLI only produces the full build-once bundle
    // (scope.diffPath + scope.changedFiles + adjacentCode) when it has a
    // resolvable diff source. --base is OPTIONAL rather than required — making
    // it required would break any existing caller that passed no diff source
    // (angles + scope already resolved elsewhere) — so a run
    // without --base does not fail closed; it explicitly WARNS and records the
    // thin-briefing posture in scope.diffSource so it is never mistaken for a
    // full bundle. A run WITH --base that then fails to resolve (bad ref, not a
    // git repo, etc.) DOES fail closed: the caller opted into the full bundle,
    // so a silent thin degrade there would be a worse surprise than an error.
    // Load the dev-loop config once, before the diff (the closure round needs the cap): used for the closure round, for dynamic angle resolution
    // (when --angles is omitted) and, regardless of --angles, to resolve each
    // angle's concrete review model for the dispatch-plan artifact
    // (resolveRoleModel(kind:"angle"), inside writeGateContext). A config load
    // error throws config_load_failed: the angle set, mandatory list and tiers
    // never fall back to defaults.
    const { config } = await loadDevLoopConfigStrict({ repoRoot });
    options.config = config;
    // AC6 (issue 2885): every dispatch runs the freshness check against the PR's own base branch (baseRefName),
    // whatever --base is (absent, SHA, revision, remote ref). pre_approval_gate refuses (no artifact) on anything but base_current; draft_gate records base_stale_integrate_first and continues; the review gate records any status and continues; base_unresolved refuses on every gate.
    let prBase;
    try {
      ({ pr: { baseRefName: prBase } } = await viewPr({ repo: options.repo, pr: options.pr, fields: "baseRefName" }, { env, run }));
    } catch (error) {
      throw new Error(`base_unresolved: could not read the base branch of PR #${options.pr} in ${options.repo} (${error?.message ?? error}); refusing to dispatch without a base freshness check.`);
    }
    if (typeof prBase !== "string" || !prBase) throw new Error(`base_unresolved: PR #${options.pr} in ${options.repo} reports no baseRefName; refusing to dispatch without a base freshness check.`);
    const freshness = await checkBaseFreshness({ base: prBase, head: options.headSha, cwd: repoRoot, env, trusted: true });
    // GATE-EXEC-BASE-REFRESH scopes the stale-head refusal to pre_approval_gate (ADR 0326). A draft_gate run continues on base_stale_integrate_first only: after base_fetch_failed or base_head_unresolved the base diff would use a stale local origin/<base>. A review run records any non-current result and continues.
    const refuses = options.gate === "pre_approval_gate" || (options.gate === "draft_gate" && freshness.error !== "base_stale_integrate_first");
    if (refuses && !freshness.ok) {
      // A same-head retry that finds the base advanced must not leave the earlier base_current context or emit plan for emit-fanout-dispatch to consume.
      const key = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp" };
      await Promise.all([buildGateContextPath(key), buildGateEmitPlanPath(key)].map((p) => rm(path.resolve(repoRoot, p), { force: true })));
    }
    if (freshness.ok) {
      options.baseFreshness = { status: freshness.status, base: freshness.base };
    } else if (!refuses) {
      options.baseFreshness = { status: freshness.error, base: freshness.base };
    } else if (freshness.error !== "base_stale_integrate_first") {
      throw Object.assign(new Error(`${freshness.error}: ${freshness.message}`), { recovery: freshness.recovery });
    } else {
      const shown = freshness.newerCommits.slice(0, 5).join("; ");
      const more = freshness.newerCommits.length > 5 ? ` (+${freshness.newerCommits.length - 5} more)` : "";
      throw Object.assign(new Error(`${freshness.error}: origin/${freshness.base} has ${freshness.newerCommits.length} commit(s) the PR head lacks (${shown}${more}); files differing only because of the stale base: ${freshness.foreignFiles.join(", ") || "none"}. ${freshness.remedy}`), { recovery: freshness.recovery });
    }
    // GATE-EXEC-CAP-BRAKES: a draft_gate or pre_approval_gate round past the cap is the scoped final round, or refuses with the policy reason. The findings ledger is main-anchored.
    if (options.gate === "draft_gate" || options.gate === "pre_approval_gate") {
      options.closureRound = await resolveScopedFinalRound({ ...options, tmpRoot: undefined }, { repoRoot, prBase, config }) ?? undefined;
    }
    // ADR 2149: a `review` round follows the latest closed `review` ledger of another head as a follow-up round, or runs in full with a recorded reason.
    let followUp = null;
    let reviewAngles = [];
    let reviewLatest = null;
    let reviewResolverResult = null;
    let carryPlan = null;
    if (options.gate === "review") {
      // ADR 4162: only a round that was posted counts as the previous round; the earlier items and the follow-up decision both read this one result.
      const closedLogs = await readClosedPriorRoundLogs({ ...options, tmpRoot: undefined }, { repoRoot });
      // A verify-pre-approval round holds no earlier items and no follow-up, so it needs no previous round.
      reviewLatest = options.verifyPreApproval ? null : (await filterPostedReviewLogs(closedLogs, options, { env, run })).at(-1) ?? null;
      let capture = { threads: [], comments: [] };
      if (typeof options.knownFindingsPath === "string" && options.knownFindingsPath.length > 0) {
        capture = await readKnownFindingsCapture(options.knownFindingsPath, repoRoot);
      }
      // A verify-pre-approval round reads no known findings (its recurrence check needs fresh reviews), so it holds no earlier items.
      if (!options.verifyPreApproval) options.earlierItems = renderReviewEarlierItems(capture, reviewLatest);
      // The angle resolution below reuses this one result, so the absent-angle check and the dispatch use the same set.
      // An undefined issue fact means "never queried GitHub" (e.g. --prefix-file mode) and must reach the resolver as undefined,
      // not coerced to false, so it fails closed (keeps every angle) rather than fail-open (drops them).
      reviewResolverResult = resolveReviewGateAngles(config, {
        hasClosingIssue: options.hasClosingIssue,
        hasAcChecklist: detectRefinementHasAcChecklist(options.prBody ?? ""),
        hasFormalIssueSpec: options.hasFormalIssueSpec,
        hasFormalPrSpec: options.hasFormalPrSpec,
      });
      reviewAngles = reviewResolverResult.recommendedAngles;
      if (Array.isArray(options.angles) || !options.base || options.verifyPreApproval) {
        followUp = { reason: Array.isArray(options.angles) ? "explicit_angles" : options.verifyPreApproval ? "verify_pre_approval" : "no_diff_source" };
      } else if (!reviewLatest && closedLogs.length > 0) {
        followUp = { reason: "prior_round_not_posted" };
      } else {
        followUp = await resolveReviewFollowUp({ repoRoot, prBase, latest: reviewLatest, reviewAngles });
      }
    }
    let diff = null;
    if (options.base) {
      // Fail-closed precondition: the diff is resolved FROM the CWD worktree, so
      // enforce that CWD is this PR's worktree at --head-sha before diffing.
      // Otherwise a stale CWD silently yields the wrong diff (caught only after
      // fan-out today). Throws → caught below → exit 1, no artifact written.
      assertWorktreeAtHead(options.headSha, { repoRoot });
      // A fetched origin/<prBase> (base_current or stale) makes a --base naming that branch diff against that ref, never a possibly stale local one.
      const baseFetched = ["base_current", "base_stale_integrate_first"].includes(options.baseFreshness.status);
      options.base = baseFetched && normalizeBaseBranch(options.base) === options.baseFreshness.base ? `origin/${options.baseFreshness.base}` : anchorBaseRef(options.base, { repoRoot });
      // ADR 0197: the closure bundle holds the PR-own changes since fromHead; the content of a merged-in base is excluded. No PR-own change refuses (never clean).
      let closurePaths, closureTwoDot = false, diffFrom = options.closureRound?.fromHead ?? options.base;
      if (options.closureRound) {
        const own = await captureMainRelativeChangedFilesSince({ base: options.closureRound.fromHead, mainRef: `origin/${prBase}`, repoRoot });
        // A clean closed round followed only by a base merge has no PR-own delta to review: review the whole PR-own diff against the base at the merged head (AC6, AC12).
        const cleanEmpty = own.reduced && own.changedFiles.length === 0 && await isCleanRoundBefore({ ...options, tmpRoot: undefined }, { repoRoot, fromHead: options.closureRound.fromHead, coordination });
        if (cleanEmpty && await isBaseOnlyMergeSince({ fromHead: options.closureRound.fromHead, head: options.headSha, mainRef: `origin/${prBase}`, repoRoot })) {
          diffFrom = options.base;
          options.closureRound = { ...options.closureRound, baseMerge: true };
        } else if (!own.reduced || own.changedFiles.length === 0) {
          throw Object.assign(new Error(`closure_delta_no_pr_own_change: the closure round's PR-own delta since ${options.closureRound.fromHead} is ${own.reduced ? "empty" : `unproven (origin/${prBase} does not resolve)`}; refusing a bundle without the PR's own changes (GATE-EXEC-ROUND-CAP).`), { recovery: !own.reduced ? `fetch origin ${prBase} and rerun this write-gate-context command` : cleanEmpty ? CAP_STOP_RECOVERY : emptyClosureDeltaRecovery(options) });
        } else {
          // A name with U+FFFD may not be valid UTF-8 and then matches no file as a pathspec, so such a round has no path filter.
          if (!own.changedFiles.some((name) => name.includes("\uFFFD"))) closurePaths = own.changedFiles;
          // A base merge since fromHead is no PR-own change: diff from fromHead merged with the base (a conflicted merge keeps fromHead).
          const virtualFrom = await closureDeltaFrom({ fromHead: diffFrom, headSha: options.headSha, prBase, repoRoot });
          if (virtualFrom.merged) { diffFrom = virtualFrom.from; closureTwoDot = true; }
        }
      }
      // A follow-up round (ADR 2149) diffs the same way: the PR-own change since the previous round head.
      if (followUp?.fromHead) {
        closurePaths = followUp.paths;
        diffFrom = followUp.fromHead;
        const virtualFrom = await closureDeltaFrom({ fromHead: diffFrom, headSha: options.headSha, prBase, repoRoot });
        if (virtualFrom.merged) diffFrom = virtualFrom.from;
        // Always two-dot: the three-dot form of a conflicted or rebased range diffs from the old merge base and brings in base-only hunks.
        closureTwoDot = true;
      }
      // The scoped round diffs from diffFrom (the previous round head, or its closureDeltaFrom merge with the base; AC3), restricted to the PR-own paths; other rounds diff from the PR base.
      diff = captureDiffFromBase(diffFrom, { repoRoot, paths: closurePaths, twoDot: closureTwoDot });
      if (followUp?.fromHead && !diff.nameStatusOutput.trim()) {
        // The delta holds no PR-own change after all (a base change merged into a PR-own file): a full round on the full PR diff.
        followUp = { reason: "delta_empty" };
        diff = captureDiffFromBase(options.base, { repoRoot });
      } else if (closureTwoDot && !diff.nameStatusOutput.trim()) {
        // The merged-tree diff is empty when the base merge only touched other hunks of the PR-own files: the same outcome as an empty PR-own delta.
        // An empty merged-tree diff on the PR-own paths already proves the commits since a clean fromHead round added no PR-own change.
        if (!(await isCleanRoundBefore({ ...options, tmpRoot: undefined }, { repoRoot, fromHead: options.closureRound.fromHead, coordination }))) {
          throw Object.assign(new Error(`closure_delta_no_pr_own_change: the closure round's PR-own delta since ${options.closureRound.fromHead} is empty (the commits since then only merged the base); refusing a bundle without the PR's own changes (GATE-EXEC-ROUND-CAP).`), { recovery: emptyClosureDeltaRecovery(options) });
        }
        options.closureRound = { ...options.closureRound, baseMerge: true };
        diff = captureDiffFromBase(options.base, { repoRoot });
      }
      const scope = await resolveDiffScope(
        { diff, repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp", expansion: options.config?.gates?.contextExpansion },
        { repoRoot },
      );
      // A --base build that resolves an EMPTY change set is degenerate: the
      // caller opted into a full bundle, so a zero-file diff (mis-set base,
      // wrong worktree that slipped the HEAD guard, etc.) is a fail-closed
      // error, not a silently-emitted stub with changedFiles:[].
      if (scope.changedFiles.length === 0) {
        throw new Error(
          `--base ${JSON.stringify(options.base)} resolved an EMPTY change set (git diff ${options.base}...HEAD produced no changed files) — refusing to write a degenerate gate-context bundle. Verify --base and that the CWD worktree is checked out at --head-sha ${options.headSha}.`,
        );
      }
      options.changedFiles = scope.changedFiles;
      options.diffPath = scope.diffPath;
      options.diffToWrite = scope.diffToWrite;
      options.adjacentCode = scope.adjacentCode;
      options.diffOutput = scope.diffOutput;
      options.diffSource = "base";
    } else {
      process.stderr.write("[write-gate-context] warning: no --base given; emitting a THIN briefing (scope.diffPath=null, scope.changedFiles=[], no adjacentCode). Pass --base <ref> for the full build-once bundle.\n");
      options.diffSource = "none";
    }
    // GATE-EXEC-PROPORTIONALITY: with a genuine --base diff to hand, also read
    // this same diff's size-budget outcome so angle resolution below can opt
    // into the composer's floor precedence (resolveReviewProportionality,
    // via resolveGateAnglesDynamic's checkFloors). A fired floor forces
    // full_fanout dispatch but leaves the angle set at the matched tier or
    // dynamic best-effort selection. A --prefix-file/no-base thin briefing has
    // no diff to evaluate a size outcome against, so checkFloors stays off.
    const sizeOutcome = options.base ? await readSizeOutcome({ base: options.base, repoRoot }) : null;

    // Angle resolution: when --angles is omitted, resolve dynamically from the
    // loaded config (.devloops) + the captured --base diff (resolveGateAnglesDynamic). When
    // --angles IS supplied, it is used as an explicit selector (a
    // SECURITY_SENSITIVE_SEAM diff adds threat-model to it), BUT the
    // GATE-EXEC-PROPORTIONALITY floors are non-overridable: draft/preApproval
    // always run explicit angles through resolveGateAnglesDynamic's handling
    // below. With no floor the override is verbatim; a fired floor refuses it
    // and continues with the matched tier or dynamic best-effort selection,
    // including the mandatory floor. review has no floor contract and keeps
    // its dedicated union resolver, verbatim-override included, unchanged.
    const explicitAngleReview = options.gate === "review" && Array.isArray(options.angles);
    if (!explicitAngleReview) {
      // The gate:full label must not depend on the operator remembering
      // --full-label: derive it from the live PR when the flag is absent, and
      // fail CLOSED (treat as labelled → untriered set) when the read fails.
      // --prefix-file mode never reads the label from GitHub, so it CANNOT be
      // derived there — an omitted flag in that mode also fails closed to the
      // untriered set rather than silently tier-reducing a labelled PR.
      // review never diff-class-tiers its own angle set (the dedicated union
      // resolver, never resolveGateAnglesDynamic); only a follow-up round tiers
      // its dispatch below and looks up the gate:full label for that.
      let resolverResult;
      if (options.gate === "review") {
        resolverResult = reviewResolverResult;
      } else {
        if (options.fullLabel !== true && !options.prefixFile) {
          const { fullLabel, error } = await readFullLabel({ repo: options.repo, pr: options.pr }, { run });
          options.fullLabel = fullLabel;
          if (error) {
            process.stderr.write(
              `[write-gate-context] warning: could not read PR labels to check for ${GATE_FULL_LABEL} (${error?.message ?? error}); failing closed to the untriered angle set.\n`,
            );
          }
        } else if (options.fullLabel !== true && options.prefixFile) {
          options.fullLabel = true;
          process.stderr.write(
            `[write-gate-context] note: --prefix-file mode cannot read PR labels; resolving the untriered angle set (pass --angles to override).\n`,
          );
        }
        resolverResult = await resolveHeadAngles(config, options.gate, {
          diff, fullLabel: options.fullLabel, sizeOutcome, checkFloors: Boolean(options.base),
          explicitAngles: Array.isArray(options.angles) ? options.angles : undefined, seamInput: options,
        }, repoRoot);
      }
      const { resolvedAngles, rationale: resolverRationale } = rationaleFromResolver(resolverResult);
      // The zero-review-coverage refusal is enforced by writeGateContext (the
      // shared writer every entry point routes through), so it covers this
      // dynamic-resolution path AND the review gate's verbatim `--angles`
      // override AND the programmatic callers — one guard, one message.
      const union = await unionMustRerunAngles(resolvedAngles, { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp", ledgerTmpRoot: options.tmpRoot }, { repoRoot, config });
      options.angles = union.angles;
      const rationale = unionRationale(resolverRationale, union);
      // Resolver-derived rationale is authoritative: it reflects whatever the
      // resolver actually decided (dynamic selection, a floor override, or an
      // explicit set plus any mandatory-floor addition).
      options.rationale = rationale;
      if (options.gate === "review" && followUp?.fromHead) {
        // The gate:full label skips the diff-class tier and keeps the untiered dynamic selection on a follow-up round: --full-label, else the live label,
        // and a failed read or a --prefix-file build counts as labelled.
        let fullLabel = options.fullLabel === true || Boolean(options.prefixFile);
        if (!fullLabel) {
          const labelRead = await readFullLabel({ repo: options.repo, pr: options.pr }, { run });
          fullLabel = labelRead.fullLabel;
          if (labelRead.error) {
            process.stderr.write(`[write-gate-context] warning: could not read PR labels to check for ${GATE_FULL_LABEL} (${labelRead.error?.message ?? labelRead.error}); failing closed to the untriered follow-up angle set.\n`);
          }
        }
        // A body edit at the same commit (the head's sticky baseline differs) reruns the body-reading angles; a new commit alone does not (no baseline reads as unchanged).
        const bodyBaseline = await readPrBodyBaselineSha256({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp" }, { repoRoot });
        const { carried } = await selectFollowUpAngles(config, {
          reviewAngles: options.angles, latest: reviewLatest, diff,
          hasEarlierItems: options.earlierItems.length > 0,
          bodyChanged: bodyBaseline !== null && bodyBaseline !== prBodySha256(options.prBody),
          fullLabel,
          seamInput: options,
        }, repoRoot);
        options.followUpRound = { fromHead: followUp.fromHead, carriedAngles: carried };
        options.carriedAngles = carried;
        if (carried.length > 0) {
          // The plan is the proof fan-in and the emitter check a carried angle against; every carried angle was clean or carried at the previous round.
          // It is written after writeGateContext returns, because that call can refuse a rebuild and a refused rebuild must leave the live round's plan as it was.
          carryPlan = {
            path: path.resolve(repoRoot, buildCarryForwardPlanPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || "tmp" })),
            body: { ok: true, repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, prevHead: followUp.fromHead,
              carried: carried.map((angle) => ({ angle, carriedFromHead: followUp.fromHead, prevVerdict: "clean", reason: "review follow-up round: not selected for the delta" })),
              mustRerun: [] },
          };
        }
      }
    }
    if (options.gate === "review" && followUp?.reason) options.fullRoundReason = followUp.reason;
    // AC3: resolve each angle's declared scope from local config —
    // independent of whether the angle set came from dynamic resolution or
    // an explicit --angles override, and independent of --prefix-file
    // (config is a local file read, never a GitHub call). config was already
    // loaded unconditionally above (also feeds the dispatch-plan artifact's
    // per-angle model resolution regardless of --angles), so reuse it here
    // rather than loading it a second time.
    if (options.angles.length > 0) {
      const scopeConfig = config;
      // review has no config key of its own; scope/fanout lookups fall back
      // to draft's config shape; resolveGateAngleCatalogKey owns that review -> draft fallback.
      const scopeConfigKey = resolveGateAngleCatalogKey(options.gate);
      options.angleScopes = Object.fromEntries(
        options.angles.map((name) => [name, resolveGateAngleScope(scopeConfig, scopeConfigKey, name)]),
      );
      // Resolve the fan-out dispatch plan (groups + wave plan +
      // knobs) from the same loaded config + resolved angles + gate:full label,
      // so the artifact carries the wave plan the conductor dispatches
      // wave-by-wave. Independent of --angles vs dynamic resolution and of
      // --prefix-file (config is a local file read).
      // AC3: same-head skip-completed resume (angles with a terminal (clean or findings_present) artifact
      // at this head are excluded from the required count + pending plan).
      const planFanout = async () => {
        const angleState = await readBodyAwareAngleState({ ...options, tmpRoot: options.tmpRoot || "tmp" }, { repoRoot });
        // A follow-up round's carried set is already body-aware (selectFollowUpAngles dispatches a body-reading angle when the body changed).
        if (!options.followUpRound) options.carriedAngles = angleState.carriedAngles;
        return resolveFanoutDispatch(scopeConfig, scopeConfigKey, options.angles, { fullLabel: options.fullLabel === true, availableReviewers: options.availableReviewers, completedAngles: angleState.completedAngles, carriedAngles: options.carriedAngles, singleWave: options.gate !== "review", unitBound: await recordedUnitBound(options, repoRoot), sizeOutcome, changedFiles: options.changedFiles, harness: options.harness, recordedSizeTier: await recordedSizeTier(options, repoRoot) });
      };
      options.fanoutDispatch = await planFanout();
      options.replanFanout = planFanout;
    }
    if (options.gate !== "review") options.openBeforeMerge = await openItemsBeforeBaseMerge(options, { repoRoot, prBase, coordination });
    const result = await writeGateContext(options, { repoRoot });
    if (carryPlan) {
      await mkdir(path.dirname(carryPlan.path), { recursive: true });
      await writeFile(carryPlan.path, `${JSON.stringify(carryPlan.body, null, 2)}\n`, "utf8");
    }
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error) {
    // A refusal that carries a recovery keeps it in the CLI JSON (RECOVERY-COMMAND-REQUIRED).
    const recovery = typeof error?.recovery === "string" && error.recovery.length > 0 ? { recovery: error.recovery } : {};
    const retired = error?.retiredRound ? { retiredRound: error.retiredRound } : {};
    process.stderr.write(`${JSON.stringify({ ...JSON.parse(formatCliError(error)), ...recovery, ...retired })}\n`);
    process.exitCode = 1;
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseWriteGateContextCliArgs(process.argv.slice(2)).help);
  await main();
}

// The writer's --tmp-root of a ledger at <root>/gate-findings/<slug>/pr-N/<file>; undefined for any other layout (default root).
export function ledgerTmpRoot(ledgerPath) {
  if (!ledgerPath) return undefined;
  const parts = path.resolve(ledgerPath).split(path.sep);
  return parts.length > 4 && parts.at(-4) === "gate-findings" && /^pr-\d+$/.test(parts.at(-2)) ? parts.slice(0, -4).join(path.sep) || path.sep : undefined;
}

// The pr-body digest the context at the given head recorded. write-gate-context.mjs writes the context under the reviewed worktree's tmp/,
// while the ledger sits under the main checkout's tmp/, so every checkout's tmp/ and --context-tmp-root come first and the ledger root is the fallback.
export async function readReviewedBodySha256(options, headSha, repoRoot) {
  const id = { repo: options.repo, pr: options.pr, gate: options.gate, headSha };
  // Every root is read: a same-head earlier round under another root can hold an older digest, so disagreeing digests refuse.
  const found = new Map();
  // The round's own context sits in the reviewed worktree (the first checkout); a digest found only elsewhere is an earlier round's and never stands alone.
  let reviewedWorktreeHasContext = false;
  for (const [t, tmpRoot] of [options.contextTmpRoot, undefined, ledgerTmpRoot(options.findingsLedger)].entries()) {
    for (const [i, root] of resolveLedgerCheckouts(repoRoot).entries()) {
      const file = path.resolve(root, buildGateContextPath({ ...id, tmpRoot: tmpRoot || "tmp" }));
      // A strict read: only a missing context is absent. A truncated or unreadable one refuses, so a stale same-head digest cannot stand alone.
      const context = await readGateContext({ ...id, tmpRoot }, { repoRoot: root }).catch((err) => {
        throw new Error(`body_read_unrecorded: the context ${file} cannot be read (${err instanceof Error ? err.message : String(err)}); remove or repair it, or fix the items with a commit`);
      });
      const sha = Array.isArray(context?.requiredReads) ? context.requiredReads.find((r) => r?.kind === "pr-body")?.sha256 : null;
      if (typeof sha === "string" && sha) {
        found.set(file, sha);
        if (i === 0 && t < 2) reviewedWorktreeHasContext = true;
      }
    }
  }
  if (found.size && !reviewedWorktreeHasContext) throw new Error(`body_read_unrecorded: the reviewed worktree holds no context at ${headSha}, so the reviewed body is unknown; the only digests found belong to other checkouts (${[...found.keys()].join(", ")}). Rerun from the reviewed worktree or fix the items with a commit`);
  if (new Set(found.values()).size > 1) throw new Error(`body_read_unrecorded: the contexts at ${headSha} record different pr-body digests, so the reviewed body is ambiguous; remove the stale context of the earlier same-head round or fix the items with a commit. Contexts: ${[...found].map(([file, sha]) => `${file} (${sha})`).join(", ")}`);
  return [...found.values()][0] ?? null;
}

