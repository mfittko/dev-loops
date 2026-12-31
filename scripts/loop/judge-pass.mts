#!/usr/bin/env node
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import {
  GATE_CONFIG_KEY,
  applyJudgeDispositions,
  isFixerActItem,
  isOpenActItem,
  assertNoProjectedForbiddenDefer,
  normalizeSeverity,
  validateJudgeVerdict,
} from "@dev-loops/core/loop/gate-fanin";
import {
  assertCleanImpliesNoBlockingAct,
  clusterFindings,
  clustersFromStampedIds,
  dedupeActListByCluster,
  projectClusterDisposition,
} from "@dev-loops/core/loop/finding-cluster";
import { ConfigLoadFailedError, configLoadFailure, loadDevLoopConfig, resolveGateConfig, resolveTrackerProvider } from "@dev-loops/core/config";
import {
  HUMAN_DECISION_RECOVERY,
  SPEC_AUTHORITY_OUTCOMES,
  buildRevisionIdentity,
  markPendingHumanDecisions,
  rejectFindingConflicts,
  resolveAffectedCriteria,
  resolveCriterionInvalidation,
  specCriterionIds,
  PR_SCOPE_SPEC_KIND,
  stampSpecAuthorityIdentity,
  validateSpecAuthorityVerdict,
} from "@dev-loops/core/loop/spec-authority";
import { commentDeferredFindings } from "../github/_review-writes.mts";
import { fingerprintFinding } from "../github/_gate-finding-text.mts";
import { resolveDraftRoundCap } from "../github/_gate-round-cap.mts";
import { GATE_NAMES } from "../github/_gate-names.mts";
import { buildGateEmitPlanPath, buildHumanDecisionPath } from "../github/_gate-artifact-paths.mts";
import { OUT_OF_BAND_WRITE, readSealed, writeSealed } from "../github/_gate-artifact-seal.mts";
import { resolveFindingsInput } from "../github/_findings-input.mts";
import { raiseVerdictForActedCopilotBlock, severityBeforePromotion, withPinnedJudgeClusters, withoutCopilotBodyDecision } from "../github/_copilot-body-disposition.mts";
import { codeTreeSkewNote, materializationHash, verifyPulledResult, workOrderDigest } from "../github/_work-order-protocol.mts";
import { ANY_SCOPE, findRetirementAfter } from "@dev-loops/core/loop/gate-round-retirement";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { realpathNearestExisting } from "@dev-loops/core/loop/worktree-guard";
import { rejectClosingRefRemoval } from "./_slice-linkage.mts";
import { requireTokenValue, shellQuote } from "../_cli-primitives.mts";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { locateJudgeUnit, renderWorkOrder } from "./emit-judge-work-order.mts";
import { resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot, toolchainRootMismatch } from "./_repo-root-resolver.mts";
import {
  JQ_OUTPUT_PARSE_OPTIONS,
  JQ_OUTPUT_USAGE,
  emitResult,
  matchJqOutputToken,
  preflightFieldsSpec,
  preflightJqFilter,
} from "../lib/jq-output.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";

const USAGE = `Usage: judge-pass.mjs --repo <owner/name> --pr <number> --gate <draft_gate|pre_approval_gate|review> --head-sha <sha> --findings-file <path> --judge-verdict <path> --judge-plan <path> [--out <act-list-path>] [--ledger-out <path>] [--repo-root <path>] [--tmp-root <path>] [--context-tmp-root <path>]

Bridge the judge pass between gate fan-in (Phase 3) and the fixer pass (Phase 4).
Reads the judge agent's verdict artifact, enforces current-head freshness, applies
the judge's relevance dispositions (act/defer/reject) to the consolidated ledger,
and emits the fixer's ACT list — the findings the judge marked 'act' that the fix
pass executes (#1658).

Inputs:
  --findings-file <path>       The consolidated flat ledger from consolidate-fanin
                               --ledger-out ({ overallVerdict, findings } wrapper,
                               or a bare findings array). Same unwrap semantics as
                               write-gate-findings-log --findings-file.
  --judge-verdict <path>       The judge agent's verdict artifact (JSON) at the
                               work order's per-round outputRef
                               tmp/gate-judge/.../<gate>-<headSha>/<roundId>/judge-verdict.json.
                               Validated by validateJudgeVerdict and must be
                               current-head (headSha == --head-sha) or the pass
                               FAILS CLOSED — a stale verdict must not feed the
                               fixer's act list.
  --judge-plan <path>          The judge-emit-plan.json that emit-judge-work-order.mjs
                               wrote for this dispatch (ADR 0106). The pass FAILS
                               CLOSED unless the plan names this repo/PR/gate/head,
                               its round is not retired, --judge-verdict and
                               --spec-authority-verdict are the plan's outputRefs,
                               a matching judge pull receipt exists under the main
                               checkout, both verdict artifacts were written after
                               that pull, the plan reproduces the pulled work order
                               and is still the newest emission in every checkout,
                               and --findings-file is the ledger the work order pinned. The pinned spec and content digests are
                               compared only when --spec-file is passed; without it
                               the pass checks no spec pin.
  --head-sha <sha>             The round's current head. The verdict's headSha must
                               equal this (trim+lowercase compare) or the pass fails
                               closed.
  --repo <owner/name>          Echoed onto the result (owner/name format checked).
  --pr <number>                Echoed onto the result.
  --gate <name>                Echoed onto the result (draft_gate|pre_approval_gate|review).
                               With review: no deferral comment is posted, --out is
                               refused (the review gate never feeds a fixer), and a
                               pr_scope --spec-file is accepted (lifecycle gates refuse it).
  --out <path>                 Write the fixer's ACT list (enriched findings with
                               judgeDisposition === "act", never an evidence-only
                               remedy or a finding marked pendingHumanDecision;
                               counts.act and actCount exclude those too) to this path as JSON.
  --ledger-out <path>          Write the enriched { overallVerdict, overallVerdictBasis, findings, scopeDrift, judgeExecution }
                               to this path as JSON, with a sha256 seal at <path>.seal; judgeExecution is the judge
                               verdict's execution directory id (null outside one); overallVerdictBasis is
                               "severity" (the severity verdict, before composition with the judge act list (ADR 0089)); the stdout result
                               carries overridden ({ index, judged, applied, reason })
                               when a judge act or defer cluster was changed by a later step, and questions
                               ([{ fingerprint, summary }] for each question finding the round
                               disposes defer; omitted when none), so the durable disposition ledger
                               carries what the judge consciously marked act/defer/reject.
                               Every disposed finding also carries a \`fingerprint\`; a
                               \`defer\` finding additionally carries \`followUpIssueNumber\`
                               — the deferral comment target's number: the PR's linked
                               spec issue when tracker.provider is github and the PR has
                               exactly one closing reference (with no closing reference, a lone
                               \`Refs #N [slice: <id>]\` line names issue N), otherwise the PR itself.
                               The round's defers go as ONE batched comment on a linked
                               spec issue target only; a PR target posts no comment and
                               followUpIssueNumber records the PR number (a folded defer
                               is recorded by its Details marker in the Deferred group, a
                               finding without a thread by its visible body entry and marker, a
                               stamped thread by its thread marker plus resolving reply). This tool never
                               creates an issue. A re-run does not append a fingerprint
                               the target already lists. A target that came from the
                               closing relationship is released after its comment when a
                               Non-goals reopen line in the PR body names it (a non-last
                               slice): the PR body stops closing it (ADR 3892). A last
                               slice keeps its closing reference (ADR 4122; merge-pr records
                               the findings on the release issue). The result carries
                               closingRelationship { issue, released, reason, recovery }.
  --tmp-root <path>            Ledger root for the round count and prior-round reads; pass the
                               ledger writer's --tmp-root. A draft_gate or pre_approval_gate
                               round with a spec_cannot_decide finding writes gate-human-decisions/<repo slug>/pr-<n>/<gate>-<head>.json
                               under this root. Default: the main checkout's tmp/.
  --context-tmp-root <path>    Root of the round's gate-context bundle and keyed emit plan; pass the
                               ledger writer's --context-tmp-root. Default: tmp/.
  --repo-root <path>           Root used to resolve relative --findings-file /
                               --judge-verdict / --out / --ledger-out paths
                               (default: process.cwd()).

Immutable spec-authority enforcement (opt-in; enabled by --spec-file):
  --spec-file <path>           JSON structured spec { acceptanceCriteria,
                               definitionOfDone, nonGoals } (arrays of strings) —
                               the canonical tracker AC/DoD/Non-goals. When
                               supplied, the judge must additionally provide a
                               whole-spec authority verdict (--spec-authority-verdict)
                               that pins the run's specDigest, head, and content
                               digest and disposes every finding with one of the
                               four named outcomes. specDigest is computed here
                               from the normalized spec, independently of the head.
  --content-digest <digest>    The reviewed content identity ("sha256:<hex>").
                               Required with --spec-file. Distinct from --head-sha.
  --spec-authority-verdict <p> The judge's whole-spec authority verdict artifact.
                               Required with --spec-file. Validated against the
                               computed specDigest, --head-sha, --content-digest,
                               and the finding count. A spec_cannot_decide finding
                               stays an open act item marked pendingHumanDecision,
                               left out of --out and the act counts; the pass exits 0
                               with specAuthority.humanDecisionRequired true. When
                               no decidable open act cluster remains, the pass FAILS CLOSED
                               (exit 1) with humanDecisionRequired and an operator
                               recovery, and writes no --out or --ledger-out, so the loop
                               stops at the human-spec-decision state. A finding_conflicts
                               outcome removes that finding from the act list (it
                               cannot authorize a fix) even if its relevance
                               disposition was 'act'.
  --prior-approvals <path>     Prior clean round's --approvals-out record. When
                               supplied, resolveCriterionInvalidation stales the
                               approvals a changed revision invalidates (a new
                               specDigest stales all; a fixer push stales affected
                               criteria, carrying unaffected ones only with proof).
                               Requires --spec-file.
  --carry-forward-proof <path> JSON map criterionId -> { specTextUnchanged,
                               coveredSurfaceUnchanged }; an unaffected criterion
                               carries forward only when both are true. Requires
                               --spec-file (used with --prior-approvals).
  --changed-paths <path>       JSON string array of repo-relative paths a fixer
                               push changed. Given together with --coverage-map,
                               resolveAffectedCriteria (#2000 AC7; issue 2008 AC2) computes which
                               criteria the push actually affects, narrowing the
                               all-stale fallback. Requires --spec-file and
                               --prior-approvals (only meaningful during
                               invalidation).
  --coverage-map <path>        JSON object mapping criterionId -> glob pattern
                               array (the declared coverage for that criterion).
                               Required together with --changed-paths. When the
                               producer is UNCERTAIN (a changed path matches no
                               criterion's coverage), affectedCriteria falls back
                               to the full prior-approved set (fail closed).
  --approvals-out <path>       Persist the durable, re-entry-safe approval record
                               (revision identities + approved criteria +
                               invalidation result + humanDecision +
                               authorizedRemediations + criterionCoverage when
                               supplied). Requires --spec-file.

${JQ_OUTPUT_USAGE}

Exit codes:
  0   Success
  1   Fail closed (config load failure, stale verdict head, malformed verdict, out-of-range disposition, etc.)
  2   Invalid --jq filter
  3   Comment trust config refused (stderr JSON with a state field)
`.trim();

