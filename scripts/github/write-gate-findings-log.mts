#!/usr/bin/env node
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { OUT_OF_BAND_WRITE, claimRetainedRound, nextRetainedPath, readSealed, writeSealed } from "./_gate-artifact-seal.mts";
import path from "node:path";
import { createHash } from "node:crypto";
import { verifyZeroUnitCarryProvenance } from "./_carried-angles.mts";
import { configuredFanoutGroupNames, expandDispatchUnits, sanitizeScopeSegment } from "./_dispatch-units.mts";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { booleanFlagValue, parsePrNumber, requireTokenValue } from "../_cli-primitives.mts";
import { shellQuote, unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec, preflightJqFilter } from "../lib/jq-output.mts";
import { FULL_HEAD_SHA_ERROR, normalizeFullHeadSha } from "../lib/head-sha.mts";
import { resolveFindingsInput } from "./_findings-input.mts";
import { EXECUTION_MODES, gatePolicyKey } from "@dev-loops/core/loop/gates";
import { DEFECT_KEY_RE, SEVERITY_ORDER, VALID_SEVERITIES, applyJudgeDispositions, assertNoProjectedForbiddenDefer, neverDeferredSeverity, UNJUDGED_DISPOSITION, checkFanoutAngleCoverage, fanoutReviewerPairingError, isFixerActItem, listOpenActItems, ledgerAngleNames, isValidDefectKey, normalizeSeverity, provenanceConsistencyError, resolveFindingFile, resolveGateAngleCatalogKey, QUESTION_DEFER_REASON } from "@dev-loops/core/loop/gate-fanin";
// JUDGE_DISPOSITIONS is a frozen array in the core export; wrap as a Set for
// the validator's membership check so validateFindingsArray stays self-contained.
import { JUDGE_DISPOSITIONS as _JUDGE_DISPOSITIONS_ARRAY } from "@dev-loops/core/loop/gate-fanin";
import { REVIEWER_UNIT_MAX_ANGLES, resolveReviewerUnitBound } from "@dev-loops/core/loop/reviewer-unit-bound";
const JUDGE_DISPOSITIONS = new Set(_JUDGE_DISPOSITIONS_ARRAY);
import { resolveOperationAnglePool } from "@dev-loops/core/loop/review-operation";
import { loadDevLoopConfigStrict, resolveGateConfig, resolveRejectForeignAngles } from "@dev-loops/core/config";
import { resolveFanoutGroups, resolveGateAngleContract } from "@dev-loops/core/loop/gate-dispatch-policy";
import { capClosedFor } from "@dev-loops/core/loop/gate-fanin";
import { readGateContext, readReviewedBodySha256 } from "./_gate-context-reader.mts";
import { isInRoundRewrite, listPriorActItems } from "./_gate-rounds.mts";
import { resolveDraftRoundCap } from "./_gate-round-cap.mts";
import { findUnknownVerifiedItems } from "@dev-loops/core/loop/pr-body-spec";
import { verifiedItemsMismatchError } from "./_verified-items-refusal.mts";
import { buildFullEmissionRecovery } from "./_stale-round-retirement.mts";
import { COPILOT_BODY_ANGLE, raiseVerdictForActedCopilotBlock, severityBeforePromotion, withPinnedJudgeClusters, withoutCopilotBodyDecision } from "./_copilot-body-disposition.mts";
import { SECOND_MODEL_ANGLE } from "./_second-model-review.mts";
import { clusterFindings, clustersFromStampedIds, projectClusterDisposition } from "@dev-loops/core/loop/finding-cluster";
import { readSpecAuthorityIdentity, stampOptionalSpecAuthority } from "../lib/spec-authority-stamp.mts";
import { HUMAN_DECISION_RECOVERY, SPEC_AUTHORITY_OUTCOMES, markPendingHumanDecisions, rejectFindingConflicts, validateSpecAuthorityVerdict } from "@dev-loops/core/loop/spec-authority";
import { assertTmpRootOutsideLinkedWorktree, resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { rejectClosingRefRemoval } from "../loop/_slice-linkage.mts";
import { buildGateArtifactPath, buildGateContextPath, buildGateEmitPlanPath, buildGateFaninLedgerPath, buildGateReviewsDir, buildHumanDecisionPath, buildLogPath } from "./_gate-artifact-paths.mts";
import { GATE_NAMES, normalizeGate, normalizeVerdict } from "./_gate-names.mts";
import { normalizePriorItems } from "./_round-ledger.mts";
import { fingerprintFinding } from "./_gate-finding-text.mts";
import { MAX_GATE_COMMENT_TEXT_LENGTH } from "./_gate-finding-text.mts";
import { resolveRoundCause } from "./_round-cause.mts";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mts";
const USAGE = `Usage: write-gate-findings-log.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> [--verdict <clean|findings_present|blocked>] (--findings <json> | --findings-file <path>) [--tmp-root <path>] [--context-tmp-root <path>]
Write a durable <gate>-<headSha>.json log under deterministic tmp/ paths.
Each log records roundCause: first, developer_findings (the prior round had act items), system_rerun (same head with an unchanged or missing PR body digest, or after a blocked round or a whole-round retirement), base_refresh (only base merges since the prior head, including conflicted merges), body_only (same head with a changed PR body digest, or after a scoped retirement) or other_head_move (the head moved with no act items and no base-only merge). A prior ledger with a seal mismatch, an unreadable prior ledger (invalid JSON or an invalid verdict), an unreadable retirement record and an unreadable retirement directory are skipped for this field and named in the result warning.
Amend finding text (--gate review only):
  write-gate-findings-log.mjs --gate review --repo <owner/name> --pr <number> --head-sha <sha> --amend-text <path> [--tmp-root <path>]
  --amend-text <path>            JSON { "amendedBy": "operator <login>", "changes": [{ "fingerprint": "<16 hex>",
                                 "from": "<literal text>", "to": "<other text>" }] }. Changes the finding text of the live ledger in
                                 place: each literal occurrence of from in summary, recommendation and failingCase of the
                                 findings with that fingerprint, and in judgeTitle, judgeDetail, judgeFix and judgeReason
                                 of their judge cluster. The fixed question reason
                                 "${QUESTION_DEFER_REASON}" in judgeReason never changes.
                                 The fingerprint is the one in the finding markers of the preview.
                                 When no preview exists, a call with an unknown fingerprint lists every finding with its
                                 fingerprint and writes nothing.
                                 The original is kept sealed as <ledger>.original-<12 hex> and the ledger records the change
                                 in amendments. All changes apply or none. Accepts only --repo, --pr, --gate, --head-sha,
                                 --tmp-root and the output flags.
Required:
  --repo <owner/name>
  --pr <number>
  --gate <draft_gate|pre_approval_gate|review>
  --head-sha <sha>              FULL head commit SHA (40 or 64 hex chars) — a short prefix is rejected (it would write an unfindable ledger)
  --findings <json>              JSON array of finding objects with severity, disposition, angle, summary, and optional positive-integer line
                                 A "low" finding may also carry operatorVisible: true — an optional marker annotation
                                 (ov=1). It does not control filing: close-gate-findings.mjs files a deferral only
                                 when the judge disposed the finding "defer".
                                 operatorVisible on any OTHER severity fails closed (exit 1) — it has no meaning there.
  --findings-file <path>         Read the --findings JSON array from a file instead of an inline argument
                                 (mutually exclusive with --findings; identical validation)
                                 A sealed file (<path>.seal) whose bytes changed is refused (gate_artifact_out_of_band_write).
                                 With --judge-verdict, a judgeExecution stamp that differs from the verdict's execution
                                 directory is refused (ledger_out_execution_mismatch).
Optional:
  --verdict <clean|findings_present|blocked>
  --execution-mode <fanout_fanin|inline_single_agent>
                                 How this round was executed (mirrors upsert-checkpoint-verdict.mjs's own
                                 --execution-mode). A keyed emit plan at the head resolves an omitted mode to fanout_fanin and refuses inline_single_agent; a per-angle findings dir without an emit plan refuses an omitted mode and inline_single_agent. With neither, it defaults to inline_single_agent. An inline_single_agent write sets fingerprint on each finding and replaces a supplied value. In fanout_fanin mode, when the keyed fan-in ledger (under --context-tmp-root) exists, it supplies provenance, verifiedItems, artifactDigests and overallVerdict (--verdict is then optional).
                                 The keyed fan-in ledger is the only provenance source: a "provenance" field in the
                                 --findings/--findings-file input is ignored. The recorded provenance is checked for shape,
                                 reviewer pairing, mandatory angle coverage and the keyed emit plan.
                                 Each artifactDigests entry is recomputed from the canonical angle artifact, and a mismatch or missing file refuses before the log is written.
                                 A fanout_fanin write
                                 for a gate that configures mandatory angles (gates.<gate>.angles entries
                                 with mandatory: true) FAILS CLOSED (throws, writes no ledger) when the keyed
                                 fan-in ledger supplies no provenance. inline_single_agent
                                 writes stay exempt from the provenance requirement (they carry no provenance);
                                 the ledger still records the executionMode field either way, so it is no longer
                                 byte-identical to the pre-executionMode shape.
                                 An inline_single_agent write whose wrapper verifiedItems hold an entry outside the
                                 gate context's verifiedItemLabels (pre_approval_gate only; --context-tmp-root) refuses
                                 (exit 1, no log) with refusal "verified_items_mismatch", the bad entries, the
                                 labels, and a recovery that rewrites verifiedItems from the labels and re-runs.
  (no carry-forward flag)        Carried angles come from the keyed fan-in ledger (and the carried provenance rows and zero-unit emit plan this writer checks); this writer takes no carry-forward flag.
  --inline-reason <text>         Why the round ran inline. Recorded as inlineReason on an inline_single_agent
                                 ledger and dropped on fanout_fanin; the poster reads it from --findings-ledger.
                                 An empty value is refused.
  --full-label                   The PR carries the gate:full label: dispatch groups resolve to one angle per unit, so any reviewer identity shared across fresh angles is rejected regardless of a declared "group" (mirrors write-gate-context.mjs's --full-label). Only meaningful when the keyed fan-in ledger supplies provenance. Omitted (default false) keeps current behavior.
  --judge-verdict <path>         Path to the judge agent's verdict artifact (JSON). When supplied, the findings are
                                 enriched with the judge's relevance-based dispositions (judgeDisposition /
                                 judgeRationale / judgeCriterion / followUpDraft / judgeTitle / judgeDetail / judgeFix /
                                 judgeReason) via applyJudgeDispositions before
                                 the ledger is written, so the durable ledger and posted findings comment carry what
                                 was consciously not acted on and why (#1525). The verdict must dispose every cluster
                                 (one disposition per cluster, keyed by clusterId; the 0-based ledger position only
                                 when the ledger carries no clusterId). Each disposition requires title, detail and
                                 fix, and defer and reject also require reason; a missing field FAILS CLOSED and
                                 writes no ledger. The ledger always records roundIdentity.
                                 The judge plan beside the verdict pins the Copilot body cluster and the second-model
                                 findings (ADR 4177), which the writer appends and re-checks by sha256; a verdict in a j<id>
                                 directory whose judge-emit-plan.json is missing, unreadable or names another round, repo, PR,
                                 gate or head, and a verdict outside a judge execution directory while the plan pins a
                                 copilot-body-feedback or second-model read, FAIL CLOSED. An acted blocking Copilot or
                                 second-model finding raises a clean verdict to findings_present
                                 (GATE-EXEC-COPILOT-BODY-TO-JUDGE).
                                 With --spec-authority, a sibling spec-authority-verdict.json next to the judge
                                 verdict is validated against that identity, and each finding_conflicts finding is
                                 written as judgeDisposition reject (ADR 0089). An invalid or mismatched sibling
                                 FAILS CLOSED; an absent one changes nothing.
                                 After a judge pass the log's verdict is findings_present whenever an act item is open (blocked
                                 stays blocked). A non-review write without this flag refuses judge_verdict_required when a
                                 j<id>/judge-verdict.json exists for the round, or a fanout_fanin round has a judge plan with
                                 no verdict yet. An explicit --verdict may equal the wrapper's overallVerdict or that composed
                                 findings_present.
  --tmp-root <path>              Root tmp directory. Default: the MAIN worktree's tmp/
                                 — the ledger is anchored at the primary git
                                 worktree so the merge (running from the main checkout)
                                 can read it and it survives linked-worktree pruning.
                                 A path inside a linked (non-main) worktree is refused
                                 (exit 1, no file written): the ledger would be lost on
                                 prune and unreadable by the merge.
  --context-tmp-root <path>      Root tmp directory for this round's artifacts: the gate-context
                                 bundle, and also the keyed emit plan, per-angle findings dir
                                 and fan-in ledger that decide execution mode and provenance
                                 (omitting it on a relocated round records inline_single_agent).
                                 Default: this worktree's tmp/. When
                                 write-gate-context.mjs and emit-fanout-dispatch.mjs used
                                 an explicit --tmp-root, pass that same path here. This
                                 does not change the ledger --tmp-root semantics above.
  --rejudge-same-round           Rewrite the live same-head ledger in place: the round number is kept and no
                                 round is archived. Refused with a typed reason unless a live ledger exists at
                                 exactly this head and gate (rejudge-no-live-ledger) and the findings carry the
                                 same fingerprints as it (rejudge-fingerprint-mismatch). Only draft_gate, and
                                 only a completed round (rejudge-round-incomplete). The live ledger is kept
                                 field for field; only remedyKind pr_body may be added to act findings
                                 (rejudge-field-changed). A live ledger that changes between the read
                                 and the write is refused (live_ledger_changed). --judge-verdict and --spec-authority
                                 are refused with this flag (rejudge-input-unsupported). --verdict
                                 is accepted and not written: the live
                                 ledger keeps its own values.
  --spec-authority <path>        JSON { specDigest, headSha, contentDigest, checkedCriteria }
                                  (issue 2008 / ADR 0061 AC1). When supplied, stamps the log
                                  with the pinned revision identity via the ONE shared stamp
                                  helper. Pure no-op (byte-identical log) when absent.
                                  On draft_gate and pre_approval_gate it also reads the open
                                  human-decision records of the PR (gate-human-decisions/ under
                                  the ledger root, written by judge-pass when a round holds a
                                  spec_cannot_decide finding). While a record pins the same
                                  specDigest, a judged round that holds an open act item
                                  without pendingHumanDecision is written; any other round is
                                  refused (exit 1, no log, recovery "operator: answer
                                  the decision in an Acceptance criteria, Definition of done,
                                  Non-goals or scope row of the spec, then rerun the round").

${JQ_OUTPUT_USAGE}
`.trim();
// Findings, verdicts, plans and ledgers are parsed JSON; each field is checked where it is read.
type Json = any;
type LogOptions = { help?: boolean; repo: string; pr: number; gate: string; headSha: string; verdict?: string; findings?: string; findingsFile?: string; fullLabel?: boolean; executionMode?: string; inlineReason?: string; judgeVerdict?: string; tmpRoot?: string; contextTmpRoot?: string; specAuthority?: string; rejudgeSameRound?: boolean; amendText?: string; jq?: string; silent?: boolean; fields?: string };
type RoundKey = { repo: string; pr: number; gate: string; headSha: string; contextTmpRoot?: string };
type RoundIdentity = { roundId: string | null; judgeExecution: string | null; completed: boolean };
function parseError(message: string) {
  return Object.assign(new Error(message), { usage: USAGE });
}
// The vocabulary of the gate table drives one behavior in this file: the write-time provenance guard below.
const GATE_EXECUTION_MODES = new Set<string>(EXECUTION_MODES);
const DEFAULT_EXECUTION_MODE = "inline_single_agent";
function normalizeExecutionMode(value: unknown) {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return GATE_EXECUTION_MODES.has(normalized) ? normalized : null;
}
// Exported so other tools (e.g. upsert-checkpoint-verdict.mjs) derive their
// own subset from this one copy instead of hand-copying it out of sync.
// "unjudged" is the default: fan-in leaves every finding unjudged (see
// consolidateFanin, @dev-loops/core/loop/gate-fanin). "needs-answer" is an
// explicit caller value only, for a question that is answered rather than fixed.
export const VALID_DISPOSITIONS = new Set(["unjudged", "accepted-for-fix", "deferred", "needs-answer", "disputed", "operator_acknowledged"]);
// Validate + normalize a parsed --findings / --findings-file JSON array. Shared
// by both flags so they carry identical validation — flagLabel only changes the
// error-message prefix (--findings vs --findings-file).
const REMEDY_KINDS = ["evidence_only", "pr_body"];
function validateFindingsArray(parsed: Json, flagLabel: string) {
  if (!Array.isArray(parsed)) {
    throw parseError(`${flagLabel} must be a JSON array`);
  }
  const entries = parsed.map((f: Json, i: number) => {
    if (!f || typeof f !== "object") {
      throw parseError(`${flagLabel}[${i}] must be an object`);
    }
    const severity = normalizeSeverity(f.severity);
    if (!severity || !VALID_SEVERITIES.has(severity)) {
      throw parseError(`${flagLabel}[${i}].severity must be one of: ${SEVERITY_ORDER.join(", ")}`);
    }
    f = { ...f, severity };
    if (!f.angle || typeof f.angle !== "string" || f.angle.trim().length === 0) {
      throw parseError(`${flagLabel}[${i}].angle is required`);
    }
    if (!f.summary || typeof f.summary !== "string" || f.summary.trim().length === 0) {
      throw parseError(`${flagLabel}[${i}].summary is required`);
    }
    const entry: Json = {
      severity: f.severity,
      angle: f.angle.trim(),
      summary: f.summary.trim(),
    };
    if ("recommendation" in f) {
      if (typeof f.recommendation !== "string" || f.recommendation.trim().length === 0) {
        throw parseError(`${flagLabel}[${i}].recommendation must be a non-empty string`);
      }
      entry.recommendation = f.recommendation.trim();
    }
    if ("failingCase" in f) {
      if (typeof f.failingCase !== "string" || f.failingCase.trim().length === 0) {
        throw parseError(`${flagLabel}[${i}].failingCase must be a non-empty string`);
      }
      entry.failingCase = f.failingCase.trim();
    }
    if ("defectKey" in f) {
      if (!isValidDefectKey(f.defectKey)) {
        throw parseError(`${flagLabel}[${i}].defectKey must match ${DEFECT_KEY_RE}`);
      }
      entry.defectKey = f.defectKey;
    }
    if (Array.isArray(f.files)) {
      // Trimmed, not just filtered: hasLocatableShape only checks non-empty,
      // but every downstream consumer (diff commentable-line lookup, posted
      // review `path`, the Location line) compares
      // against the TRIMMED form — an untrimmed entry would derive
      // "needs-answer"/locatable here yet never match a real in-diff position
      // later, silently downgrading it at a different layer.
      entry.files = f.files.filter((x: Json) => typeof x === "string" && x.trim().length > 0).map((x: Json) => x.trim());
    }
    if ("line" in f) {
      if (!Number.isInteger(f.line) || f.line < 1) {
        throw parseError(`${flagLabel}[${i}].line must be a positive integer`);
      }
      entry.line = f.line;
    }
    if ("disposition" in f) {
      if (typeof f.disposition !== "string" || f.disposition.trim().length === 0) {
        throw parseError(`${flagLabel}[${i}].disposition must be a non-empty string`);
      }
      const disp = f.disposition.trim();
      if (!VALID_DISPOSITIONS.has(disp)) {
        throw parseError(`${flagLabel}[${i}].disposition must be one of: ${[...VALID_DISPOSITIONS].join(", ")}`);
      }
      entry.disposition = disp;
    } else {
      // A finding with no explicit disposition is unjudged; severity never
      // implies one.
      entry.disposition = UNJUDGED_DISPOSITION;
    }
    // net-reduction disposition policy: the explicit operator-visibility signal for a "low" finding —
    // see buildFindingMarker's doc (_gate-finding-text.mjs) for the full
    // contract. Boolean-only; absent/false is the conservative default.
    if ("operatorVisible" in f) {
      if (typeof f.operatorVisible !== "boolean") {
        throw parseError(`${flagLabel}[${i}].operatorVisible must be a boolean`);
      }
      // Fail closed: operatorVisible only means something for a "low" finding
      // (the net-reduction disposition policy's filing signal) — any other
      // severity is a caller error the ledger must not silently swallow.
      if (f.severity !== "low") {
        throw parseError(`${flagLabel}[${i}].operatorVisible is only meaningful for a "low" finding (got severity ${JSON.stringify(f.severity)})`);
      }
      entry.operatorVisible = f.operatorVisible;
    }
    if ("resolvedIn" in f) {
      if (typeof f.resolvedIn !== "string" || f.resolvedIn.trim().length === 0) {
        throw parseError(`${flagLabel}[${i}].resolvedIn must be a non-empty string`);
      }
      const sha = f.resolvedIn.trim();
      if (!/^[0-9a-f]{7,64}$/i.test(sha)) {
        throw parseError(`${flagLabel}[${i}].resolvedIn must be a 7-64 char hex SHA`);
      }
      entry.resolvedIn = sha;
    }
    // Judge relevance-based dispositions (GATE-EXEC-JUDGE-PHASE): optional and additive —
    // absent when no judge verdict ran, the finding writes exactly as before.
    if (typeof f.judgeDisposition === "string" && f.judgeDisposition.trim().length > 0) {
      const jd = f.judgeDisposition.trim();
      if (!JUDGE_DISPOSITIONS.has(jd)) {
        throw parseError(`${flagLabel}[${i}].judgeDisposition must be one of: ${[...JUDGE_DISPOSITIONS].join(", ")}`);
      }
      entry.judgeDisposition = jd;
    }
    if (f.remedyKind !== undefined) {
      if (!REMEDY_KINDS.includes(f.remedyKind)) throw parseError(`${flagLabel}[${i}].remedyKind must be one of: ${REMEDY_KINDS.join(", ")}`);
      entry.remedyKind = f.remedyKind;
    }
    if (f.failOpen === true) entry.failOpen = true;
    // Kept so a --rejudge-same-round input still matches the live ledger; a --judge-verdict write clears it and re-marks.
    if (f.pendingHumanDecision === true) entry.pendingHumanDecision = true;
    // Kept in the ledger only when it names a closed prior round's act fingerprint (writeGateFindingsLog checks).
    if (typeof f.resurfaces === "string" && /^[0-9a-f]{16}$/.test(f.resurfaces.trim())) entry.resurfaces = f.resurfaces.trim();
    if (typeof f.judgeRationale === "string" && f.judgeRationale.trim().length > 0) {
      entry.judgeRationale = f.judgeRationale.trim();
    }
    if (typeof f.judgeCriterion === "string" && f.judgeCriterion.trim().length > 0) {
      entry.judgeCriterion = f.judgeCriterion.trim();
    }
    // The judge's per-cluster prose, carried for the renderers.
    for (const field of ["judgeTitle", "judgeDetail", "judgeFix", "judgeReason"]) {
      if (typeof f[field] === "string" && f[field].trim().length > 0) entry[field] = f[field].trim();
    }
    // GATE-EXEC-DEFERRAL-RECORD: a judge-pass-enriched finding may carry a stable `fingerprint`
    // ([0-9a-f]{16}, matching the finding-marker regex) and a `defer` finding
    // additionally carries `followUpIssueNumber` (the deferral comment
    // target number: the linked spec issue, or the PR, which gets no comment). Both optional; a malformed fingerprint fails closed.
    if (typeof f.fingerprint === "string" && f.fingerprint.trim().length > 0) {
      const fp = f.fingerprint.trim();
      if (!/^[0-9a-f]{16}$/.test(fp)) {
        throw parseError(`${flagLabel}[${i}].fingerprint must be a 16-char lowercase hex string`);
      }
      entry.fingerprint = fp;
    }
    if (Number.isInteger(f.followUpIssueNumber) && f.followUpIssueNumber > 0) {
      entry.followUpIssueNumber = f.followUpIssueNumber;
    }
    if (f.followUpDraft !== undefined && f.followUpDraft !== null) {
      // Mirrors validateJudgeVerdict's followUpDraft shape rule
      // (packages/core/src/loop/gate-fanin.mts): only undefined/null counts
      // as absent, so a present-but-falsy draft ("", 0, false) is rejected
      // rather than silently dropped, and a present draft must have a
      // non-empty title plus a body string.
      if (typeof f.followUpDraft !== "object" || Array.isArray(f.followUpDraft)) {
        throw parseError(`${flagLabel}[${i}].followUpDraft must be an object`);
      }
      const draft = f.followUpDraft;
      if (typeof draft.title !== "string" || draft.title.trim().length === 0 || typeof draft.body !== "string") {
        throw parseError(`${flagLabel}[${i}].followUpDraft must have a non-empty title and a body string`);
      }
      // Validated against the trimmed title but stored raw, mirroring
      // validateJudgeVerdict's own untrimmed pass-through.
      entry.followUpDraft = f.followUpDraft;
    }
    // Mirrors validateJudgeVerdict's defer rule (packages/core/src/loop/
    // gate-fanin.mts): followUpDraft is mandatory when judgeDisposition is
    // "defer" (soft-cap contract). A hand-authored --findings array bypasses
    // that upstream check, so this validator re-enforces it independently.
    if (entry.judgeDisposition === "defer" && entry.followUpDraft === undefined) {
      throw parseError(`${flagLabel}[${i}].followUpDraft is required when judgeDisposition is "defer"`);
    }
    // The fan-in cluster stamp: --judge-verdict dispositions key on it, so it must reach the judge pass.
    if ("clusterId" in f) {
      if (!Number.isInteger(f.clusterId) || f.clusterId < 0) {
        throw parseError(`${flagLabel}[${i}].clusterId must be a non-negative integer`);
      }
      entry.clusterId = f.clusterId;
    }
    return entry;
  });
  // A partly stamped array would key the judge's dispositions two ways at once, so it fails closed.
  const stampedCount = entries.filter((e) => e.clusterId !== undefined).length;
  if (stampedCount > 0 && stampedCount < entries.length) {
    throw parseError(`${flagLabel}: clusterId must be set on every finding or on none (${stampedCount} of ${entries.length} carry it)`);
  }
  // The representative is its own member: an id outside the array, or naming an entry stamped with another id, has no representative.
  for (const [i, e] of entries.entries()) {
    if (e.clusterId !== undefined && (e.clusterId >= entries.length || entries[e.clusterId].clusterId !== e.clusterId)) {
      throw parseError(`${flagLabel}[${i}].clusterId ${e.clusterId} must be less than ${entries.length} and name an entry whose own clusterId is ${e.clusterId}`);
    }
  }
  // GATE-EXEC-THREAD-DISPOSITION: a high or an all-nit cluster is never deferred, on every input path
  // (the --judge-verdict branch re-checks the projected clusters). Unstamped findings are their own cluster.
  const groups = new Map<unknown, { e: Json; i: number }[]>();
  for (const [i, e] of entries.entries()) {
    const key = e.clusterId ?? `solo:${i}`;
    groups.set(key, [...(groups.get(key) ?? []), { e, i }]);
  }
  for (const members of groups.values()) {
    const blocked = members.some(({ e }) => e.judgeDisposition === "defer") ? neverDeferredSeverity(members.map(({ e }) => e)) : null;
    if (blocked) {
      throw parseError(`${flagLabel}[${members.find(({ e }) => e.judgeDisposition === "defer")!.i /* cast: `blocked` needs a defer member */}].judgeDisposition "defer" reaches a cluster whose severity is ${blocked}; a high or an all-nit cluster is never deferred (GATE-EXEC-THREAD-DISPOSITION)`);
    }
  }
  return entries;
}
// Resolve the findings array from either --findings (inline JSON) or
// --findings-file (a path), with identical validation either way. Shared
// plumbing lives in _findings-input.mjs.
function resolveFindings(options: LogOptions) {
  return resolveFindingsInput(options, { parseError, validate: validateFindingsArray });
}
/**
 * Validate + normalize the fan-out provenance object (distinctReviewers +
 * perAngle). Rejects malformed or self-inconsistent provenance; this raises
 * the bar but does not make provenance unforgeable (see the Pi-harness
 * subagent-tool bridge for that). `dispatchUnits` is the round's recorded
 * dispatch membership (readContextFanout + dispatchUnitsFromFanout); a caller-supplied
 * `dispatchUnits` key in `raw` is dropped, never trusted.
 */
export function parseProvenanceJson(raw: string, resolvedGroups: Json = null, dispatchUnits: Json = null, unitBound: Json = undefined) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw parseError("provenance must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw parseError("provenance must be a JSON object");
  }
  if (!Number.isInteger(parsed.distinctReviewers) || parsed.distinctReviewers < 0) {
    throw parseError("provenance.distinctReviewers must be a non-negative integer");
  }
  if (!Array.isArray(parsed.perAngle)) {
    throw parseError("provenance.perAngle must be an array");
  }
  const perAngle = parsed.perAngle.map((a: Json, i: number) => {
    if (!a || typeof a !== "object" || Array.isArray(a)) {
      throw parseError(`provenance.perAngle[${i}] must be an object`);
    }
    if (typeof a.angle !== "string" || a.angle.trim().length === 0) {
      throw parseError(`provenance.perAngle[${i}].angle is required`);
    }
    const entry: Json = { angle: a.angle.trim() };
    for (const key of ["reviewer", "dispatchId", "model", "group"]) {
      if (key in a) {
        if (typeof a[key] !== "string" || a[key].trim().length === 0) {
          throw parseError(`provenance.perAngle[${i}].${key} must be a non-empty string`);
        }
        entry[key] = a[key].trim();
      }
    }
    // carriedFromHead marks an angle whose verdict was carried forward from a
    // prior head whose delta provably did not touch this angle's surface
    // (GATE-EXEC-ANGLE-CARRY-FORWARD; @dev-loops/core/loop/gate-carry-forward). `reviewer` stays that
    // prior head's reviewer (honest attribution) and still counts toward the
    // distinctReviewers consistency check below.
    if ("carriedFromHead" in a) {
      if (typeof a.carriedFromHead !== "string" || !/^[0-9a-f]{7,64}$/i.test(a.carriedFromHead.trim())) {
        throw parseError(`provenance.perAngle[${i}].carriedFromHead must be a 7-64 char hex SHA`);
      }
      entry.carriedFromHead = a.carriedFromHead.trim().toLowerCase();
    }
    // carriedVerdict (GATE-EXEC-ANGLE-CARRY-FORWARD) labels a carried angle's verdict. Only a clean
    // angle carries, so "clean" is the one accepted value. Ledgers written before the upgrade may
    // hold "findings_present"; they are read, never re-parsed here.
    if ("carriedVerdict" in a) {
      if (!("carriedFromHead" in a)) {
        throw parseError(`provenance.perAngle[${i}].carriedVerdict requires carriedFromHead (it only labels a carried entry)`);
      }
      if (a.carriedVerdict !== "clean") {
        throw parseError(`provenance.perAngle[${i}].carriedVerdict must be "clean" (only a clean angle carries forward)`);
      }
      entry.carriedVerdict = a.carriedVerdict;
    }
    return entry;
  });
  const normalized: Json = { distinctReviewers: parsed.distinctReviewers, perAngle };
  // Internal-consistency gate: a distinctReviewers claim must be backed by that
  // many distinct recorded reviewer identities (closes the {n, perAngle:[]} loophole).
  const consistencyError = provenanceConsistencyError(normalized);
  if (consistencyError) {
    throw parseError(consistencyError);
  }
  // One-scoped-reviewer-per-fresh-angle floor (ADR 0039): no two fresh
  // (non-carried) angles may share a reviewer identity, except fresh angles
  // sharing one under the SAME declared `group` (grouped fan-out dispatch —
  // see fanoutReviewerPairingError). `resolvedGroups` additionally rejects a
  // claimed group the configured table does not actually place together, and
  // `dispatchUnits` (when recorded) is the membership the reviewers shared.
  const pairingError = fanoutReviewerPairingError(normalized.perAngle, resolvedGroups, dispatchUnits, unitBound);
  if (pairingError) {
    throw parseError(`provenance.perAngle ${pairingError}`);
  }
  if (dispatchUnits !== null) normalized.dispatchUnits = dispatchUnits;
  const bound = resolveReviewerUnitBound(unitBound);
  if (dispatchUnits !== null && bound !== REVIEWER_UNIT_MAX_ANGLES) normalized.unitBound = bound;
  return normalized;
}
/**
 * Validate recorded provenance.perAngle against the gate's configured angle
 * contract (mandatoryAngles + pool). A missing mandatory angle always fails
 * the write; a foreign angle fails unless `gates.rejectForeignAngles: false`,
 * in which case it returns as a warning instead.
 *
 * @param {{ perAngle: Array<{ angle: string }> }} provenance
 * @param {"draft_gate"|"pre_approval_gate"} gate
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<{ warning: string|null }>}
 */