const GATES = GATE_NAMES;

const parseError = buildParseError(USAGE);

/** Parsed JSON: findings, verdicts and records read from disk. */
type Json = any;
type StringFlag = "repo" | "pr" | "gate" | "headSha" | "findingsFile" | "judgeVerdict" | "judgePlan" | "out" | "ledgerOut" | "contextTmpRoot" | "tmpRoot" | "repoRoot" | "specFile" | "contentDigest" | "specAuthorityVerdict" | "priorApprovals" | "approvalsOut" | "carryForwardProof" | "changedPaths" | "coverageMap";
type JudgePassOptions = { [K in StringFlag]?: string } & { help?: boolean; silent?: boolean; jq?: string; fields?: string; args?: string[] };
/** Options that validateCliArgs accepted. */
type ValidatedOptions = JudgePassOptions & { repo: string; pr: string; gate: string; headSha: string; findingsFile: string; judgeVerdict: string };

const STRING_FLAG_KEYS: Record<string, StringFlag> = {
  repo: "repo",
  pr: "pr",
  gate: "gate",
  "head-sha": "headSha",
  "findings-file": "findingsFile",
  "judge-verdict": "judgeVerdict",
  "judge-plan": "judgePlan",
  out: "out",
  "ledger-out": "ledgerOut",
  "context-tmp-root": "contextTmpRoot",
  "tmp-root": "tmpRoot",
  "repo-root": "repoRoot",
  "spec-file": "specFile",
  "content-digest": "contentDigest",
  "spec-authority-verdict": "specAuthorityVerdict",
  "prior-approvals": "priorApprovals",
  "approvals-out": "approvalsOut",
  "carry-forward-proof": "carryForwardProof",
  "changed-paths": "changedPaths",
  "coverage-map": "coverageMap",
};

export function parseJudgePassCliArgs(argv: readonly string[]) {
  const options: JudgePassOptions = {
    repo: undefined,
    pr: undefined,
    gate: undefined,
    headSha: undefined,
    findingsFile: undefined,
    judgeVerdict: undefined,
    judgePlan: undefined,
    out: undefined,
    ledgerOut: undefined,
    repoRoot: undefined,
    specFile: undefined,
    contentDigest: undefined,
    specAuthorityVerdict: undefined,
    priorApprovals: undefined,
    approvalsOut: undefined,
    carryForwardProof: undefined,
    changedPaths: undefined,
    coverageMap: undefined,
    jq: undefined,
    silent: false,
    args: [...argv],
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      repo: { type: "string" },
      pr: { type: "string" },
      gate: { type: "string" },
      "head-sha": { type: "string" },
      "findings-file": { type: "string" },
      "judge-verdict": { type: "string" },
      "judge-plan": { type: "string" },
      out: { type: "string" },
      "ledger-out": { type: "string" },
      "repo-root": { type: "string" },
      "tmp-root": { type: "string" },
      "context-tmp-root": { type: "string" },
      "spec-file": { type: "string" },
      "content-digest": { type: "string" },
      "spec-authority-verdict": { type: "string" },
      "prior-approvals": { type: "string" },
      "approvals-out": { type: "string" },
      "carry-forward-proof": { type: "string" },
      "changed-paths": { type: "string" },
      "coverage-map": { type: "string" },
      help: { type: "boolean", short: "h" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw unknownArgumentError(token.value, parseError, { help: true });
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") {
      options.help = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    const key = STRING_FLAG_KEYS[token.name];
    if (key === undefined) throw unknownArgumentError(token.rawName, parseError, { help: true });
    options[key] = requireTokenValue(token, parseError);
  }
  // --help wins over the required-argument check.
  // A help result is read for `help` only.
  return (options.help ? options : validateCliArgs(options)) as ValidatedOptions;
}

function requireValue(value: unknown, flag: string, parseErr: typeof parseError) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw parseErr(`${flag} requires a non-empty value`);
  }
  return value.trim();
}

export function validateCliArgs(options: JudgePassOptions) {
  const missing = [];
  for (const key of ["repo", "pr", "gate", "headSha", "findingsFile", "judgeVerdict"] as const) {
    if (options[key] === undefined) missing.push(`--${key.replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)}`);
  }
  if (missing.length > 0) {
    throw parseError(`Missing required arguments: ${missing.join(", ")}`);
  }
  try {
    parseRepoSlug(requireValue(options.repo, "--repo", parseError));
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  if (!/^\d+$/.test(String(options.pr).trim())) {
    throw parseError("--pr must be a positive integer");
  }
  const gate = String(options.gate).trim().toLowerCase();
  if (!GATES.includes(gate)) {
    throw parseError(`--gate must be one of: ${GATES.join(", ")}`);
  }
  options.gate = gate;
  const sha = requireValue(options.headSha, "--head-sha", parseError);
  if (!/^[0-9a-fA-F]{7,64}$/.test(sha)) {
    throw parseError("--head-sha must be a 7-64 char hex SHA");
  }
  options.headSha = sha;
  if (gate === "review" && options.out !== undefined) {
    throw parseError("--out is not accepted with --gate review: the review gate never feeds a fixer, so no act list is written");
  }
  options.findingsFile = requireValue(options.findingsFile, "--findings-file", parseError);
  options.judgeVerdict = requireValue(options.judgeVerdict, "--judge-verdict", parseError);
  // --judge-plan is enforced by judgePassCli (verifyJudgeDelivery), so an omitted flag still fails closed.
  if (options.judgePlan !== undefined) options.judgePlan = requireValue(options.judgePlan, "--judge-plan", parseError);
  // Every configured path flag must be pairwise distinct: no output may overwrite
  // an input or another output (--out would replace the sealed --ledger-out file).
  // Spec-authority enforcement is opt-in via --spec-file, but once opted in the
  // content-digest identity and the whole-spec verdict are BOTH mandatory — a
  // half-configured authority gate must fail closed, not silently skip.
  if (options.specFile !== undefined) {
    for (const [key, flag] of [["contentDigest", "--content-digest"], ["specAuthorityVerdict", "--spec-authority-verdict"]] as const) {
      if (options[key] === undefined) {
        throw parseError(`${flag} is required when --spec-file is supplied (spec-authority enforcement)`);
      }
    }
    // --carry-forward-proof only takes effect inside the --prior-approvals
    // invalidation path; accepting it without --prior-approvals would silently
    // ignore it (a half-configured re-entry run that appears to supply proof but
    // does not apply it). Fail closed.
    if (options.carryForwardProof !== undefined && options.priorApprovals === undefined) {
      throw parseError("--carry-forward-proof requires --prior-approvals (it is only applied during criterion invalidation)");
    }
    // ADR 0061 AC7: --changed-paths and --coverage-map are the
    // affected-criteria producer's inputs. Both required together —
    // one without the other would silently drop the producer with no
    // diagnostic — and, like --carry-forward-proof, only meaningful inside
    // the --prior-approvals invalidation path.
    if ((options.changedPaths !== undefined) !== (options.coverageMap !== undefined)) {
      throw parseError("--changed-paths and --coverage-map must be supplied together (affected-criteria producer, #2000 AC7 / issue 2008 AC2)");
    }
    if (options.changedPaths !== undefined && options.priorApprovals === undefined) {
      throw parseError("--changed-paths and --coverage-map require --prior-approvals (they are only applied during criterion invalidation)");
    }
  } else {
    // The spec-authority flags only make sense under an active gate (--spec-file).
    // Guard BOTH directions: supplying --content-digest/--spec-authority-verdict
    // (or the invalidation/persistence flags) WITHOUT --spec-file must fail
    // closed, never silently drop the authority verdict (enforceSpecAuthority
    // early-returns null when --spec-file is absent).
    for (const [key, flag] of [
      ["contentDigest", "--content-digest"],
      ["specAuthorityVerdict", "--spec-authority-verdict"],
      ["priorApprovals", "--prior-approvals"],
      ["approvalsOut", "--approvals-out"],
      ["carryForwardProof", "--carry-forward-proof"],
      ["changedPaths", "--changed-paths"],
      ["coverageMap", "--coverage-map"],
    ] as const) {
      if (options[key] !== undefined) {
        throw parseError(`${flag} requires --spec-file (spec-authority enforcement)`);
      }
    }
  }
  const pathFlags = (["findingsFile", "judgeVerdict", "judgePlan", "out", "ledgerOut", "specFile", "specAuthorityVerdict", "priorApprovals", "approvalsOut", "carryForwardProof", "changedPaths", "coverageMap"] as const).filter(
    (k) => options[k] !== undefined,
  );
  // pathFlags holds only the set flags.
  const resolved = (k: StringFlag) => realpathNearestExisting(path.resolve(options.repoRoot ?? "", options[k]!));
  for (let i = 0; i < pathFlags.length; i += 1) {
    for (let j = i + 1; j < pathFlags.length; j += 1) {
      if (resolved(pathFlags[i]) === resolved(pathFlags[j])) {
        const flag = (k: string) => `--${k.replace(/[A-Z]/g, (c: string) => `-${c.toLowerCase()}`)}`;
        throw parseError(`${flag(pathFlags[i])} and ${flag(pathFlags[j])} must be different paths`);
      }
    }
  }
  // The missing-argument and value checks above cover each required field.
  return options as ValidatedOptions;
}

// Issue 3723: each question the round newly disposes defer is an operator decision in the coordinator hand-back; it blocks nothing.
export function questionsForHandback(enriched: Json[]) {
  return [...new Map(enriched
    .filter((f) => f.judgeDisposition === "defer" && normalizeSeverity(f.severity) === "question")
    .map((f) => [f.fingerprint ?? fingerprintFinding(f), { fingerprint: f.fingerprint ?? fingerprintFinding(f), summary: String(f.summary ?? "").trim() }])).values()];
}

/**
 * Apply a valid, current-head judge verdict to a consolidated findings ledger and
 * derive the fixer's ACT list. Pure + fail-closed:
 *   - validates the verdict shape (`validateJudgeVerdict`)
 *   - enforces current-head freshness: verdict.headSha must equal `headSha`
 *     (trim+lowercase) or the pass fails closed — a stale verdict staged from an
 *     earlier head must never feed the fixer's act list
 *   - applies the judge's relevance dispositions via `applyJudgeDispositions`
 *     (fail-closed on an out-of-range index and on undisposed findings)
 *
 * The fix pass consumes ONLY the returned `act` list (`GATE-EXEC-JUDGE-AUTHORITY-SPLIT`);
 * the returned `enriched` ledger carries `judgeDisposition` / `judgeRationale` /
 * `judgeCriterion` / `followUpDraft` so the durable ledger and posted findings comment
 * show what was consciously not acted on and why.
 *
 * @param {Array<object>} findings — the flat consolidated findings array (already unwrapped)
 * @param {object} judgeVerdict — the judge agent's verdict artifact (JSON object)
 * @param {string} headSha — the round's current head (the verdict must be current-head)
 * @param {{ pastCap?: boolean, round?: number }} [options] — `pastCap` receives the `lowFixCapped` state from `resolveDraftRoundCap`; it only stops the low-defer floor (reject from round 2, ADR 0339) and rejects an all-nit act
 * @returns {{ enriched: Array<object>, act: Array<object>, scopeDrift: object,
 *             counts: { act: number, defer: number, reject: number } (act excludes evidence-only remedies), headSha: string }}
 */
export function runJudgePass(findings: Json[], judgeVerdict: Json, headSha: string, { pastCap = false, round = 0, operatorDeferred, operatorRejected }: { pastCap?: boolean; round?: number; operatorDeferred?: string[]; operatorRejected?: string[] } = {}) {
  const validated = validateJudgeVerdict(judgeVerdict);
  const verdictHead = validated.headSha.trim().toLowerCase();
  const currentHead = String(headSha).trim().toLowerCase();
  if (verdictHead !== currentHead) {
    throw new Error(
      `judge verdict headSha ${JSON.stringify(validated.headSha)} does not match current head ${JSON.stringify(headSha)} — refuse a stale verdict; re-run the judge at the current head`
    );
  }
  // applyJudgeDispositions fails closed on both an out-of-range index and an
  // undisposed finding (the coverage check lives in that shared pure seam),
  // so runJudgePass inherits fail-closed coverage without restating it here.
  const applied = applyJudgeDispositions(findings, judgeVerdict, { pastCap, round, operatorDeferred, operatorRejected });
  // Cluster duplicate root-cause findings, then project the representative
  // member's judge disposition onto every other member — one judge decision
  // per root cause, not one per reviewer that happened to report it.
  // `counts`/`act` below are derived from the PROJECTED array, so a duplicate
  // a judge only actually disposed once (via its representative) is never
  // left undisposed on a sibling member.
  //
  // When consolidate-fanin.mjs already stamped every finding with a
  // `clusterId` (the LOSSLESS identity it computed on pre-truncation finding
  // text), consume that stamp via clustersFromStampedIds rather than
  // re-running clusterFindings here: `applied.findings`' `recommendation`/
  // `file` text was TRUNCATED by the ledger pipeline after that lossless
  // clustering ran, and re-deriving the key from truncated text can merge
  // two distinct remediations that only share a long truncated prefix —
  // silently discarding the lossless grouping. Fall back to clusterFindings
  // only for legacy/unstamped input (a ledger written before consolidate-fanin
  // stamped clusterId, or a findings array assembled by a caller that never
  // stamped it).
  const everyFindingStamped = applied.findings.every((f) => Number.isInteger(f?.clusterId));
  const clusters = everyFindingStamped
    ? clustersFromStampedIds(applied.findings)
    : clusterFindings(applied.findings, { headSha: validated.headSha }).clusters;
  const enriched = projectClusterDisposition(applied.findings, clusters);
  // The never-deferred rule also holds after projection: a defer on one member must not reach a high or an all-nit cluster.
  assertNoProjectedForbiddenDefer(enriched, clusters);
  return {
    enriched,
    act: enriched.filter((f) => f.judgeDisposition === "act"),
    scopeDrift: applied.scopeDrift,
    counts: countByDisposition(enriched),
    headSha: validated.headSha,
    clusters,
  };
}

/**
 * Tally judge dispositions (act/defer/reject) over an enriched findings list.
 * The ONE counting rule shared by runJudgePass and the spec-authority act-list
 * recount, so the two cannot drift.
 * @param {Array<{judgeDisposition?: string}>} enriched
 * @returns {{ act: number, defer: number, reject: number }} act excludes evidence-only remedies and pending human decisions
 */
function countByDisposition(enriched: Json[]) {
  const counts = { act: 0, defer: 0, reject: 0 };
  for (const f of enriched) {
    if (isFixerActItem(f)) counts.act += 1;
    else if (f.judgeDisposition === "defer") counts.defer += 1;
    else if (f.judgeDisposition === "reject") counts.reject += 1;
  }
  return counts;
}

async function resolvePayload(options: ValidatedOptions, repoRoot: string) {
  const findingsInput = await resolveFindingsInput(
    { findingsFile: path.resolve(repoRoot, options.findingsFile) },
    { parseError, validate: validateFindingsArray },
  );
  return { findings: findingsInput.findings, overallVerdict: findingsInput.overallVerdict };
}

function validateFindingsArray(parsed: unknown, flagLabel: string) {
  if (!Array.isArray(parsed)) {
    throw parseError(`${flagLabel} must resolve to a findings array`);
  }
  return parsed.map((f, i) => {
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      throw parseError(`${flagLabel}[${i}] must be a finding object`);
    }
    return f;
  });
}