export async function checkProvenanceAngleCoverage(provenance: Json, gate: string, { repoRoot = process.cwd() } = {}) {
  const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  const gateKey = resolveGateAngleCatalogKey(gate);
  // Standalone review dispatches the draft + pre-approval union and has no mandatory floor of its own.
  const { mandatoryAngles, pool } = gate === "review"
    ? { mandatoryAngles: [], pool: resolveOperationAnglePool(config, "review") }
    : resolveGateAngleContract(config, gateKey);
  const { missingMandatory, foreignAngles } = checkFanoutAngleCoverage(provenance.perAngle, {
    mandatoryAngles,
    pool,
  });
  if (missingMandatory.length > 0) {
    throw parseError(
      `provenance.perAngle is missing mandatory angle(s) for ${gate}: ${missingMandatory.join(", ")} (configured in gates.${gateKey}.mandatoryAngles)`,
    );
  }
  if (foreignAngles.length > 0) {
    const message = `provenance.perAngle names angle(s) outside the configured pool for ${gate}: ${foreignAngles.join(", ")}`;
    if (resolveRejectForeignAngles(config)) {
      throw parseError(`${message} (add them to gates.${gateKey}.angles, or set gates.rejectForeignAngles: false to warn instead of fail)`);
    }
    return { warning: `${message} (gates.rejectForeignAngles is false; recorded as a warning)` };
  }
  return { warning: null };
}