/**
 * Attach a stable per-finding `fingerprint` to every judge-disposed finding
 * (act/defer/reject — the one-line reject audit entry keys on it too), then
 * post every `defer` disposition as ONE batched comment on the linked spec
 * issue target. A PR target posts no comment (a folded defer is recorded by
 * its Details marker, a finding without a thread by its visible body entry and
 * marker, a stamped thread by its thread marker plus resolving reply).
 * Never creates an issue. Mutates `enriched` in place (each element
 * already the judge-pass's own fresh copy from `applyJudgeDispositions`). A
 * re-run does not append a fingerprint the target already lists.
 */
async function applyDeferralComment(enriched: Json[], { repo, pr, trackerProvider, operatorDeferred = [] }: { repo: string; pr: number; trackerProvider?: string | null; operatorDeferred?: string[] }, deps: Parameters<typeof commentDeferredFindings>[1]) {
  for (const f of enriched) {
    f.fingerprint = fingerprintFinding(f);
  }
  // A nit member of a deferred mixed cluster is never filed (matches selectFoldedFileableEntries).
  const deferred = enriched.filter((f) => f.judgeDisposition === "defer" && normalizeSeverity(f.severity) !== "nit");
  if (deferred.length === 0) return;
  const seen = new Set();
  const entries = deferred.map((f) => ({
    // An inherited operator defer lists the decided fingerprint, so a target that already holds it adds no second entry.
    fingerprint: typeof f.resurfaces === "string" && operatorDeferred.includes(f.resurfaces) ? f.resurfaces : f.fingerprint,
    severity: f.severity,
    angle: f.angle,
    summary: f.summary,
  })).filter((entry) => !seen.has(entry.fingerprint) && seen.add(entry.fingerprint));
  const { issueNumber, closingRelationship } = await commentDeferredFindings({ repo, pr, entries, trackerProvider }, deps);
  for (const f of deferred) f.followUpIssueNumber = issueNumber;
  return closingRelationship;
}

/**
 * Read + parse a JSON artifact from disk, failing closed with an actionable
 * message. Shared by the spec-file and spec-authority-verdict loads.
 */