/**
 * Guard the fan-in ledger's provenance against the sanctioned emitter's persisted
 * plan. The plan is never used to construct provenance: it only proves that
 * the already-validated fresh rows describe exactly the units actually emitted.
 */
export async function verifyEmitPlanProvenance(planPath: string, provenance: Json, round: { repo: string; pr: number; gate: string; headSha: string }, { repoRoot = process.cwd(), findings }: { repoRoot?: string; findings?: Json } = {}) {
  let plan;
  const fullPath = path.resolve(repoRoot, planPath);
  try {
    plan = JSON.parse(await readFile(fullPath, "utf8"));
  } catch (error) {
    throw parseError(`GATE-EXEC-EMIT-PLAN-KEY: cannot verify emit-plan provenance: the emit plan "${planPath}" could not be read/parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const planHeadSha = normalizeFullHeadSha(plan?.headSha);
  const planPr = typeof plan?.pr === "string" && /^\d+$/.test(plan.pr) ? Number(plan.pr) : plan?.pr;
  if (plan?.repo !== round.repo || planPr !== round.pr || normalizeGate(plan?.gate) !== round.gate || planHeadSha !== round.headSha) {
    throw parseError(`the emit plan "${planPath}" is stamped for ${JSON.stringify({ repo: plan?.repo, pr: plan?.pr, gate: plan?.gate, headSha: plan?.headSha })} but this findings log writes ${JSON.stringify(round)} — a stale or foreign emit plan must not be consumed`);
  }
  if (!Array.isArray(provenance?.perAngle)) {
    throw parseError(`cannot verify the emit plan "${planPath}": the findings log carries no provenance.perAngle. Recovery: rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out, then rerun this command.`);
  }
  const allCarried = plan.pending === true && provenance.perAngle.length > 0
    && provenance.perAngle.every((entry: Json) => entry.carriedFromHead !== undefined);
  if (plan.ok !== true || !Array.isArray(plan.units) || (plan.units.length === 0 && !allCarried) || plan.count !== plan.units.length) {
    throw parseError(`cannot verify emit-plan provenance: the emit plan "${planPath}" must carry a non-empty units array whose length equals count, or a pending zero-unit plan backed entirely by carried provenance`);
  }
  if (plan.units.length === 0) {
    verifyZeroUnitCarryProvenance(plan.carried, provenance.perAngle);
    // Only clean angles carry, so a round with no fresh unit has no finding to record.
    if (Array.isArray(findings) && findings.length > 0) throw parseError("zero-unit carry proof rejects unproven findings: only clean angles carry, so an all-carried round records none");
  }

  const expected = new Map();
  for (let unitIndex = 0; unitIndex < plan.units.length; unitIndex += 1) {
    const unit = plan.units[unitIndex];
    if (!unit || typeof unit !== "object" || !Array.isArray(unit.angles) || unit.angles.length === 0) {
      throw parseError(`cannot verify emit-plan provenance: the emit plan units[${unitIndex}] must carry a non-empty angles array`);
    }
    const group = unit.group === null ? undefined : unit.group;
    if (group !== undefined && (typeof group !== "string" || group.trim().length === 0)) {
      throw parseError(`cannot verify emit-plan provenance: the emit plan units[${unitIndex}].group must be null or a non-empty string`);
    }
    // ADR0072: a one-angle split tail retains the original resolved group's name.
    if (unit.angles.length > 1 && group === undefined) {
      throw parseError(`cannot verify emit-plan provenance: the emit plan units[${unitIndex}].group must be non-empty for a multi-angle unit`);
    }
    if (unit.angles.length === 1 && group !== undefined) {
      const previous = plan.units[unitIndex - 1];
      // At a unit bound of 1 every split sub-unit is itself a full-cap singleton, so the first has no predecessor.
      const bound = resolveReviewerUnitBound(plan.unitBound);
      if (bound !== 1 && (previous?.angles.length !== bound || previous.group?.trim() !== group.trim())) {
        throw parseError(`cannot verify emit-plan provenance: the emit plan units[${unitIndex}] is a grouped singleton without a preceding same-group full-cap split sibling`);
      }
    }
    for (const rawAngle of unit.angles) {
      if (typeof rawAngle !== "string" || rawAngle.trim().length === 0) {
        throw parseError(`cannot verify emit-plan provenance: the emit plan units[${unitIndex}].angles must contain only non-empty strings`);
      }
      const angle = rawAngle.trim();
      if (expected.has(angle)) {
        throw parseError(`cannot verify emit-plan provenance: the emit plan emits angle ${JSON.stringify(angle)} more than once`);
      }
      expected.set(angle, { group: group?.trim(), unitIndex });
    }
  }

  const actual = new Map();
  for (const entry of provenance.perAngle.filter((item: Json) => item.carriedFromHead === undefined)) {
    if (actual.has(entry.angle)) {
      throw parseError(`provenance.perAngle records fresh angle ${JSON.stringify(entry.angle)} more than once; it cannot correspond to one emitted unit`);
    }
    actual.set(entry.angle, entry);
  }
  const missing = [...expected.keys()].filter((angle) => !actual.has(angle));
  const extra = [...actual.keys()].filter((angle) => !expected.has(angle));
  if (missing.length > 0 || extra.length > 0) {
    throw parseError(`provenance.perAngle does not correspond to the emit plan fresh angles (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`);
  }

  const identitiesByUnit = new Map();
  for (const [angle, expectedEntry] of expected) {
    const actualEntry = actual.get(angle);
    if (actualEntry.group !== expectedEntry.group) {
      throw parseError(`provenance.perAngle angle ${JSON.stringify(angle)} records group ${JSON.stringify(actualEntry.group ?? null)} but the emit plan records ${JSON.stringify(expectedEntry.group ?? null)}`);
    }
    const identity = actualEntry.reviewer ?? actualEntry.dispatchId;
    const prior = identitiesByUnit.get(expectedEntry.unitIndex);
    if (prior !== undefined && prior !== identity) {
      throw parseError(`provenance.perAngle records multiple reviewer identities for the emit plan unit ${expectedEntry.unitIndex}; one emitted unit must correspond to one reviewer`);
    }
    identitiesByUnit.set(expectedEntry.unitIndex, identity);
  }
  if (provenance.distinctReviewers < plan.units.length) {
    throw parseError(`provenance.distinctReviewers (${provenance.distinctReviewers}) is smaller than the emit plan's ${plan.units.length} fresh dispatch units`);
  }
}
export function parseWriteGateFindingsLogCliArgs(argv: string[]): LogOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "head-sha": { type: "string" },
      verdict: { type: "string" },
      findings: { type: "string" },
      "findings-file": { type: "string" },
      "execution-mode": { type: "string" },
      "inline-reason": { type: "string" },
      "full-label": { type: "boolean" },
      "judge-verdict": { type: "string" },
      "tmp-root": { type: "string" },
      "context-tmp-root": { type: "string" },
      "spec-authority": { type: "string" },
      "rejudge-same-round": { type: "boolean" },
      "amend-text": { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options: Partial<LogOptions> = {
    repo: undefined,
    pr: undefined,
    gate: undefined,
    headSha: undefined,
    verdict: undefined,
    findings: undefined,
    findingsFile: undefined,
    fullLabel: false,
    executionMode: undefined,
    // Left undefined so writeGateFindingsLog's fallback anchors the ledger at
    // the MAIN worktree tmp. An explicit --tmp-root still overrides.
    tmpRoot: undefined,
    // Independent of the ledger root: omitted reads the worktree-local context.
    contextTmpRoot: undefined,
    specAuthority: undefined,
  };
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw unknownArgumentError(token.value, parseError, { help: true });
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      return { help: true } as LogOptions; // cast: a caller checks `help` before it reads another key.
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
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
    if (token.name === "head-sha") {
      const sha = normalizeFullHeadSha(requireTokenValue(token, parseError));
      if (!sha) throw parseError(FULL_HEAD_SHA_ERROR);
      options.headSha = sha;
      continue;
    }
    if (token.name === "verdict") {
      const verdict = normalizeVerdict(requireTokenValue(token, parseError));
      if (!verdict) throw parseError("--verdict must be clean, findings_present, or blocked");
      options.verdict = verdict;
      continue;
    }
    if (token.name === "findings") {
      options.findings = requireTokenValue(token, parseError);
      continue;
    }
    if (token.name === "findings-file") {
      const findingsFile = requireTokenValue(token, parseError).trim();
      if (findingsFile.length === 0) {
        throw parseError("--findings-file requires a non-empty path");
      }
      options.findingsFile = findingsFile;
      continue;
    }
    if (token.name === "execution-mode") {
      const mode = normalizeExecutionMode(requireTokenValue(token, parseError));
      if (!mode) throw parseError("--execution-mode must be one of: fanout_fanin, inline_single_agent");
      options.executionMode = mode;
      continue;
    }
    if (token.name === "inline-reason") {
      const reason = requireTokenValue(token, parseError).replace(/\s+/g, " ").trim();
      if (reason.length === 0) throw parseError("--inline-reason must be a non-empty string");
      if (reason.length > MAX_GATE_COMMENT_TEXT_LENGTH) throw parseError(`--inline-reason must be at most ${MAX_GATE_COMMENT_TEXT_LENGTH} characters`);
      options.inlineReason = reason;
      continue;
    }
    if (token.name === "full-label") {
      options.fullLabel = booleanFlagValue(token.value);
      continue;
    }
    if (token.name === "judge-verdict") {
      const judgeVerdict = requireTokenValue(token, parseError).trim();
      if (judgeVerdict.length === 0) {
        throw parseError("--judge-verdict requires a non-empty path");
      }
      options.judgeVerdict = judgeVerdict;
      continue;
    }
    if (token.name === "tmp-root") {
      options.tmpRoot = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "context-tmp-root") {
      options.contextTmpRoot = requireTokenValue(token, parseError).trim();
      // cast: set on the line above.
      if (options.contextTmpRoot!.length === 0) throw parseError("--context-tmp-root requires a non-empty path");
      continue;
    }
    if (token.name === "rejudge-same-round") {
      options.rejudgeSameRound = booleanFlagValue(token.value);
      continue;
    }
    if (token.name === "spec-authority") {
      options.specAuthority = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "amend-text") {
      options.amendText = requireTokenValue(token, parseError).trim();
      // cast: set on the line above.
      if (options.amendText!.length === 0) throw parseError("--amend-text requires a non-empty path");
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw unknownArgumentError((token as { rawName: string }).rawName, parseError, { help: true }); // cast: only an option token reaches this line.
  }
  // An omitted mode stays undefined: writeGateFindingsLog resolves it from the round artifacts.
  const missing = (["repo", "pr", "gate", "headSha"] as const)
    .filter(k => options[k] === undefined);
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  if (options.amendText !== undefined) {
    const allowed = new Set(["repo", "pr", "gate", "head-sha", "tmp-root", "amend-text", ...Object.keys(JQ_OUTPUT_PARSE_OPTIONS)]);
    const other = tokens.find((token) => token.kind === "option" && !allowed.has(token.name));
    if (other) throw parseError(`--amend-text does not accept ${(other as { rawName: string }).rawName}`); // cast: `find` kept an option token.
    return options as LogOptions; // cast: the `missing` check above refused each missing required key.
  }
  if (options.findings === undefined && options.findingsFile === undefined) {
    throw parseError("Missing required arguments: findings (pass --findings <json> or --findings-file <path>)");
  }
  if (options.findings !== undefined && options.findingsFile !== undefined) {
    throw parseError("--findings and --findings-file are mutually exclusive; pass only one");
  }
  if (options.rejudgeSameRound && (options.judgeVerdict !== undefined || options.specAuthority !== undefined)) {
    throw parseError("GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round does not accept --judge-verdict or --spec-authority; only the findings are compared (rejudge-input-unsupported)");
  }
  return options as LogOptions; // cast: the `missing` check above refused each missing required key.
}
// The gate-artifact path scheme lives in the leaf module _gate-artifact-paths.mjs
// (see its header): write-gate-context.mjs imports it too, so neither consumer
// imports the other and this CLI entry can never deadlock on an ESM cycle while
// its own top-level `await main()` is pending. Re-exported so the existing
// consumers keep resolving buildLogPath from this writer.
export { buildLogPath };
/**
 * ADR 0089: carry the judge pass's spec-authority `finding_conflicts` reject
 * and `spec_cannot_decide` pending marker into the durable ledger. The spec-authority verdict is the fixed sibling
 * `spec-authority-verdict.json` of the judge verdict. An absent sibling is a
 * no-op. An unreadable, invalid, or identity-mismatched one fails closed.
 */
async function applySiblingSpecAuthorityVerdict(findings: Json[], judgePath: string, identity: Json, order: Json) {
  const verdictPath = path.join(path.dirname(judgePath), "spec-authority-verdict.json");
  let raw;
  try {
    raw = await readFile(verdictPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return findings;
    throw parseError(`spec-authority verdict ${verdictPath} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  let validated;
  try {
    validated = validateSpecAuthorityVerdict(withoutCopilotBodyDecision(JSON.parse(raw), order), {
      findingsCount: findings.length,
      clusterIds: findings.map((f: Json) => f?.clusterId),
      criterionIds: identity?.checkedCriteria,
    });
  } catch (error: any) {
    throw parseError(`spec-authority verdict ${verdictPath} failed validation${error?.code ? ` [${error.code}]` : ""}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const key of ["specDigest", "headSha", "contentDigest"] as const) {
    if (validated[key] !== identity[key]) {
      throw parseError(`spec-authority verdict ${verdictPath} ${key} ${JSON.stringify(validated[key])} does not match --spec-authority ${JSON.stringify(identity[key])} (fail closed)`);
    }
  }
  const conflicts = validated.decisions
    .filter((d) => d.outcome === SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS)
    .map((d) => d.index);
  for (const d of validated.decisions as Json[]) { // cast: the decision type omits `remedyKind`, which the verdict JSON carries.
    if (d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT && (d.remedyKind === "evidence_only" || d.remedyKind === "pr_body")) findings[d.index].remedyKind = d.remedyKind;
  }
  return markPendingHumanDecisions(rejectFindingConflicts(findings, conflicts), validated.humanDecisionIndices);
}
/**
 * Read this round's dispatch membership from the keyed, worktree-local
 * gate-context artifact (the same `tmp/gate-context/...` path
 * write-gate-context.mjs writes by default). The findings writer's
 * `--tmp-root` controls only the durable ledger and must not relocate this
 * context read; `--context-tmp-root` explicitly selects a context bundle that
 * the producer and dispatcher relocated. The context's
 * `fanout.groups` (packed when the round needed packing) expands through the
 * emitter's own cap-split into the `{ name, angles }` dispatch units reviewers
 * actually shared. Returns null when no context or no fanout plan exists, so
 * the pairing guard falls back to re-derived base units. The path is keyed by
 * repo, PR, gate and head, as in the emitter. A present but unreadable context,
 * or a fanout plan without a `fanout.groups` array, fails closed. A plan whose
 * groups yield no dispatch unit (empty, or only malformed or angle-less
 * entries) returns `[]`, which the pairing guard rejects as a shape error.
 * @returns {Promise<object|null>} the raw fanout plan (dispatchUnitsFromFanout expands it into units)
 */
async function readContextFanout({ repo, pr, gate, headSha, contextTmpRoot }: RoundKey, repoRoot: string) {
  const contextPath = path.resolve(repoRoot, buildGateContextPath({
    repo,
    pr,
    gate,
    headSha,
    tmpRoot: contextTmpRoot || "tmp",
  }));
  let raw;
  try {
    raw = await readFile(contextPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw parseError(`gate-context artifact ${contextPath} could not be read for dispatch membership: ${error instanceof Error ? error.message : String(error)}`);
  }
  let context;
  try {
    context = JSON.parse(raw);
  } catch (error) {
    throw parseError(`gate-context artifact ${contextPath} is not valid JSON, so its dispatch membership cannot be recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (context?.fanout === undefined || context?.fanout === null) return null;
  if (!Array.isArray(context.fanout.groups)) throw parseError(`gate-context artifact ${contextPath} has a fanout plan without a fanout.groups array, so its dispatch membership cannot be recorded`);
  return context.fanout;
}

// The dispatch units of one already-read context fanout plan (null when absent).
// The writer derives the units and the recorded unit bound (`fanout.unitBound`,
// 5 when absent) from the one read so they always come from the same artifact.
function dispatchUnitsFromFanout(fanout: Json, config: Parameters<typeof configuredFanoutGroupNames>[0]) {
  if (fanout === null) return null;
  const configuredGroupNames = configuredFanoutGroupNames(config);
  return expandDispatchUnits(fanout.groups, configuredGroupNames, fanout.unitBound).map(({ name, angles }) => ({ name, angles }));
}

// SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT: a record that pins the round's spec digest is an open human decision, whatever its gate or head. Another digest means the spec changed, so the record is inert. Unreadable records are skipped.
export async function refuseOpenHumanDecision(options: { repo: string; pr: number; gate: string; headSha: string; tmpRoot?: string }, repoRoot: string, specDigest: string | undefined, outcome = "no findings log is written") {
  const dir = path.dirname(path.resolve(repoRoot, buildHumanDecisionPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot) })));
  const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".json")).sort();
  const open: string[] = [];
  for (const name of names) {
    try {
      const record = JSON.parse(await readFile(path.join(dir, name), "utf8"));
      // A caller with no known digest cannot prove a record inert, so every record stays open.
      if (specDigest === undefined || record.specDigest === specDigest) open.push(...record.findings.map((f: Json) => `${record.gate} at ${record.headSha}: ${f.fingerprint} ${f.rationale}`));
    } catch { /* unreadable record: skipped */ }
  }
  if (open.length === 0) return;
  const message = `an open human spec decision blocks this round (SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT); ${outcome}. ${open.join("; ")}`;
  // The caller may have no --spec-authority flag of its own (reconcile-draft-gate.mjs), so name the full poster command.
  const target = `--repo ${options.repo} --pr ${options.pr}`;
  const recovery = specDigest === undefined
    ? `run \`dev-loops gate upsert-verdict ${target} --gate ${options.gate} --head-sha ${options.headSha} --verdict clean --spec-authority <the spec-context.mjs --identity-out file of the current spec>\` with this round's --findings-ledger <path>, or for an inline verdict with --findings-summary <text> --next-action <text> --inline-reason <text> --findings-severity-counts <json>${options.gate === "draft_gate" ? `; on a ready PR, first run \`dev-loops pr convert-to-draft ${target}\`` : ""}. Keep the --converged-json <path> and --operator-focus-file <path> flags of the refused post`
    : HUMAN_DECISION_RECOVERY;
  throw Object.assign(new Error(message), { recovery });
}

async function verifyArtifactDigests(digests: Json, reviewsDir: string, { repo, pr, gate, headSha, contextTmpRoot }: RoundKey) {
  const recovery = `${buildFullEmissionRecovery({ repo, pr, gate, headSha, tmpRoot: contextTmpRoot })}; do not re-run fan-in or the judge on the changed artifacts`;
  if (digests === null || typeof digests !== "object" || Array.isArray(digests) || Object.values(digests).some((digest) => !/^sha256:[0-9a-f]{64}$/.test(String(digest)))) {
    throw Object.assign(parseError(`findings wrapper "artifactDigests" must map each angle to a "sha256:<64 hex>" digest. Recovery: ${recovery}`), { recovery });
  }
  const changed: string[] = [];
  for (const [angle, digest] of Object.entries(digests)) {
    // The canonical per-angle path emit-fanout-dispatch.mjs names in the unit's outputRefs.
    const file = path.join(reviewsDir, `${sanitizeScopeSegment(angle) || "angle"}.json`);
    let bytes;
    try {
      bytes = await readFile(file);
    } catch (err: any) {
      changed.push(`${angle} (unreadable: ${file}, ${err.code ?? err.message})`);
      continue;
    }
    if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) changed.push(`${angle} (changed: ${file})`);
  }
  if (changed.length === 0) return;
  throw Object.assign(new Error(`GATE-EXEC-ROUND-RETIREMENT: angle artifact(s) no longer match the bytes fan-in consumed: ${changed.join(", ")}; no findings log is written. Recovery: ${recovery}`), { recovery });
}

const AMENDABLE_FINDING_FIELDS = ["summary", "recommendation", "failingCase"];
const AMENDABLE_CLUSTER_FIELDS = ["judgeTitle", "judgeDetail", "judgeFix", "judgeReason"];

async function readAmendment(amendPath: string) {
  let input;
  try {
    input = JSON.parse(await readFile(amendPath, "utf8"));
  } catch (error: any) {
    throw parseError(`--amend-text cannot read "${amendPath}" as JSON: ${error.message}`);
  }
  const filled = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  if (!filled(input?.amendedBy)) throw parseError("--amend-text requires a non-empty amendedBy string");
  if (!Array.isArray(input.changes) || input.changes.length === 0) throw parseError("--amend-text requires a non-empty changes list");
  input.changes.forEach((change: Json, i: number) => {
    if (!/^[0-9a-f]{16}$/.test(change?.fingerprint) || typeof change.from !== "string" || change.from.length === 0 || typeof change.to !== "string" || change.to === change.from) {
      throw parseError(`--amend-text changes[${i}] must be { fingerprint: 16 hex chars, from: non-empty string, to: string that differs from from }`);
    }
  });
  return input;
}

// Changes finding text of the live `review` ledger. The live file is the one copy that wins; the saved original ends
// in no `.json`, so no ledger scan reads it as a round or as a disposition source.
async function amendFindingText(options: LogOptions, repoRoot: string) {
  const refuse = (reason: string, recovery: string) => Object.assign(new Error(`--amend-text refused: ${reason} Recovery: ${recovery}.`), { recovery });
  if (options.gate !== "review") {
    throw refuse(`only a review ledger can be amended, not ${options.gate}.`, "rerun with --gate review for a review ledger; a draft_gate or pre_approval_gate ledger is merge evidence and stays as written");
  }
  const { amendedBy, changes } = await readAmendment(path.resolve(repoRoot, options.amendText!)); // cast: the caller checked `amendText`.
  if (options.tmpRoot) assertTmpRootOutsideLinkedWorktree(path.resolve(repoRoot, options.tmpRoot), repoRoot);
  const logPath = buildLogPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot) });
  const fullPath = path.resolve(repoRoot, logPath);
  let liveText;
  try {
    liveText = await readSealed(fullPath, { requireSeal: true });
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
    throw refuse(`no sealed live ledger at ${logPath} (the file or its seal is missing).`, "write the ledger of the round first with gate write-findings-log --gate review and the round's --findings-file");
  }
  const ledger = JSON.parse(liveText);
  const fingerprints = ledger.findings.map((f: Json) => fingerprintFinding(f));
  // Replacements already made: a repeated change finds the field done, neither missing nor to be replaced again.
  const applied = new Set();
  for (const { fingerprint, from, to } of changes) {
    const appliedKey = (f: Json, key: string) => JSON.stringify([ledger.findings.indexOf(f), key, from, to]);
    const members: Json[] = ledger.findings.filter((_: Json, i: number) => fingerprints[i] === fingerprint);
    if (members.length === 0) {
      const listed = ledger.findings.map((f: Json, i: number) => `${fingerprints[i]} ${f.files?.[0] ?? "-"} ${f.summary}`).join("; ");
      throw refuse(`unknown fingerprint ${fingerprint}. The live ledger holds: ${listed}.`, "copy the fingerprint from this list");
    }
    const clusters = new Set(members.map((f) => f.clusterId).filter(Number.isInteger));
    const targets: [Json, string][] = [
      ...members.flatMap((f): [Json, string][] => AMENDABLE_FINDING_FIELDS.map((key) => [f, key])),
      ...ledger.findings.filter((f: Json) => members.includes(f) || clusters.has(f.clusterId)).flatMap((f: Json): [Json, string][] => AMENDABLE_CLUSTER_FIELDS.map((key) => [f, key])),
    ]
      // QUESTION_DEFER_REASON is compared exactly by the review poster, so it is never amended.
      .filter(([f, key]) => !(key === "judgeReason" && f[key] === QUESTION_DEFER_REASON))
      .filter(([f, key]) => applied.has(appliedKey(f, key)) || (typeof f[key] === "string" && f[key].includes(from)));
    const fromLedger = `copy the text from the ledger at ${logPath}`;
    if (targets.length === 0) throw refuse(`finding ${fingerprint} does not hold the text ${JSON.stringify(from)} in a changeable field; the fixed question reason in judgeReason cannot be amended.`, fromLedger);
    for (const [f, key] of targets) {
      if (applied.has(appliedKey(f, key))) continue;
      applied.add(appliedKey(f, key));
      // A function replacement keeps `$` sequences in `to` literal.
      f[key] = f[key].replaceAll(from, () => to).trim();
      if (f[key].length === 0) throw refuse(`the change leaves ${key} of finding ${fingerprint} empty.`, fromLedger);
    }
  }
  ledger.findings.forEach((f: Json, i: number) => {
    if ("fingerprint" in f && fingerprintFinding(f) !== fingerprints[i]) f.fingerprint = fingerprintFinding(f);
  });
  // Saved first under a content-derived name, so a rerun after a crash writes the same original again.
  const suffix = `.original-${createHash("sha256").update(liveText).digest("hex").slice(0, 12)}`;
  await writeSealed(`${fullPath}${suffix}`, liveText);
  const amendedAt = new Date().toISOString();
  const originalPath = `${logPath}${suffix}`;
  ledger.loggedAt = amendedAt;
  ledger.amendments = [...(ledger.amendments ?? []), { amendedBy: amendedBy.trim(), amendedAt, originalPath, changes: changes.map(({ fingerprint, from, to }: Json) => ({ fingerprint, from, to })) }];
  await writeSealed(fullPath, JSON.stringify(ledger, null, 2) + "\n", { expectedLive: liveText });
  return { ok: true, path: logPath, originalPath, log: ledger };
}

export async function writeGateFindingsLog(options: LogOptions, { repoRoot = process.cwd() } = {}): Promise<{ ok: boolean; path: string; log: Json; originalPath?: string; warning?: string; retainedRound?: string }> {
  // Loaded before any write: an inline round reaches the ledger without another load.
  await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
  if (options.amendText !== undefined) return amendFindingText(options, repoRoot);
  // The ledger write resolves against repoRoot (process.cwd() on the CLI), so the guard does too.
  if (options.tmpRoot) assertTmpRootOutsideLinkedWorktree(path.resolve(repoRoot, options.tmpRoot), repoRoot);
  // A `provenance` field of the findings input is never read: the keyed fan-in ledger is its only source.
  let ledgerProvenance;
  let { findings: rawFindings, overallVerdict, verifiedItems: rawVerifiedItems, artifactDigests, priorItems: rawPriorItems, followUpFromHead, judgeExecution: inputJudgeExecution } = await resolveFindings(options);
  // Default the ledger tmp root to the MAIN worktree: a coordinator
  // runs the gate inside an ephemeral linked worktree, but the orchestrator's
  // merge reads this ledger from the main checkout. Anchoring at the primary
  // worktree lands it in the ONE stable per-repo location both reach, and it
  // survives linked-worktree pruning. An explicit --tmp-root still wins.
  const logPath = buildLogPath({
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot),
  });
  const fullPath = path.resolve(repoRoot, logPath);
  // The round's keyed artifacts under the context root decide the execution
  // mode and, in fanout_fanin mode, supply provenance, verifiedItems and the
  // verdict from the fan-in ledger instead of the caller.
  const roundKey = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.contextTmpRoot || "tmp" };
  const emitPlanPath = path.resolve(repoRoot, buildGateEmitPlanPath(roundKey));
  const faninLedgerPath = path.resolve(repoRoot, buildGateFaninLedgerPath(roundKey));
  const reviewsDir = path.resolve(repoRoot, buildGateReviewsDir(roundKey));
  const exists = (p: string) => access(p).then(() => true, () => false);
  const [hasEmitPlan, hasReviewsDir] = await Promise.all([exists(emitPlanPath), exists(reviewsDir)]);
  const fanoutEvidence = hasEmitPlan ? `emit plan ${emitPlanPath}` : hasReviewsDir ? `per-angle findings dir ${reviewsDir}` : null;
  if (fanoutEvidence && options.executionMode === "inline_single_agent") {
    throw parseError(`--execution-mode inline_single_agent is refused: ${fanoutEvidence} exists at this head, so the round is fanout_fanin. Recovery: a round that started as fan-out stays fan-out at this head, so finish it with --execution-mode fanout_fanin`);
  }
  if (hasReviewsDir && !hasEmitPlan && options.executionMode === undefined) {
    throw parseError(`--execution-mode is required: per-angle findings dir ${reviewsDir} exists at this head but no emit plan does, so pass --execution-mode fanout_fanin`);
  }
  const executionMode = options.executionMode ?? (hasEmitPlan ? "fanout_fanin" : DEFAULT_EXECUTION_MODE);
  let faninLedger;
  if (executionMode === "fanout_fanin" && await exists(faninLedgerPath)) {
    try {
      faninLedger = JSON.parse(await readSealed(faninLedgerPath));
    } catch (error: any) {
      throw error?.code === OUT_OF_BAND_WRITE
        ? Object.assign(new Error(`fan-in ledger ${faninLedgerPath} could not be read/parsed: ${error instanceof Error ? error.message : String(error)}`), { code: OUT_OF_BAND_WRITE })
        : parseError(`fan-in ledger ${faninLedgerPath} could not be read/parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (faninLedger === null || typeof faninLedger !== "object" || Array.isArray(faninLedger)) {
      throw parseError(`fan-in ledger ${faninLedgerPath} could not be read/parsed: expected a JSON object`);
    }
    ({ overallVerdict, provenance: ledgerProvenance, verifiedItems: rawVerifiedItems, artifactDigests, priorItems: rawPriorItems, followUpFromHead } = faninLedger);
  } else if (executionMode === "fanout_fanin" && hasEmitPlan) {
    throw parseError(`Cannot write a fanout_fanin findings log: emit plan ${emitPlanPath} exists but the keyed fan-in ledger ${faninLedgerPath} does not. Run consolidate-fanin with --emit-plan and --ledger-out first.`);
  }
  // Before any write: the artifacts fan-in (and the judge) read must still be the bytes on disk.
  if (artifactDigests !== undefined) await verifyArtifactDigests(artifactDigests, reviewsDir, options);
  // The wrapper's reviewer-verified AC/DoD labels (consolidate-fanin's union).
  // Fail closed on a malformed value; persisted trimmed and deduplicated.
  let verifiedItems: string[] | undefined;
  if (rawVerifiedItems !== undefined) {
    if (!Array.isArray(rawVerifiedItems) || rawVerifiedItems.some((item: Json) => typeof item !== "string" || item.trim().length === 0)) {
      throw parseError('findings wrapper "verifiedItems" must be an array of non-empty strings');
    }
    verifiedItems = [...new Set<string>(rawVerifiedItems.map((item: Json) => item.trim()))];
  }
  // The inline reviewer's entries enter the ledger here; a fan-out round's were checked at fan-in.
  // The round's context (`verifiedItemLabels`, pre_approval_gate only) is the copy that wins; a context without it keeps the check off.
  // cast: `undefined > 0` is false, so a missing list skips the check.
  if (executionMode === "inline_single_agent" && verifiedItems?.length! > 0) {
    const labels = (await readGateContext(roundKey, { repoRoot }))?.verifiedItemLabels;
    const entries = Array.isArray(labels) ? findUnknownVerifiedItems(verifiedItems, labels) : [];
    if (entries.length > 0) {
      throw verifiedItemsMismatchError(
        `verified_items_mismatch: verifiedItems entries are not AC/DoD checklist labels of the pr-body read (${entries.map((entry) => JSON.stringify(entry)).join(", ")}); the verdict post would tick nothing for them. Copy each entry from \`labels\`, never write a row id such as AC1 or ac:1`,
        "Rewrite verifiedItems in the --findings or --findings-file input with entries copied from `labels`, then re-run this same write-gate-findings-log.mjs command",
        { entries, labels },
      );
    }
  }
  // When a judge verdict artifact is supplied, enrich the findings with the
  // judge's relevance-based dispositions (GATE-EXEC-JUDGE-PHASE) before writing the ledger:
  // applyJudgeDispositions fails closed on a malformed verdict, an
  // out-of-range index, or dispositions that do not cover every finding.
  let findings = rawFindings;
  let reviewerFindings = rawFindings;
  let copilotActedSeverities: Json[] = [];
  let scopeDrift;
  const specAuthorityIdentity = await readSpecAuthorityIdentity(
    options.specAuthority !== undefined ? path.resolve(repoRoot, options.specAuthority) : undefined,
    parseError,
  );
  // `priorOptions` and the round-cap state are shared by the judge coercion and the cap-closed record below.
  const priorOptions = { repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.tmpRoot };
  // The round and execution identity stamped on this ledger: the emit-plan round id and the judge execution directory (`.../<j-id>/judge-verdict.json`), `null` when absent.
  let planRoundId = null;
  let planBodyOnlyRerun = false;
  if (hasEmitPlan) {
    let plan: Json = {};
    try {
      plan = JSON.parse(await readFile(emitPlanPath, "utf8"));
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw parseError(`the emit plan ${emitPlanPath} could not be read/parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
    planRoundId = typeof plan?.roundId === "string" && plan.roundId.length > 0 ? plan.roundId : null;
    planBodyOnlyRerun = plan?.bodyOnlyRerun === true;
  }
  const roundIdentity = {
    roundId: planRoundId,
    judgeExecution: options.judgeVerdict ? /^j\d+-[0-9a-f]+$/.exec(path.basename(path.dirname(path.resolve(repoRoot, options.judgeVerdict))))?.[0] ?? null : null,
    completed: options.gate === "review" || Boolean(options.judgeVerdict),
  };
  if (options.judgeVerdict && inputJudgeExecution !== undefined && inputJudgeExecution !== roundIdentity.judgeExecution) {
    throw Object.assign(new Error(`ledger_out_execution_mismatch: the findings input is stamped with judge execution ${inputJudgeExecution}, and --judge-verdict belongs to ${roundIdentity.judgeExecution}; no findings log is written`), { recovery: "pass the --ledger-out that judge-pass wrote for this verdict, or rerun judge-pass for it" });
  }
  let roundCap;
  const roundCapState = async () => (roundCap ??= await resolveDraftRoundCap({ ...priorOptions, roundIdentity, bodyOnlyRerun: planBodyOnlyRerun,tmpRoot: options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot) }, { repoRoot, includeLiveCurrentHead: options.rejudgeSameRound !== true, contextTmpRoot: options.contextTmpRoot }));
  // A judged round must be written with its verdict: a write without --judge-verdict while a judge execution's verdict sits on disk would persist the unjudged severity verdict.
  // A rejudge keeps the live judged fields and takes no judge verdict, so the precheck cannot apply (GATE-LEDGER-REJUDGE-SAME-ROUND).
  if (!options.judgeVerdict && options.gate !== "review" && options.rejudgeSameRound !== true) {
    const judgeRoots = [...new Set([options.contextTmpRoot, options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot), path.join(repoRoot, "tmp")].filter(Boolean))];
    // Both ids embed their emission time (r<ms>-, j<ms>-): a judge emitted before this fan-out round belongs to an earlier same-head round.
    const roundEmittedMs = Number(/^r(\d+)-/.exec(planRoundId ?? "")?.[1]) || 0;
    // Without an emit plan roundEmittedMs is 0: a judge execution that the live or a retained same-head ledger already stamps as completed was consumed by an earlier round, so it is skipped.
    const consumedJudges = new Set<string>();
    const ledgerDir = path.dirname(fullPath);
    const ledgerStem = path.basename(fullPath, ".json");
    for (const name of await readdir(ledgerDir).catch(() => [])) {
      if (name !== `${ledgerStem}.json` && !(name.startsWith(`${ledgerStem}.round-`) && name.endsWith(".json"))) continue;
      try {
        const identity = JSON.parse(await readSealed(path.join(ledgerDir, name))).roundIdentity;
        // A ledger of the current emit-plan round does not consume its own judge: a rewrite of this round must still pass --judge-verdict.
        const sameRound = planRoundId !== null && identity?.roundId === planRoundId;
        if (!sameRound && identity?.completed === true && typeof identity.judgeExecution === "string") consumedJudges.add(identity.judgeExecution);
      } catch { /* an unreadable ledger binds no judge; retention refuses a tampered live ledger later */ }
    }
    // A judge execution emitted at or before the newest consumed one is superseded by it (each run supersedes the previous), so its late verdict is skipped too.
    const consumedWatermarkMs = Math.max(0, ...[...consumedJudges].map((id) => Number(/^j(\d+)-/.exec(id)?.[1]) || 0));
    // Both ids embed their emission time: order the candidates by it, then id, so the refusal names the latest judge verdict (never a superseded one in readdir order).
    const candidates: { ms: number; entry: string; found: string }[] = [];
    for (const root of judgeRoots) {
      const judgeDir = path.resolve(repoRoot, buildGateArtifactPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: root, dir: "gate-judge" }));
      let entries: string[] = [];
      try {
        entries = await readdir(judgeDir);
      } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
      for (const entry of entries.filter((name) => Number(/^j(\d+)-[0-9a-f]+$/.exec(name)?.[1]) > Math.max(roundEmittedMs, consumedWatermarkMs))) {
        const found = path.join(judgeDir, entry, "judge-verdict.json");
        if (await exists(found)) candidates.push({ ms: Number(/^j(\d+)-/.exec(entry)![1]), entry, found }); // cast: the filter above matched this name.
      }
    }
    candidates.sort((a, b) => a.ms - b.ms || (a.entry < b.entry ? -1 : a.entry > b.entry ? 1 : 0));
    const latest = candidates.at(-1);
    if (latest) throw parseError(`judge_verdict_required: a judge verdict exists at ${latest.found}; pass --judge-verdict ${latest.found} so the log carries the judged verdict`);
    // A judge plan newer than this round and every consumed judge, with no verdict yet: the log is written after judge-pass, from its --ledger-out.
    if (executionMode === "fanout_fanin") {
      for (const root of judgeRoots) {
        const planPath = path.join(path.resolve(repoRoot, buildGateArtifactPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: root, dir: "gate-judge" })), "judge-emit-plan.json");
        let planMs = 0;
        try {
          planMs = Number(/^j(\d+)-/.exec(JSON.parse(await readFile(planPath, "utf8"))?.roundId ?? "")?.[1]) || 0;
        } catch { /* an absent or unreadable plan binds no judge */ }
        if (planMs > Math.max(roundEmittedMs, consumedWatermarkMs)) {
          throw parseError(`judge_verdict_required: a judge plan exists at ${planPath} with no verdict yet; run judge-pass, then write the log with write-findings-log --judge-verdict <verdict-path> --findings-file <judge-pass --ledger-out>`);
        }
      }
    }
  }
  // The writer resolves the round before it retains the live same-head ledger, so it counts that ledger itself, but only when retention will keep it (the shared isInRoundRewrite predicate): every later reader counts it as the retained round.
  // The operator-decided fingerprints the judge plan pins; a `resurfaces` that names one stays whatever the reason text says (GATE-EXEC-OPERATOR-FOCUS).
  let operatorDecided = new Set();
  if (options.judgeVerdict) {
    const judgePath = path.resolve(repoRoot, options.judgeVerdict);
    let judgeVerdict;
    try {
      judgeVerdict = JSON.parse(await readFile(judgePath, "utf8"));
    } catch (error) {
      throw parseError(`--judge-verdict could not be read/parsed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const { lowFixCapped, round } = await roundCapState();
    // The judge disposed the pinned Copilot body finding as one more cluster (GATE-EXEC-COPILOT-BODY-TO-JUDGE); the plan beside the verdict names it.
    // A judge-execution verdict (`.../<j-id>/judge-verdict.json`) must find its own plan: a missing or foreign plan would silently drop the Copilot cluster.
    const judgeRoundDir = path.basename(path.dirname(judgePath));
    const inJudgeDir = /^j\d+-[0-9a-f]+$/.test(judgeRoundDir);
    // A verdict outside a judge execution directory binds no plan of its own: read the gate and head judge directory's plan instead.
    // emit-judge-work-order writes it under the checkout tmp; the main-anchored ledger tmp is the other candidate, and every readable plan counts, and any one that pins a Copilot read refuses.
    const judgePlanPaths = inJudgeDir
      ? [path.join(path.dirname(path.dirname(judgePath)), "judge-emit-plan.json")]
      : [...new Set([options.contextTmpRoot, options.tmpRoot || resolveGateArtifactTmpRoot(repoRoot), path.join(repoRoot, "tmp")].filter(Boolean))]
        .map((root) => path.join(path.resolve(repoRoot, buildGateArtifactPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: root, dir: "gate-judge" })), "judge-emit-plan.json"));
    // Read every candidate: only ENOENT is absent, and a candidate that exists but fails to parse is refused, never skipped.
    const readablePlans: { path: string; plan: Json }[] = [];
    for (const candidate of judgePlanPaths) {
      let text;
      try {
        text = await readFile(candidate, "utf8");
      } catch (error: any) {
        if (error?.code === "ENOENT") continue;
        throw parseError(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${candidate} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        readablePlans.push({ path: candidate, plan: JSON.parse(text) });
      } catch (error) {
        throw parseError(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${candidate} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const pinningPlan = readablePlans.find(({ plan }) => plan?.workOrder?.secondModelClusterIds || plan?.workOrder?.requiredReads?.some((read: Json) => read?.kind === "copilot-body-feedback"));
    const { path: judgePlanPath = judgePlanPaths[0], plan: judgePlan = null } = pinningPlan ?? readablePlans[0] ?? {};
    if (inJudgeDir && judgePlan?.roundId !== judgeRoundDir) {
      throw parseError(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${judgePlanPath} is missing, unreadable or names another round than ${judgeRoundDir}; re-emit the judge work order`);
    }
    // The plan must belong to this repo, PR, gate and head, as judge-pass verifyJudgeDelivery requires.
    const planOrder = judgePlan?.workOrder;
    operatorDecided = new Set([...(planOrder?.operatorDeferred ?? []), ...(planOrder?.operatorRejected ?? [])]);
    if (judgePlan && (planOrder?.target?.repo !== options.repo || planOrder.target.pr !== Number(options.pr) || planOrder.roundIdentity?.gate !== options.gate || String(planOrder.headSha).toLowerCase() !== String(options.headSha).trim().toLowerCase())) {
      throw parseError(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${judgePlanPath} is not the judge plan for ${options.repo}#${options.pr} ${options.gate} at ${options.headSha}; re-emit the judge work order`);
    }
    if (!inJudgeDir && pinningPlan) {
      throw parseError(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${judgePlanPath} pins a copilot-body-feedback or second-model read, so the judge verdict must sit in its judge execution directory (<gate>-<head>/j<id>/judge-verdict.json), not ${options.judgeVerdict}`);
    }
    // A judge-pass --ledger-out file already carries the appended clusters (Copilot body, second model) as its tail: re-pin from the prefix so none is appended twice.
    const appendedStart = judgePlan?.workOrder?.copilotBodyClusterId ?? judgePlan?.workOrder?.secondModelClusterIds?.[0];
    const alreadyPinned = Number.isInteger(appendedStart) && rawFindings.length > appendedStart && rawFindings.slice(appendedStart).every((f) => f?.clusterId >= appendedStart && (f.angle === COPILOT_BODY_ANGLE || f.angle === SECOND_MODEL_ANGLE));
    const prefixLength = alreadyPinned ? appendedStart : rawFindings.length;
    // Only the reviewer prefix is provenance-checked; each appended cluster is verified separately against its pinned file.
    reviewerFindings = rawFindings.slice(0, prefixLength);
    const pinnedFindings = await withPinnedJudgeClusters(reviewerFindings, judgePlan?.workOrder);
    const enriched = applyJudgeDispositions(pinnedFindings, judgeVerdict, { pastCap: lowFixCapped, round, operatorDeferred: planOrder?.operatorDeferred, operatorRejected: planOrder?.operatorRejected });
    // Same cluster projection judge-pass applies: one judge decision per root cause, so the durable ledger
    // matches judge-pass's --ledger-out instead of dropping the cluster-normalized dispositions.
    const stamped = enriched.findings.every((f) => Number.isInteger(f?.clusterId));
    const clusters = stamped
      ? clustersFromStampedIds(enriched.findings)
      : clusterFindings(enriched.findings, { headSha: options.headSha }).clusters;
    findings = projectClusterDisposition(enriched.findings, clusters);
    assertNoProjectedForbiddenDefer(findings, clusters);
    // A pending mark from an earlier judgment never survives a new one; the sibling spec-authority verdict re-marks.
    for (const f of findings) delete f.pendingHumanDecision;
    scopeDrift = enriched.scopeDrift;
    if (specAuthorityIdentity !== undefined) {
      // judge-pass validates the spec-authority verdict over the findings read only, so validate the same prefix and re-attach the appended Copilot cluster.
      findings = [...(await applySiblingSpecAuthorityVerdict(findings.slice(0, prefixLength), judgePath, specAuthorityIdentity, judgePlan?.workOrder)), ...findings.slice(prefixLength)];
    }
    // A judge-pass --ledger-out input carries the bridge's coercions, bound by its seal and judgeExecution stamp; an unsealed or unstamped input has neither, so take from it only a rejection the writer can re-derive (an act the pinned slice-linkage rule rejects), and a validated follow-up target. Every other field keeps the re-derived value, and a tail-length mismatch keeps the re-derived findings.
    if (rawFindings.length === findings.length && rawFindings.every((f) => typeof f?.judgeDisposition === "string")) {
      const linkageRejected = findings.map((f) => ({ ...f }));
      rejectClosingRefRemoval(linkageRejected, judgePlan?.workOrder?.sliceLinkageIssues);
      findings = findings.map((f, i) => {
        const raw = rawFindings[i];
        const derivable = f.judgeDisposition === "act" && linkageRejected[i].judgeDisposition === "reject";
        if (raw.judgeDisposition === "reject" && derivable) {
          const { followUpDraft: _draft, followUpIssueNumber: _target, ...rest } = f;
          return { ...rest, judgeDisposition: "reject", ...(raw.judgeReason !== undefined ? { judgeReason: raw.judgeReason } : {}) };
        }
        return raw.judgeDisposition === f.judgeDisposition && f.followUpIssueNumber == null && Number.isInteger(raw.followUpIssueNumber) && raw.followUpIssueNumber > 0 ? { ...f, followUpIssueNumber: raw.followUpIssueNumber } : f;
      });
    }
    // Read after the ledger-out coercions, as judge-pass does: a Copilot act coerced to reject raises no verdict. The raise reads the INPUT severity: a failOpen act promotes a low to medium after the consolidator weighed it.
    copilotActedSeverities = findings.slice(prefixLength).flatMap((f, i) => (f?.judgeDisposition === "act" ? [severityBeforePromotion(pinnedFindings[prefixLength + i], judgeVerdict, f.severity)] : []));
  }
  // An open record lets through only a judged round that still holds work for the fixer (SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT).
  if (specAuthorityIdentity !== undefined && options.gate !== "review" && !(options.judgeVerdict && findings.some(isFixerActItem))) await refuseOpenHumanDecision(options, repoRoot, specAuthorityIdentity.specDigest);
  // `resurfaces` stays only when it names a closed prior round's act item in the same file; every other act item is new.
  if (findings.some((f) => f.resurfaces !== undefined)) {
    const priorFiles = new Map((await listPriorActItems(priorOptions, { repoRoot })).map((item) => [item.fingerprint, item.file]));
    for (const f of findings) {
      // An operator-decided repeat keeps its binding whatever file the rewording cites (GATE-EXEC-OPERATOR-FOCUS).
      if (f.resurfaces !== undefined && !operatorDecided.has(f.resurfaces) &&!(priorFiles.has(f.resurfaces) && priorFiles.get(f.resurfaces) === (resolveFindingFile(f) ?? null))) delete f.resurfaces;
    }
  }
  // One completed rule for the cap count and the ledger stamp, so a repeated judged write is not counted as an extra round.
  const roundCompleted = () => options.gate === "review" || findings.length === 0 || findings.some((f) => f?.judgeDisposition !== undefined);
  roundIdentity.completed = roundCompleted();
  // Past the round cap, a judge defer or reject is recorded as cap-closed (GATE-EXEC-ROUND-CAP).
  if (options.gate === "draft_gate" && findings.some((f) => f.judgeDisposition === "defer" || f.judgeDisposition === "reject")) {
    const { pastCap, round, cap } = await roundCapState();
    if (pastCap) {
      for (const f of findings) {
        const capClosed = capClosedFor(f, { round, cap });
        if (capClosed) f.capClosed = capClosed;
      }
    }
  }
  // The consolidator's own computed verdict (consolidate-fanin.mjs's
  // `overallVerdict`) threads through `--ledger-out`'s wrapper into here — a
  // bare-array input (legacy --findings-file, hand-authored --findings) has
  // no wrapper, so `overallVerdict` stays undefined, but the persisted
  // `verdict` is always the canonical normalized caller verdict either way
  // (GATE-COMMENT-VERDICT-VALUES).

  // Validate --verdict domain up front: the shared normalizeVerdict
  // (scripts/github/_gate-names.mjs) already guards non-strings internally,
  // so this outer typeof check is redundant defense-in-depth, not
  // load-bearing — it ensures a bare-array input never persists a
  // null/undefined/out-of-domain verdict un-normalized.
  const callerVerdict = typeof options.verdict === "string" ? normalizeVerdict(options.verdict) : null;
  // --verdict is optional only when the fan-in ledger supplies the verdict.
  if (options.verdict === undefined ? faninLedger === undefined : !callerVerdict) {
    throw parseError("--verdict must be clean, findings_present, or blocked");
  }
  let normalizedOverallVerdict;
  // Persist the canonical (normalized) verdict on both input paths, in a
  // local rather than mutating `options` (which programmatic callers may
  // reuse across calls).
  let persistedVerdict;
  if (overallVerdict !== undefined) {
    // Same redundant defense-in-depth as above: normalizeVerdict already
    // rejects non-strings.
    const verdict = typeof overallVerdict === "string" ? normalizeVerdict(overallVerdict) : null;
    if (!verdict) {
      throw parseError(
        `--${options.findingsFile ? "findings-file" : "findings"} "${options.findingsFile ?? "<inline>"}" wrapper "overallVerdict" must be one of: clean, findings_present, or blocked (got: ${JSON.stringify(overallVerdict)})`,
      );
    }
    normalizedOverallVerdict = verdict;
    // Fail closed on a caller-passed --verdict that contradicts the
    // consolidator's computed verdict (GATE-COMMENT-VERDICT-VALUES).
    // The comparison accepts the consolidator's severity verdict and, on a judged round with an open
    // act item, the composed findings_present the log persists (below). A --judge-verdict run can still fail
    // earlier: an unreadable, malformed, or incomplete-coverage judge
    // artifact throws its own error before this contradiction check runs.
    const composedVerdict = options.judgeVerdict && normalizedOverallVerdict !== "blocked" && listOpenActItems(findings).length > 0 ? "findings_present" : normalizedOverallVerdict;
    if (callerVerdict !== null && callerVerdict !== normalizedOverallVerdict && callerVerdict !== composedVerdict) {
      throw parseError(
        `--verdict ${JSON.stringify(callerVerdict)} contradicts the wrapper's "overallVerdict" ${JSON.stringify(normalizedOverallVerdict)} (GATE-COMMENT-VERDICT-VALUES; skills/docs/gate-review-comment-contract.md) — the consolidator's computed round verdict (the severity verdict), or on a --judge-verdict run with an open act item the composed ${JSON.stringify(composedVerdict)} the log persists (ADR 0275)`,
      );
    }
  }
  persistedVerdict = callerVerdict ?? normalizedOverallVerdict;
  if (!persistedVerdict) throw parseError("the fan-in ledger carries no overallVerdict; pass --verdict");
  // An acted blocking Copilot body cluster raises a clean verdict, as judge-pass does for its --ledger-out (GATE-EXEC-COPILOT-BODY-TO-JUDGE).
  if (copilotActedSeverities.length > 0) {
    const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
    const blocking = resolveGateConfig(config, gatePolicyKey(options.gate)).blockCleanOnFindingSeverities;
    const severities = copilotActedSeverities;
    persistedVerdict = raiseVerdictForActedCopilotBlock(persistedVerdict, severities, blocking);
    if (normalizedOverallVerdict !== undefined) normalizedOverallVerdict = raiseVerdictForActedCopilotBlock(normalizedOverallVerdict, severities, blocking);
  }
  // After a judge pass an open act item makes the persisted verdict findings_present (ADR 0275); blocked stays blocked.
  if (options.judgeVerdict && persistedVerdict !== "blocked" && listOpenActItems(findings).length > 0) {
    persistedVerdict = "findings_present";
    if (normalizedOverallVerdict !== undefined && normalizedOverallVerdict !== "blocked") normalizedOverallVerdict = "findings_present";
  }
  // Resolve + validate the fan-in ledger's provenance JSON STRING: resolve this
  // round's dispatch groups first (so a claimed `group` is cross-checked
  // against the gate's configured grouping table — see
  // fanoutReviewerPairingError — not just self-attested; a raw-JSON parse
  // failure here is swallowed, the real error resurfaces inside
  // parseProvenanceJson), then run parseProvenanceJson itself.
  const resolveAndValidateProvenance = async (rawProvenanceJson: string) => {
    let resolvedGroups = null;
    let config = null;
    try {
      const rawPerAngle = JSON.parse(rawProvenanceJson)?.perAngle;
      ({ config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) }));
      const configGate = resolveGateAngleCatalogKey(options.gate);
      const anglePool = resolveGateAngleContract(config, configGate).pool ?? [];
      resolvedGroups = resolveFanoutGroups(config, configGate, ledgerAngleNames(rawPerAngle, anglePool), { fullLabel: options.fullLabel === true });
    } catch (err: any) {
      // A config load error is a hard stop; only a malformed provenance is
      // handed to the validator below.
      if (err?.code === "config_load_failed") throw err;
      resolvedGroups = null;
    }
    const fanout = await readContextFanout(options, repoRoot);
    const dispatchUnits = dispatchUnitsFromFanout(fanout, config);
    const unitBound = resolveReviewerUnitBound(fanout?.unitBound);
    return parseProvenanceJson(rawProvenanceJson, resolvedGroups, dispatchUnits, unitBound);
  };
  // The keyed fan-in ledger is the one provenance source (ADR 0184); absent it, the log carries none.
  const provenance = ledgerProvenance !== undefined && ledgerProvenance !== null
    ? await resolveAndValidateProvenance(JSON.stringify(ledgerProvenance))
    : undefined;
  // Write-time fail-closed guard: a fanout_fanin write for a gate that
  // configures mandatory angles must never persist a durable ledger with no
  // provenance from the keyed fan-in ledger, since it would otherwise
  // silently diverge from the posted
  // verdict comment's own provenance. inline_single_agent stays exempt (it
  // legitimately carries no provenance; the ledger still records executionMode),
  // and a gate with no mandatory angles configured has no coverage obligation to
  // prove either way.
  if (executionMode === "fanout_fanin" && provenance === undefined) {
    const gateKey = resolveGateAngleCatalogKey(options.gate);
    const { config } = await loadDevLoopConfigStrict({ repoRoot: resolveRepoRoot(repoRoot) });
    const mandatoryAngles = options.gate === "review" ? [] : resolveGateAngleContract(config, gateKey).mandatoryAngles;
    if (mandatoryAngles.length > 0) {
      throw parseError(
        `Cannot write a fanout_fanin findings log for ${options.gate} (pr ${options.pr}, head ${options.headSha}): gates.${gateKey}.angles configures mandatory angle(s) (${mandatoryAngles.join(", ")}) whose coverage this ledger must prove, but no provenance was supplied by the keyed fan-in ledger ${faninLedgerPath}. Recovery: if the round used another tmp root, rerun this command with --context-tmp-root <that root>. Otherwise, if the emit plan ${emitPlanPath} exists, rerun the consolidate-fanin command of the round with --emit-plan and --ledger-out, then rerun this command. Otherwise run the gate round.`,
      );
    }
  }
  // The keyed plan is always validated when present.
  if (hasEmitPlan) {
    await verifyEmitPlanProvenance(emitPlanPath, provenance, {
      repo: options.repo,
      pr: options.pr,
      gate: options.gate,
      headSha: options.headSha,
    }, { repoRoot, findings: reviewerFindings });
  }
  // Angle-coverage enforcement (fail-closed on missing mandatory angles / foreign
  // angles) only applies when provenance is actually recorded — provenance
  // remains optional and additive (inline_single_agent writes never carry it).
  const angleCoverage = provenance !== undefined
    ? await checkProvenanceAngleCoverage(provenance, options.gate, { repoRoot })
    : { warning: null };
  // The round's own pr-body digest (GATE-EXEC-THREAD-DISPOSITION PR-body act): a later same-head context rebuild cannot rewrite it.
  // An unreadable or ambiguous context records none, and the closer then falls back to the context path.
  const prBodyDigest = await readReviewedBodySha256({ repo: options.repo, pr: options.pr, gate: options.gate, contextTmpRoot: options.contextTmpRoot }, options.headSha, repoRoot).catch(() => null);
  // Derived before retainSameHeadLedger runs, so the prior round is the one this round follows.
  const { roundCause, warnings: roundCauseWarnings } = await resolveRoundCause({ ...priorOptions, roundIdentity: { ...roundIdentity, completed: roundCompleted() }, prBodySha256: prBodyDigest, contextTmpRoot: options.contextTmpRoot }, { repoRoot });
  // An inline round runs no judge, which would otherwise add the fingerprint the operator focus file binds to (GATE-EXEC-OPERATOR-FOCUS).
  if (executionMode === "inline_single_agent") findings = findings.map((f) => ({ ...f, fingerprint: fingerprintFinding(f) }));
  const log: Json = {
    repo: options.repo,
    pr: options.pr,
    gate: options.gate,
    headSha: options.headSha,
    verdict: persistedVerdict,
    roundCause,
    // GATE-EXEC-BODY-ONLY-RERUN: the emit plan's stamp; a stamped ledger with an earlier ledger of its head is no cap round.
    ...(planBodyOnlyRerun ? { bodyOnlyRerun: true } : {}),
    loggedAt: new Date().toISOString(),
    ...(typeof prBodyDigest === "string" && /^[0-9a-f]{64}$/.test(prBodyDigest) ? { prBodySha256: prBodyDigest } : {}),
    // Record the round's real execution mode: a fanout_fanin verdict
    // must never persist a null/absent executionMode. No merge-time reader
    // consumes this field: detect-checkpoint-evidence reads executionMode
    // (including for the unjudged act-list exemption) from the posted verdict
    // COMMENT marker, not the ledger, and the stateless reconciliation path
    // likewise reads the comment. It is recorded for provenance/audit only.
    // Defaults to inline_single_agent (DEFAULT_EXECUTION_MODE) exactly like the
    // write-time provenance guard above, so the two can never disagree.
    executionMode,
    // `completed`: a judged round, a clean round and the standalone review (one write per round) are finished; any other unjudged write is intermediate or aborted.
    roundIdentity: { ...roundIdentity, completed: roundCompleted() },
    findings,
  };
  // `overallVerdict` is optional and additive (absent on a bare-array input);
  // `verdict` above is always the canonical normalized caller value (GATE-COMMENT-VERDICT-VALUES).
  if (normalizedOverallVerdict !== undefined) {
    log.overallVerdict = normalizedOverallVerdict;
  } else if (options.gate !== "review" && executionMode === "inline_single_agent") {
    // An inline round has no consolidator: the caller's verdict is its round verdict. The GATE-EXEC-ROUND-CAP
    // choke point and the poster's derived severity counts need the ledger to carry overallVerdict.
    log.overallVerdict = persistedVerdict;
  }
  // The poster reads the inline reason from the ledger; a fan-out ledger carries none.
  if (executionMode === "inline_single_agent" && options.inlineReason) log.inlineReason = options.inlineReason;
  // Provenance is optional and additive: absent keeps the ledger byte-
  // identical to before; present records fan-out provenance for
  // gates.requireFanoutProvenance enforcement.
  if (provenance !== undefined) {
    log.provenance = provenance;
  }
  // Optional and additive, beside provenance: the head-bound record of the AC/DoD
  // labels this round's reviewers verified. upsert-checkpoint-verdict ticks them.
  if (verifiedItems !== undefined && verifiedItems.length > 0) {
    log.verifiedItems = verifiedItems;
  }
  if (artifactDigests !== undefined) log.artifactDigests = artifactDigests;
  // The earlier items of a round and their status (tolerant: no priorItems content refuses a write). A `review` round keeps all of them.
  // An inline lifecycle-gate round keeps the checked threads with evidence, which the fixed-act close reads; a fan-out round keeps none.
  const priorItems = normalizePriorItems(rawPriorItems).filter((item) => options.gate === "review"
    || (executionMode === "inline_single_agent" && item.status !== "not_checked" && item.evidence));
  if (priorItems.length > 0) log.priorItems = priorItems;
  if (options.gate === "review" && typeof followUpFromHead === "string" && /^[0-9a-f]{7,64}$/i.test(followUpFromHead.trim())) log.followUpFromHead = followUpFromHead.trim().toLowerCase();
  // The judge's scope-drift verdict on the PR as a whole (GATE-EXEC-JUDGE-PHASE); optional
  // and additive.
  if (scopeDrift !== undefined) {
    log.scopeDrift = scopeDrift;
  }
  // AC1 (issue 2008 / ADR 0061): optional --spec-authority stamps the pinned
  // revision identity + checked criteria onto the log via the ONE shared
  // helper. Pure no-op (byte-identical log) when the flag is absent.
  const stampedLog: Json = stampOptionalSpecAuthority(log, specAuthorityIdentity);
  await mkdir(path.dirname(fullPath), { recursive: true });
  const rejudged = options.rejudgeSameRound === true ? await overlayRejudgeOnLiveLedger(fullPath, logPath, options, stampedLog.findings) : null;
  const retainedRound = rejudged ? null : await retainSameHeadLedger(fullPath, logPath, stampedLog.roundIdentity);
  const written = rejudged?.log ?? stampedLog;
  // The rejudge overlay was built from `liveText`: the write refuses inside the lock when a concurrent same-head write changed the live ledger since.
  await writeSealed(fullPath, JSON.stringify(written, null, 2) + "\n", rejudged ? { expectedLive: rejudged.liveText } : undefined);
  return {
    ok: true, path: logPath, log: written,
    ...(retainedRound ? { retainedRound } : {}),
    ...([angleCoverage.warning, ...roundCauseWarnings].some(Boolean) ? { warning: [angleCoverage.warning, ...roundCauseWarnings].filter(Boolean).join("; ") } : {}),
  };
}
// GATE-LEDGER-REJUDGE-SAME-ROUND: an in-place re-judge overlays `remedyKind: "pr_body"` onto the live ledger of this gate and head, matched by fingerprint.
// Every other field of the live ledger is kept as written; any other difference in the input findings refuses.
async function overlayRejudgeOnLiveLedger(fullPath: string, logPath: string, options: LogOptions, findings: Json[]) {
  let live;
  let liveText;
  try {
    liveText = await readSealed(fullPath);
    live = JSON.parse(liveText);
  } catch (err: any) {
    if (err?.code === OUT_OF_BAND_WRITE || !(err?.code === "ENOENT" || err instanceof SyntaxError)) throw err;
  }
  if (options.gate !== "draft_gate") throw parseError("GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round supports only --gate draft_gate (rejudge-gate-unsupported)");
  const sameHead = typeof live?.headSha === "string" && live.headSha.trim().toLowerCase() === options.headSha.trim().toLowerCase();
  if (!sameHead || live.gate !== options.gate || !Array.isArray(live.findings)) throw parseError(`GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round needs a readable live ledger at ${logPath} for this gate and head (rejudge-no-live-ledger)`);
  if (live.roundIdentity?.completed !== true) throw parseError(`GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round needs a completed live round at ${logPath} (rejudge-round-incomplete)`);
  const sorted = (list: Json[]) => list.map((f) => fingerprintFinding(f)).sort();
  if (!isDeepStrictEqual(sorted(live.findings), sorted(findings))) throw parseError(`GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round findings must carry the same fingerprints as the live ledger ${logPath}; a re-judge never adds or drops a finding (rejudge-fingerprint-mismatch)`);
  const pool = [...findings];
  const withoutKind = ({ remedyKind, ...rest }: Json) => rest;
  const merged = live.findings.map((liveFinding: Json) => {
    const fp = fingerprintFinding(liveFinding);
    // The fingerprint is file and summary only: pair a duplicate by its other fields so the result does not depend on input order (the first same-fingerprint entry names the field change when none matches).
    const sameFp = (f: Json) => fingerprintFinding(f) === fp;
    let at = pool.findIndex((f) => sameFp(f) && isDeepStrictEqual(withoutKind(f), withoutKind(liveFinding)));
    if (at < 0) at = pool.findIndex(sameFp);
    const input = pool.splice(at, 1)[0];
    const { remedyKind: liveKind, ...liveRest } = liveFinding;
    const { remedyKind: inputKind, ...inputRest } = input;
    for (const field of new Set([...Object.keys(liveRest), ...Object.keys(inputRest)])) {
      if (!isDeepStrictEqual(liveRest[field], inputRest[field])) throw parseError(`GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round may change only remedyKind; ${field} differs for finding ${fp} (rejudge-field-changed)`);
    }
    if (inputKind === liveKind) return liveFinding;
    if (inputKind !== "pr_body" || liveKind !== undefined || liveFinding.judgeDisposition !== "act") throw parseError(`GATE-LEDGER-REJUDGE-SAME-ROUND: --rejudge-same-round may only add remedyKind pr_body to an act finding; finding ${fp} differs (rejudge-field-changed)`);
    return { ...liveFinding, remedyKind: "pr_body" };
  });
  return { log: { ...live, findings: merged }, liveText };
}
// A second write at the same head must not destroy a finished round: every existing live ledger (and its seal) except an in-round rewrite (at least one finding, none judged) is copied
// to the next free `<gate>-<sha>.round-<n>.json` sibling before the rewrite. Returns the retained path, or null when there was no live ledger or it is an in-round rewrite.
// A tampered live ledger refuses with OUT_OF_BAND_WRITE before anything is retained.
// ponytail: retention runs outside the write lock; the exclusive copy makes a round-number collision fail instead of overwriting, but concurrent same-head writers are otherwise unsupported (move retention under the ledger lock if they ever are).
async function retainSameHeadLedger(fullPath: string, logPath: string, roundIdentity: RoundIdentity) {
  if (!(await access(fullPath).then(() => true, () => false))) return null;
  let live;
  try {
    live = JSON.parse(await readSealed(fullPath));
  } catch (err: any) { if (err?.code === OUT_OF_BAND_WRITE) throw err; }
  // An in-round rewrite (at least one finding, none judged) is replaced, not retained; a finished round, including a clean one with no findings, is retained.
  if (live && isInRoundRewrite(live, roundIdentity)) return null;
  // An unjudged write of a round whose live ledger is already completed would retain the finished round and count it twice: refuse.
  const same = (a: unknown, b: unknown) => typeof a === "string" && a === b;
  if (live?.roundIdentity?.completed === true && roundIdentity.completed !== true && (same(live.roundIdentity.roundId, roundIdentity.roundId) || same(live.roundIdentity.judgeExecution, roundIdentity.judgeExecution))) {
    throw parseError(`the live ledger ${logPath} is already a completed write of this round; an unjudged write of the same round is refused (completed-round-unjudged-rewrite)`);
  }
  const retained = await nextRetainedPath(fullPath);
  await claimRetainedRound(fullPath, retained);
  return logPath.replace(/\.json$/, `.${/round-\d+\.json$/.exec(retained)![0]}`); // cast: a retained path ends in `round-<n>.json`.
}
async function main() {
  let options: LogOptions;
  try {
    options = parseWriteGateFindingsLogCliArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const outputError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent }) ?? preflightJqFilter(options.jq);
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  try {
    const result = await writeGateFindingsLog(options);
    // rejectForeignAngles: false is WARNING mode, not silence — surface the
    // angle-coverage warning on stderr too (the JSON result carries it as
    // `warning`). Suppressed under --silent.
    if (result.warning && !options.silent) {
      process.stderr.write(`WARNING: ${result.warning}\n`);
    }
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields });
  } catch (error: any) {
    process.stderr.write(`${error?.refusalPayload ? JSON.stringify(error.refusalPayload) : formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseWriteGateFindingsLogCliArgs(process.argv.slice(2)).help);
  await main();
}