async function readJsonArtifact(artifactPath: string, label: string, parseErr: typeof parseError) {
  let raw;
  try {
    raw = await readSealed(artifactPath);
  } catch (error: any) {
    if (error?.code === OUT_OF_BAND_WRITE) throw error;
    throw parseErr(`Cannot read ${label} "${artifactPath}": ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw parseErr(`${label} "${artifactPath}" must contain valid JSON`);
  }
}

/**
 * Enforce the immutable spec-authority gate when --spec-file is supplied.
 *
 * Derives the two revision identities on the LIVE path via buildRevisionIdentity
 * (so SPEC-AUTHORITY-REVISION-IDENTITIES' collision/derivation checks actually
 * run for a real gate, not only in unit tests): specDigest from the normalized
 * spec, plus the reviewed headSha + contentDigest. Then validates the judge's
 * whole-spec authority verdict against those identities, the finding count, and
 * the complete criterion set.
 *
 * Returns the resolved outcomes so the caller can ENFORCE them on the fixer act
 * list (a finding_conflicts finding is dropped — it cannot authorize a fix, and a
 * spec_cannot_decide finding is held back as a pending human decision). When
 * --prior-approvals is supplied, computes resolveCriterionInvalidation against
 * the prior clean round's approval record so a changed revision stales the
 * right approvals (a new specDigest stales all; a fixer push stales affected
 * criteria, carrying an unaffected one forward only with positive proof). The
 * new approval record is persisted durably to --approvals-out for re-entry.
 *
 * @returns {{ specDigest: string, headSha: string, contentDigest: string,
 *   outcomeCounts: Record<string, number>, humanDecisionRequired: boolean,
 *   humanDecisionIndices: number[], findingConflictIndices: number[],
 *   approvedCriteria: string[], invalidation: object|null } | null}
 */
async function enforceSpecAuthority(options: ValidatedOptions, findings: Json[], resolvedRoot: string, order: Json) {
  if (options.specFile === undefined) return null;
  const spec = await readJsonArtifact(path.resolve(resolvedRoot, options.specFile), "--spec-file", parseError);
  if (spec?.specKind === PR_SCOPE_SPEC_KIND && options.gate !== "review") {
    throw parseError(`--spec-file has specKind "${PR_SCOPE_SPEC_KIND}", which only the review gate accepts; ${options.gate} requires a formal spec with acceptance criteria`);
  }
  let identity;
  let criterionIds;
  try {
    // buildRevisionIdentity computes specDigest from the normalized spec AND
    // enforces the distinct-identity / not-derived-from-headSha invariants on
    // this live call, not only in the unit test.
    identity = buildRevisionIdentity({
      spec,
      headSha: options.headSha,
      // validateCliArgs required --content-digest with --spec-file.
      contentDigest: options.contentDigest!,
    });
    criterionIds = specCriterionIds(spec);
  } catch (error) {
    throw parseError(`--spec-file / revision identities invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { specDigest, headSha, contentDigest } = identity;
  const verdict = await readJsonArtifact(
    path.resolve(resolvedRoot, options.specAuthorityVerdict!), // required with --spec-file
    "--spec-authority-verdict",
    parseError,
  );
  let validated;
  try {
    validated = validateSpecAuthorityVerdict(withoutCopilotBodyDecision(verdict, order), { findingsCount: findings.length, criterionIds, clusterIds: findings.map((f) => f?.clusterId) });
  } catch (error: any) {
    const code = error?.code;
    throw Object.assign(new Error(`spec-authority verdict failed validation${code ? ` [${code}]` : ""}: ${error instanceof Error ? error.message : String(error)}`), code ? { code } : {});
  }
  if (validated.specDigest !== specDigest) {
    throw new Error(
      `spec-authority verdict.specDigest ${JSON.stringify(validated.specDigest)} does not match the current spec digest ${JSON.stringify(specDigest)} — re-judge against the current spec (fail closed). Recovery: re-run the round from gate-coordinator role template step 3 at this head; after a spec-decision stop, step 3 reports \`rejudge\` and only the judge re-runs when the prefix bytes are unchanged (a linked-issue spec edit changes the evidence hash in the prefix and retires the round)`,
    );
  }
  if (validated.headSha !== headSha) {
    throw new Error(
      `spec-authority verdict.headSha ${JSON.stringify(validated.headSha)} does not match current head ${JSON.stringify(headSha)} — re-judge at the current head (fail closed)`,
    );
  }
  if (validated.contentDigest !== contentDigest) {
    throw new Error(
      `spec-authority verdict.contentDigest ${JSON.stringify(validated.contentDigest)} does not match --content-digest ${JSON.stringify(contentDigest)} (fail closed)`,
    );
  }

  const indicesFor = (outcome: string) => validated.decisions.filter((d) => d.outcome === outcome).map((d) => d.index);
  const findingConflictIndices = indicesFor(SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS);
  const remediationConflictIndices = indicesFor(SPEC_AUTHORITY_OUTCOMES.REMEDIATION_CONFLICTS);

  // Criterion-scoped invalidation across re-entry: when a prior clean round's
  // approval record is supplied, resolve which approvals survive this revision.
  let invalidation = null;
  let criterionCoverageUsed;
  if (options.priorApprovals !== undefined) {
    const prior = await readJsonArtifact(path.resolve(resolvedRoot, options.priorApprovals), "--prior-approvals", parseError);
    // Fail closed on a malformed durable record — a non-array approvedCriteria
    // must not silently degrade to a no-op invalidation.
    if (!Array.isArray(prior?.approvedCriteria)) {
      throw new Error("--prior-approvals record is malformed: approvedCriteria must be an array (fail closed)");
    }
    let carryForwardProof = {};
    if (options.carryForwardProof !== undefined) {
      carryForwardProof = await readJsonArtifact(path.resolve(resolvedRoot, options.carryForwardProof), "--carry-forward-proof", parseError);
    }
    // ADR 0061 AC7: when the changed-content->criteria producer's
    // inputs are BOTH supplied, use it to narrow affectedCriteria instead of the
    // all-stale fallback. An UNCERTAIN result (some changed path matched no
    // criterion's coverage) still fails closed to all-stale, but now against the
    // FULL prior-approved set rather than an unconditional empty array — a
    // strict improvement, never a loosening (ADR 0061 decision 4).
    let affectedCriteria: string[] = [];
    if (options.changedPaths !== undefined && options.coverageMap !== undefined) {
      const changedPaths = await readJsonArtifact(path.resolve(resolvedRoot, options.changedPaths), "--changed-paths", parseError);
      const coverageMap = await readJsonArtifact(path.resolve(resolvedRoot, options.coverageMap), "--coverage-map", parseError);
      let resolved;
      try {
        resolved = resolveAffectedCriteria({ changedPaths, criterionCoverage: coverageMap });
      } catch (error) {
        throw new Error(`spec-authority affected-criteria resolution failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      affectedCriteria = resolved.uncertain ? [...prior.approvedCriteria] : resolved.affectedCriteria;
      criterionCoverageUsed = coverageMap;
    }
    try {
      invalidation = resolveCriterionInvalidation({
        priorSpecDigest: prior.specDigest,
        currentSpecDigest: specDigest,
        priorApprovedCriteria: prior.approvedCriteria,
        affectedCriteria,
        carryForwardProof,
      });
    } catch (error) {
      throw new Error(`spec-authority criterion invalidation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ADR 0061 AC6: durable provenance the approval record must
  // ALSO persist — the human-decision requirement in its own named shape, and
  // the chosen (authorized) remedy for every valid_compliant decision — derived
  // straight from the validated whole-spec verdict so writeApprovalsRecord
  // never re-derives it independently.
  const humanDecision = {
    required: validated.humanDecisionRequired,
    indices: validated.humanDecisionIndices,
    reason: validated.humanDecisionRequired
      ? validated.decisions.filter((d) => d.requiresHumanDecision).map((d) => d.rationale).join("; ")
      : null,
  };
  const authorizedRemediations = validated.decisions
    .filter((d) => d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT)
    .map((d) => ({ index: d.index, checkedCriteria: d.checkedCriteria, authorizedRemediation: d.authorizedRemediation }));

  // The defect class and site query ride the act item to the fixer.
  const remediationScopes = validated.decisions
    .filter((d) => d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT)
    .map(({ index, authorizedRemediation, remedyKind, defectClass, siteQuery, defectKind, acceptedForms, rejectedForms, statedSurfaces }: Json) => ({
      index, authorizedRemediation, remedyKind, defectClass, siteQuery, defectKind,
      ...(acceptedForms ? { acceptedForms, rejectedForms } : {}),
      ...(statedSurfaces ? { statedSurfaces } : {}),
    }));

  return {
    specDigest,
    headSha,
    contentDigest,
    criterionIds,
    remediationScopes,
    outcomeCounts: validated.outcomeCounts,
    humanDecisionRequired: validated.humanDecisionRequired,
    humanDecisionIndices: validated.humanDecisionIndices,
    humanDecisionFindings: validated.decisions
      .filter((d) => d.requiresHumanDecision)
      .map((d) => ({ fingerprint: fingerprintFinding(findings[d.index]), rationale: d.rationale })),
    findingConflictIndices,
    remediationConflictIndices,
    invalidation,
    humanDecision,
    authorizedRemediations,
    ...(criterionCoverageUsed !== undefined ? { criterionCoverage: criterionCoverageUsed } : {}),
  };
}

/**
 * Persist the durable, re-entry-safe approval record. Written only after the
 * act list is finalized, so `approvedCriteria` reflects a genuinely clean round:
 * the whole checked criterion set is approved ONLY when no act findings remain
 * (a round with open work approves nothing). A fresh process reconstructs the
 * revision identities, the approved criterion set, and the invalidation result
 * without prompt memory.
 */
async function writeApprovalsRecord(approvalsPath: string, specAuthority: NonNullable<Awaited<ReturnType<typeof enforceSpecAuthority>>>, roundClean: boolean) {
  const approvedCriteria = roundClean ? specAuthority.criterionIds : [];
  await mkdir(path.dirname(approvalsPath), { recursive: true });
  await writeFile(
    approvalsPath,
    JSON.stringify(
      {
        specDigest: specAuthority.specDigest,
        headSha: specAuthority.headSha,
        contentDigest: specAuthority.contentDigest,
        approvedCriteria,
        invalidation: specAuthority.invalidation,
        // ADR 0061 AC6: provenance + the chosen compliant remedy, so a fresh
        // process reconstructs why the round did/did not need a human spec
        // decision and what remedy each valid_compliant finding authorized,
        // without prompt memory.
        humanDecision: specAuthority.humanDecision,
        authorizedRemediations: specAuthority.authorizedRemediations,
        // The coverage map used THIS round (when the ADR 0061 AC7 producer was supplied).
        // This is a durable audit / re-entry-reconstruction record only: judge-pass
        // does NOT read prior.criterionCoverage back in. A re-entry round MUST still
        // pass --coverage-map explicitly for changed-paths narrowing to engage;
        // without it, the round fails closed to the all-stale fallback.
        ...(specAuthority.criterionCoverage !== undefined ? { criterionCoverage: specAuthority.criterionCoverage } : {}),
      },
      null,
      2,
    ) + "\n",
  );
  return approvedCriteria;
}

/**
 * Resolve the gate's configured blocking severities from this worktree's config,
 * the same set the consolidator used to compute overallVerdict. A clean verdict
 * is only invalidated by an act on one of these severities. loadDevLoopConfig
 * never throws — on a parse/validation failure it returns shipped defaults plus
 * an `errors` array — so a failed load is failed closed here rather than silently
 * degraded to the ["high"] default, mirroring consolidate-fanin.mjs.
 */
async function resolveGateSettings(options: JudgePassOptions, resolvedRoot: string) {
  const loaded = await loadDevLoopConfig({ repoRoot: resolveRepoRoot(resolvedRoot) });
  const { config } = loaded;
  const failure = configLoadFailure(loaded);
  if (failure) {
    throw new Error(
      `--gate ${options.gate} config (repo-root ${JSON.stringify(resolvedRoot)}) could not be fully loaded/validated: ${new ConfigLoadFailedError(failure).message}`,
    );
  }
  // Resolve the gate's config section via the owned GATE_CONFIG_KEY map (the
  // single source for gate-name -> config-section) rather than a hand-rolled
  // ternary, so the two lifecycle gates resolve the SAME section
  // consolidate-fanin.mjs does. GATE_CONFIG_KEY only covers the two LIFECYCLE
  // gates; the informational `review` gate has no config section of its own, so
  // it reuses pre_approval_gate's blocking severities — the exact fallback
  // consolidate-fanin.mjs's `=== "draft_gate" ? "draft" : "preApproval"` also
  // takes for review. options.gate is validated against GATE_NAMES above.
  // `review` has no entry, and the fallback covers it.
  const gateKey = GATE_CONFIG_KEY[options.gate as keyof typeof GATE_CONFIG_KEY] ?? "preApproval";
  return { blockingSeverities: resolveGateConfig(config, gateKey).blockCleanOnFindingSeverities, trackerProvider: resolveTrackerProvider(config) };
}

/**
 * Rerun parts for a code-tree skew note: the emitter's script rejects `--repo-root` naming another
 * checkout (toolchainRootMismatch), so the flag is dropped and the rerun starts in the resolved root.
 */
function skewRerun(options: JudgePassOptions, resolvedRoot: string) {
  const args = [];
  let dropped = false;
  const argv = options.args ?? [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--repo-root") { i += 1; dropped = true; continue; }
    if (argv[i].startsWith("--repo-root=")) { dropped = true; continue; }
    args.push(argv[i]);
  }
  return { script: "scripts/loop/judge-pass.mjs", args: args.map(shellQuote).join(" "), env: dropped ? `cd ${shellQuote(resolvedRoot)} && ` : "" };
}

/**
 * Pull transport binding (ADR 0106): a verdict counts only for the emitted judge
 * invocation that --judge-plan records, after a matching judge pull receipt, with
 * both verdict artifacts written after that pull, over the ledger the work order
 * pinned. Returns the work order's pinned authority for the spec check.
 */
async function verifyJudgeDelivery(options: ValidatedOptions, resolvedRoot: string, receiptTmpRoot: string) {
  if (!options.judgePlan) throw new Error("--judge-plan is required: a judge verdict counts only for a judge dispatched through emit-judge-work-order.mjs (ADR 0106)");
  const resolve = (p: string) => path.resolve(resolvedRoot, p);
  const plan = await readJsonArtifact(resolve(options.judgePlan), "--judge-plan", parseError);
  const order = plan?.workOrder;
  if (order?.role !== "judge" || order.target?.repo !== options.repo || order.target?.pr !== Number(options.pr)
    || order.roundIdentity?.gate !== options.gate || order.headSha !== String(options.headSha).trim().toLowerCase()) {
    throw new Error(`--judge-plan ${options.judgePlan} is not a judge invocation for ${options.repo}#${options.pr} ${options.gate} at ${options.headSha}; re-emit with emit-judge-work-order.mjs and re-run the judge`);
  }
  // Round validity on acceptance: a round retired after its emission refuses here too.
  const emittedAtMs = Number(/^j(\d+)-/.exec(plan.executionIdentity ?? "")?.[1]);
  if (!Number.isFinite(emittedAtMs)) throw new Error(`--judge-plan ${options.judgePlan} carries no judge execution identity; re-emit with emit-judge-work-order.mjs`);
  // The plan sits at <tmpRoot>/gate-judge/<slug>/pr-<N>/<gate>-<headSha>/; the main checkout's tmp is checked too.
  const planTmpRoot = path.resolve(path.dirname(resolve(options.judgePlan)), "../../../..");
  let retired = null;
  for (const tmpRoot of new Set([planTmpRoot, path.resolve(receiptTmpRoot)])) retired ??= await findRetirementAfter(tmpRoot, order.roundIdentity.gate, order.headSha, emittedAtMs, ANY_SCOPE);
  if (retired) throw new Error(`judge execution ${plan.executionIdentity} belongs to a ${options.gate} round retired as ${retired}; re-emit the judge work order and re-run the judge`);
  // A verdict counts only at this round's outputRefs, so a superseded round's late write never passes as this one's.
  const canonical = (p: string) => realpath(p).catch(() => path.resolve(p));
  const refs = Array.isArray(order.outputRefs) ? order.outputRefs : [];
  for (const [flag, value, ref] of [["--judge-verdict", options.judgeVerdict, refs[0]], ["--spec-authority-verdict", options.specAuthorityVerdict, refs[1]]]) {
    if (value !== undefined && (typeof ref !== "string" || await canonical(resolve(value)) !== await canonical(ref))) {
      throw new Error(`${flag} ${value} is not the judge work order's outputRef ${ref}; pass the plan's outputRefs for execution ${plan.executionIdentity}`);
    }
  }
  let receipt;
  for (const resultPath of [options.judgeVerdict, options.specAuthorityVerdict].filter(Boolean)) {
    const check = await verifyPulledResult({
      receiptTmpRoot, role: "judge", workOrderRef: plan.workOrderRef, workOrderDigest: plan.workOrderDigest, executionIdentity: plan.executionIdentity, resultPath: resolve(resultPath!), // filter(Boolean) dropped the unset flag
    });
    if (!check.ok) throw new Error(`judge delivery evidence failed (${check.reason}) for ${resultPath}: a verdict counts only after a matching pull of ${plan.workOrderRef} (execution ${plan.executionIdentity}) under ${receiptTmpRoot}; re-dispatch the judge with its compact dispatchPrompt`);
    receipt = check.receipt;
  }
  // The plan's work order must be exactly what the judge pulled: its digest and its rendered bytes.
  if (workOrderDigest(order) !== plan.workOrderDigest || materializationHash(renderWorkOrder(order, plan.executionIdentity)) !== receipt.materializationHash) {
    throw new Error(`--judge-plan ${options.judgePlan} does not reproduce the work order execution ${plan.executionIdentity} pulled; pass the plan emit-judge-work-order.mjs wrote${await codeTreeSkewNote({ execution: plan.executionIdentity, tmpRoots: [planTmpRoot, path.resolve(receiptTmpRoot)], ...skewRerun(options, resolvedRoot) })}`);
  }
  const ledger = await readJsonArtifact(resolve(options.findingsFile), "--findings-file", parseError);
  if (sha256Hex(ledger) !== order.authority?.findingsDigest) {
    throw new Error(`--findings-file ${options.findingsFile} is not the ledger the judge work order pinned; re-emit the judge work order for this ledger and re-run the judge`);
  }
  // A copied plan of a superseded round never counts: the ref must still be the newest emission in every checkout.
  const current = await locateJudgeUnit({ ref: plan.workOrderRef, tmpRoots: resolveLedgerCheckouts(resolvedRoot).map((root) => path.join(root, "tmp")) });
  if (!current || current.stale || current.workOrderDigest !== plan.workOrderDigest || current.executionIdentity !== plan.executionIdentity) {
    throw new Error(`judge execution ${plan.executionIdentity} is not the current emission for ${options.gate} at ${options.headSha} (${current?.stale ?? "no checkout holds its plan"}); re-emit the judge work order and re-run the judge`);
  }
  return { ...order.authority, sliceLinkageIssues: Array.isArray(order.sliceLinkageIssues) ? order.sliceLinkageIssues : [], order };
}

// The ledger root of the round history: the writer's --tmp-root, else the canonical root.
const historyRoot = (options: JudgePassOptions, resolvedRoot: string) => (options.tmpRoot ? path.resolve(resolvedRoot, options.tmpRoot) : resolveGateArtifactTmpRoot(resolvedRoot));

// The fan-out round id the writer stamps on its ledger (its emit plan under --context-tmp-root), null without a readable plan.
async function emitPlanRoundId(options: ValidatedOptions, resolvedRoot: string) {
  try {
    const plan = JSON.parse(await readFile(path.resolve(resolvedRoot, buildGateEmitPlanPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: options.contextTmpRoot || "tmp" })), "utf8"));
    return typeof plan?.roundId === "string" && plan.roundId.length > 0 ? plan.roundId : null;
  } catch {
    return null;
  }
}

export async function judgePassCli(
  options: ValidatedOptions,
  { repoRoot = process.cwd(), env = process.env, ghCommand = "gh", run, commentIssue, receiptTmpRoot }: NonNullable<Parameters<typeof commentDeferredFindings>[1]> & { repoRoot?: string; receiptTmpRoot?: string } = {},
) {
  const resolvedRoot = options.repoRoot ? path.resolve(repoRoot, options.repoRoot) : repoRoot;
  const pinned = await verifyJudgeDelivery(options, resolvedRoot, receiptTmpRoot ?? resolveGateArtifactTmpRoot(resolvedRoot));
  const { findings, overallVerdict: ledgerVerdict } = await resolvePayload(options, resolvedRoot);
  // The Copilot body finding is one more cluster for the judge to dispose; the spec-authority check below still covers the findings read only.
  const judged = await withPinnedJudgeClusters(findings, pinned.order);
  const judgeVerdict = await readJsonArtifact(
    path.resolve(resolvedRoot, options.judgeVerdict),
    "--judge-verdict",
    parseError,
  );
  // The durable log is written after this pass, and its writer counts the completed live same-head ledger of an earlier round: count it here too, with this judge execution as the round identity (a repeated write of this round is not counted).
  const judgeExecution = /^j\d+-[0-9a-f]+$/.exec(path.basename(path.dirname(path.resolve(resolvedRoot, options.judgeVerdict))))?.[0] ?? null;
  const { lowFixCapped, round } = await resolveDraftRoundCap({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: historyRoot(options, resolvedRoot), roundIdentity: { roundId: await emitPlanRoundId(options, resolvedRoot), judgeExecution, completed: true } }, { repoRoot: resolvedRoot, includeLiveCurrentHead: true, contextTmpRoot: options.contextTmpRoot });
  const result = runJudgePass(judged, judgeVerdict, options.headSha, { pastCap: lowFixCapped, round, operatorDeferred: pinned.order.operatorDeferred, operatorRejected: pinned.order.operatorRejected });

  // Only the pinned work order's sliceLinkageIssues arm the coercion; the emitter already read the spec and PR body Non-goals.
  if (rejectClosingRefRemoval(result.enriched, pinned.sliceLinkageIssues) > 0) {
    result.act = result.enriched.filter(isFixerActItem);
    result.counts = countByDisposition(result.enriched);
  }

  // Immutable spec-authority gate (opt-in via --spec-file).
  const specAuthority = await enforceSpecAuthority(options, findings, resolvedRoot, pinned.order);
  if (specAuthority && (specAuthority.specDigest !== pinned.specDigest || specAuthority.contentDigest !== pinned.contentDigest)) {
    throw new Error(`--spec-file/--content-digest (${specAuthority.specDigest}, ${specAuthority.contentDigest}) differ from the judge work order's pinned authority (${pinned.specDigest}, ${pinned.contentDigest}); re-emit the judge work order and re-run the judge`);
  }
  // Spec-authority outcomes ENFORCE against the act list, not just record it:
  //  - `finding_conflicts`: the finding conflicts with the spec and is rejected
  //    regardless of its relevance disposition (act OR defer) — it must neither
  //    reach the fixer nor land in the deferral comment merely by existing.
  //  - `remediation_conflicts`: the finding is valid and stays actionable, but
  //    its PROPOSED remedy is rejected — the act entry is flagged so the fixer
  //    routes to a spec-compliant alternative instead of applying it as written.
  if (specAuthority) {
    rejectFindingConflicts(result.enriched, specAuthority.findingConflictIndices);
    const remedyRejected = new Set(specAuthority.remediationConflictIndices);
    for (const [i, f] of result.enriched.entries()) {
      if (remedyRejected.has(i)) {
        f.remediationRejected = true;
        f.judgeRationale = `spec-authority remediation_conflicts: finding valid, proposed remedy rejected — route to a spec-compliant alternative. ${f.judgeRationale ?? ""}`.trim();
      }
    }
    for (const { index, ...scope } of specAuthority.remediationScopes) Object.assign(result.enriched[index], scope);
    markPendingHumanDecisions(result.enriched, specAuthority.humanDecisionIndices);
    result.act = result.enriched.filter(isFixerActItem);
    result.counts = countByDisposition(result.enriched);
  }

  // The settings load before the first write below, so a broken file refuses with nothing written.
  const { blockingSeverities, trackerProvider } = await resolveGateSettings(options, resolvedRoot);

  if (specAuthority?.humanDecisionRequired) {
    // Written on the partial path and on the stop: the record keeps every later round at this spec digest non-clean.
    // Ledger root wins over the worktree: the record outlives a lost linked worktree. A temp file plus rename leaves no half record; a same-head rerun rewrites it.
    // The reader skips the review gate, so a review round writes no record.
    if (options.gate !== "review") {
      const recordPath = path.resolve(resolvedRoot, buildHumanDecisionPath({ repo: options.repo, pr: options.pr, gate: options.gate, headSha: options.headSha, tmpRoot: historyRoot(options, resolvedRoot) }));
      await mkdir(path.dirname(recordPath), { recursive: true });
      const tempPath = `${recordPath}.${process.pid}.tmp`;
      await writeFile(tempPath, `${JSON.stringify({ repo: options.repo, pr: Number(options.pr), gate: options.gate, headSha: options.headSha, specDigest: specAuthority.specDigest, findings: specAuthority.humanDecisionFindings }, null, 2)}\n`, "utf8");
      await rename(tempPath, recordPath);
    }
    // No decidable open act cluster: nothing can move until the operator answers.
    if (result.act.length === 0) {
      return {
        ok: false,
        humanDecisionRequired: true,
        gate: options.gate,
        repo: options.repo,
        pr: Number(options.pr),
        headSha: result.headSha,
        specAuthority,
        reason: `SPEC-AUTHORITY-HUMAN-DECISION-LAST-RESORT: the pass is blocked and cannot emit an act list — ${specAuthority.humanDecisionIndices.length} finding(s) need a human spec decision (indexes: ${specAuthority.humanDecisionIndices.join(", ")}); stop at the human-spec-decision state`,
        recovery: HUMAN_DECISION_RECOVERY,
      };
    }
  }

  // A "clean" ledger verdict means no finding at a BLOCKING severity remains
  // open. It is invalid only when a finding at a blocking severity was acted on
  // — the ledger's severity verdict may be clean with non-blocking act findings
  // (a medium in the fix window, a low the fixer triages), while the posted
  // review verdict is composed with the act list (ADR 0089).
  // Fail closed here, BEFORE any durable side effect (the approvals record or a
  // deferral comment) is written, using the RAW (un-deduped) act list so
  // any acted blocking finding, clustered or not, prevents clean. The gate's
  // blocking severities come from the same config the consolidator used to
  // compute overallVerdict, so the two cannot disagree on what "blocking" means.
  // A failOpen promotion (ADR 0188) raised a low to medium after the consolidator computed overallVerdict, so check the ORIGINAL severities.
  const actAtInputSeverity = result.enriched.flatMap((f, i) => (isOpenActItem(f) ? [{ i, f: { ...f, severity: severityBeforePromotion(judged[i], judgeVerdict, f.severity) } }] : []));
  // Only ledger findings (below findings.length) were weighed by the consolidator; an acted Copilot body cluster at a blocking severity raises the verdict instead.
  assertCleanImpliesNoBlockingAct(ledgerVerdict, actAtInputSeverity.filter((a) => a.i < findings.length).map((a) => a.f), blockingSeverities);
  const overallVerdict = raiseVerdictForActedCopilotBlock(ledgerVerdict, actAtInputSeverity.filter((a) => a.i >= findings.length).map((a) => a.f.severity), blockingSeverities);

  // Persist the durable approval record AFTER the act list is finalized, so a
  // round with remaining act findings approves nothing (re-entry stays honest).
  if (specAuthority && options.approvalsOut) {
    // The record field is added here, after the act list is final.
    (specAuthority as typeof specAuthority & { approvedCriteria?: string[] }).approvedCriteria = await writeApprovalsRecord(
      path.resolve(resolvedRoot, options.approvalsOut),
      specAuthority,
      result.act.length === 0,
    );
  }

  // A `defer` disposition is recorded as one batched comment on a linked spec
  // issue target, never only the ephemeral tmp ledger, and never a new issue.
  // A PR target posts no comment: a folded defer's Details marker, the visible
  // body entry and marker of a finding without a thread, or a stamped thread's
  // marker plus reply is the record. Idempotent across re-runs via the target's listed fingerprints.
  // The review gate keeps one visible surface (the review body), so its defers post no comment.
  let closingRelationship;
  if (options.gate === "review") {
    for (const f of result.enriched) f.fingerprint = fingerprintFinding(f);
  } else {
    closingRelationship = await applyDeferralComment(
      result.enriched,
      { repo: options.repo, pr: Number(options.pr), trackerProvider, operatorDeferred: pinned.order.operatorDeferred ?? [] },
      { env, ghCommand, run, commentIssue },
    );
    result.counts = countByDisposition(result.enriched);
  }

  // ADR 0061 AC1: when spec-authority is engaged, both the
  // enriched ledger and the fixer act list carry the pinned revision identity +
  // the whole checked criterion set, via the ONE shared stamp helper — never
  // recomputed per writer. A no-op (byte-identical to before) when
  // spec-authority is not engaged (no --spec-file).
  const specAuthorityIdentity = specAuthority
    ? {
        specDigest: specAuthority.specDigest,
        headSha: specAuthority.headSha,
        contentDigest: specAuthority.contentDigest,
        checkedCriteria: specAuthority.criterionIds,
      }
    : undefined;

  // Dedupe the fixer act list to at most one remediation per acted cluster:
  // several reviewers reporting the SAME root cause must not become several
  // fixer remediations. This is a --out-only reduction — result.act /
  // result.counts above (and the ledger below) still carry every acted
  // finding, one per reviewer report.
  const dedupedAct = dedupeActListByCluster(result.act, result.clusters, result.enriched);

  if (options.ledgerOut) {
    const ledgerPath = path.resolve(resolvedRoot, options.ledgerOut);
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    const ledgerRecord = {
      overallVerdict, overallVerdictBasis: "severity", findings: result.enriched, scopeDrift: result.scopeDrift, judgeExecution,
    };
    await writeSealed(
      ledgerPath,
      JSON.stringify(
        specAuthorityIdentity ? stampSpecAuthorityIdentity(ledgerRecord, specAuthorityIdentity) : ledgerRecord,
        null,
        2,
      ) + "\n",
    );
  }
  if (options.out) {
    const outPath = path.resolve(resolvedRoot, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    // ALWAYS a bare act-list array (byte-identical to before spec-authority
    // was introduced), spec-authority engaged or not: the fix pass consumes
    // ONLY --out's act list (skills/dev-loop/SKILL.md, gate-review-sub-loop
    // -contract.md). AC1's durable fixer-facing record of the pinned
    // revision identity is carried by the STAMPED --ledger-out above, never
    // by --out.
    await writeFile(outPath, JSON.stringify(dedupedAct, null, 2) + "\n");
  }

  // GATE-EXEC-LOW-ROUND-FLOOR: name each judge `act` or `defer` cluster a later step changed (derived, no state).
  const overridden = [];
  for (const d of judgeVerdict.dispositions) {
    if (d.disposition === "reject") continue;
    const changed = result.enriched.find((f, i) => (Number.isInteger(f.clusterId) ? f.clusterId : i) === d.index && f.judgeDisposition !== d.disposition);
    if (changed) overridden.push({ index: d.index, judged: d.disposition, applied: changed.judgeDisposition, reason: changed.judgeReason === (typeof d.reason === "string" ? d.reason.trim() : undefined) ? null : changed.judgeReason ?? null });
  }

  const questions = questionsForHandback(result.enriched);

  const payload = {
    ok: true,
    gate: options.gate,
    repo: options.repo,
    pr: Number(options.pr),
    headSha: result.headSha,
    scopeDrift: result.scopeDrift,
    counts: result.counts,
    actCount: result.counts.act,
    act: result.act,
    ...(overridden.length > 0 ? { overridden } : {}),
    ...(questions.length > 0 ? { questions } : {}),
    ...(closingRelationship ? { closingRelationship } : {}),
    ledgerOut: options.ledgerOut || undefined,
    out: options.out || undefined,
    specAuthority: specAuthority || undefined,
  };
  return payload;
}

function main() {
  let opts;
  try {
    opts = parseJudgePassCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const outputError = preflightFieldsSpec(opts.fields, { jq: opts.jq, silent: opts.silent }) ?? preflightJqFilter(opts.jq);
  if (outputError !== undefined) {
    process.exitCode = outputError;
    return;
  }
  const mismatch = opts.repoRoot && toolchainRootMismatch(path.resolve(opts.repoRoot), "scripts/loop/judge-pass.mjs");
  if (mismatch) {
    process.stderr.write(`${mismatch}\n`);
    process.exitCode = 1;
    return;
  }
  loadCommentTrustConfigOrExit({ repoRoot: opts.repoRoot });
  judgePassCli(opts)
    .then((payload) => {
      process.exitCode = emitResult(payload, { jq: opts.jq, silent: opts.silent, fields: opts.fields });
    })
    .catch((err) => {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
    });
}

if (isDirectCliRun(import.meta.url)) {
  main();
}
