// One application of a judge verdict to the findings of a round. `judge-pass` and the findings-log writer both use it.
// Where the dispose step, the settle step or the acts for the verdict give another result per command,
// `JUDGE_PASS_RULES` and `FINDINGS_LOG_RULES` name the difference. `readSiblingSpecOutcomes` states those of the spec verdict.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { applyJudgeDispositions, assertNoProjectedForbiddenDefer, isOpenActItem, validateJudgeVerdict } from "@dev-loops/core/loop/gate-fanin";
import { clusterFindings, clustersFromStampedIds, projectClusterDisposition } from "@dev-loops/core/loop/finding-cluster";
import {
  PR_SCOPE_SPEC_KIND,
  SPEC_AUTHORITY_OUTCOMES,
  buildRevisionIdentity,
  markPendingHumanDecisions,
  rejectFindingConflicts,
  resolveAffectedCriteria,
  resolveCriterionInvalidation,
  specCriterionIds,
  validateSpecAuthorityVerdict,
} from "@dev-loops/core/loop/spec-authority";
import { severityBeforePromotion, withoutCopilotBodyDecision } from "../github/_copilot-body-disposition.mts";
import { fingerprintFinding } from "../github/_gate-finding-text.mts";
import { OUT_OF_BAND_WRITE, readSealed } from "../github/_gate-artifact-seal.mts";
import { rejectClosingRefRemoval } from "./_slice-linkage.mts";

/** Parsed JSON: findings, verdicts and records read from disk. */
type Json = any;
type ParseError = (message: string) => Error;

export type JudgedRoundRules = {
  /** `judge-pass` turns the verdict into the fixer act list, so it refuses a verdict of another head. The log does not check the head of the verdict. */
  refuseStaleVerdict: boolean;
  /** The log may read an earlier judged ledger, and a new judgment drops its pending marks. `judge-pass` reads the fan-in ledger, which holds none. */
  clearPendingMarks: boolean;
  /** `judge-pass` hands the fixer the remedy scope and the rejected remedies. The log records only the remedy kinds that name no site. */
  remedySiteScope: boolean;
  /** `judge-pass` applies the closing-reference rule to its own verdict. The log takes that rejection only from an input that `judge-pass` judged. */
  closingRefs: "reject" | "from_judged_input";
  /**
   * The log raises a clean verdict for each acted appended finding of a blocking severity, also an `evidence_only` one:
   * this keeps the result the log had before the shared function. `judge-pass` counts open act items only, because an
   * `evidence_only` act gives the fixer nothing to change.
   */
  raiseOnEvidenceOnlyAct: boolean;
};

export const JUDGE_PASS_RULES: JudgedRoundRules = { refuseStaleVerdict: true, clearPendingMarks: false, remedySiteScope: true, closingRefs: "reject", raiseOnEvidenceOnlyAct: false };
export const FINDINGS_LOG_RULES: JudgedRoundRules = { refuseStaleVerdict: false, clearPendingMarks: true, remedySiteScope: false, closingRefs: "from_judged_input", raiseOnEvidenceOnlyAct: true };

type DisposeOptions = { headSha: string; pastCap?: boolean; round?: number; operatorDeferred?: string[]; operatorRejected?: string[] };

/**
 * Apply the judge's dispositions and project one decision onto each root-cause cluster. Fails closed on a malformed
 * verdict, an out-of-range index, an undisposed cluster and a forbidden defer. `findings` holds the pinned appended clusters.
 */
export function disposeJudgedRound(findings: Json[], judgeVerdict: Json, { headSha, ...cap }: DisposeOptions, rules: JudgedRoundRules) {
  const validated = validateJudgeVerdict(judgeVerdict);
  if (rules.refuseStaleVerdict && validated.headSha.trim().toLowerCase() !== String(headSha).trim().toLowerCase()) {
    throw new Error(
      `judge verdict headSha ${JSON.stringify(validated.headSha)} does not match current head ${JSON.stringify(headSha)} — refuse a stale verdict; re-run the judge at the current head`
    );
  }
  const applied = applyJudgeDispositions(findings, judgeVerdict, cap);
  // A fully stamped ledger keeps the lossless clusters of the fan-in: its texts are truncated, so clustering them again can merge two remedies.
  const clusters = applied.findings.every((f) => Number.isInteger(f?.clusterId))
    ? clustersFromStampedIds(applied.findings)
    : clusterFindings(applied.findings, { headSha: validated.headSha }).clusters;
  const enriched: Json[] = projectClusterDisposition(applied.findings, clusters);
  // The never-deferred rule also holds after projection: a defer on one member must not reach a high or an all-nit cluster.
  assertNoProjectedForbiddenDefer(enriched, clusters);
  if (rules.clearPendingMarks) for (const f of enriched) delete f.pendingHumanDecision;
  return { enriched, clusters, scopeDrift: applied.scopeDrift, headSha: validated.headSha };
}

/** The finding outcomes of a validated whole-spec authority verdict. */
function specOutcomes(validated: ReturnType<typeof validateSpecAuthorityVerdict>) {
  const indicesFor = (outcome: string) => validated.decisions.filter((d) => d.outcome === outcome).map((d) => d.index);
  return {
    findingConflictIndices: indicesFor(SPEC_AUTHORITY_OUTCOMES.FINDING_CONFLICTS),
    remediationConflictIndices: indicesFor(SPEC_AUTHORITY_OUTCOMES.REMEDIATION_CONFLICTS),
    humanDecisionIndices: validated.humanDecisionIndices,
    // The defect class and site query ride the act item to the fixer.
    remediationScopes: validated.decisions
      .filter((d) => d.outcome === SPEC_AUTHORITY_OUTCOMES.VALID_COMPLIANT)
      .map(({ index, authorizedRemediation, remedyKind, defectClass, siteQuery, defectKind, acceptedForms, rejectedForms, statedSurfaces }: Json) => ({
        index, authorizedRemediation, remedyKind, defectClass, siteQuery, defectKind,
        ...(acceptedForms ? { acceptedForms, rejectedForms } : {}),
        ...(statedSurfaces ? { statedSurfaces } : {}),
      })),
  };
}

type SpecOutcomes = ReturnType<typeof specOutcomes>;

/**
 * Spec-authority outcomes enforce against the act list:
 * `finding_conflicts` rejects the finding whatever its relevance disposition, so it reaches neither the fixer nor the deferral comment.
 * `remediation_conflicts` keeps the finding actionable and rejects its proposed remedy.
 * `spec_cannot_decide` keeps it open, pending a human decision.
 */
function applySpecOutcomes(findings: Json[], outcomes: SpecOutcomes, siteScope: boolean) {
  rejectFindingConflicts(findings, outcomes.findingConflictIndices);
  if (siteScope) {
    const remedyRejected = new Set(outcomes.remediationConflictIndices);
    for (const [i, f] of findings.entries()) {
      if (remedyRejected.has(i)) {
        f.remediationRejected = true;
        f.judgeRationale = `spec-authority remediation_conflicts: finding valid, proposed remedy rejected — route to a spec-compliant alternative. ${f.judgeRationale ?? ""}`.trim();
      }
    }
    for (const { index, ...scope } of outcomes.remediationScopes) Object.assign(findings[index], scope);
  } else {
    for (const { index, remedyKind } of outcomes.remediationScopes) {
      if (remedyKind === "evidence_only" || remedyKind === "pr_body") findings[index].remedyKind = remedyKind;
    }
  }
  markPendingHumanDecisions(findings, outcomes.humanDecisionIndices);
}

// A judge-pass --ledger-out input carries the bridge's coercions, bound by its seal and judgeExecution stamp; an unsealed or unstamped input has neither, so take from it only a rejection the log can re-derive (an act the pinned slice-linkage rule rejects), and a validated follow-up target. Every other field keeps the re-derived value, and a tail-length mismatch keeps the re-derived findings.
function carryJudgedInput(findings: Json[], input: Json[], closingRefIssues: readonly number[] | undefined) {
  if (input.length !== findings.length || !input.every((f) => typeof f?.judgeDisposition === "string")) return findings;
  const linkageRejected = findings.map((f) => ({ ...f }));
  rejectClosingRefRemoval(linkageRejected, closingRefIssues);
  return findings.map((f, i) => {
    const raw = input[i];
    const derivable = f.judgeDisposition === "act" && linkageRejected[i].judgeDisposition === "reject";
    if (raw.judgeDisposition === "reject" && derivable) {
      const { followUpDraft: _draft, followUpIssueNumber: _target, ...rest } = f;
      return { ...rest, judgeDisposition: "reject", ...(raw.judgeReason !== undefined ? { judgeReason: raw.judgeReason } : {}) };
    }
    return raw.judgeDisposition === f.judgeDisposition && f.followUpIssueNumber == null && Number.isInteger(raw.followUpIssueNumber) && raw.followUpIssueNumber > 0 ? { ...f, followUpIssueNumber: raw.followUpIssueNumber } : f;
  });
}

type SettleOptions = {
  spec: SpecOutcomes | null;
  /** The count of findings the spec verdict covers; the appended clusters follow them. */
  specCount?: number;
  closingRefIssues?: readonly number[];
  /** The findings input of the log, read when `rules.closingRefs` is `from_judged_input`. */
  judgedInput?: Json[];
};

/** Apply the closing-reference rule and the spec outcomes to disposed findings. `coerced` counts the findings the rule rejected directly. */
export function settleJudgedRound(enriched: Json[], { spec, specCount = enriched.length, closingRefIssues, judgedInput }: SettleOptions, rules: JudgedRoundRules) {
  // Only the pinned work order's sliceLinkageIssues arm the rule; the emitter already read the spec and PR body Non-goals.
  const coerced = rules.closingRefs === "reject" ? rejectClosingRefRemoval(enriched, closingRefIssues) : 0;
  // The slice shares the finding objects, so the outcomes land on `enriched`.
  if (spec) applySpecOutcomes(enriched.slice(0, specCount), spec, rules.remedySiteScope);
  const findings = rules.closingRefs === "from_judged_input" ? carryJudgedInput(enriched, judgedInput ?? [], closingRefIssues) : enriched;
  return { findings, coerced };
}

/**
 * The acts the verdict rules read, each with the severity it had before a failOpen promotion (ADR 0188): the
 * consolidator weighed that one. They are the open act items, plus `evidence_only` acts under `raiseOnEvidenceOnlyAct`.
 * `i` is the position in the pinned findings.
 */
export function actsAtInputSeverity(findings: Json[], pinned: Json[], judgeVerdict: Json, rules: JudgedRoundRules): { i: number; f: Json }[] {
  const counts = rules.raiseOnEvidenceOnlyAct ? (f: Json) => f?.judgeDisposition === "act" : isOpenActItem;
  return findings.flatMap((f, i) => (counts(f) ? [{ i, f: { ...f, severity: severityBeforePromotion(pinned[i], judgeVerdict, f.severity) } }] : []));
}

/** Read and parse a sealed JSON artifact, failing closed with an actionable message. */
export async function readJsonArtifact(artifactPath: string, label: string, parseErr: ParseError) {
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
 * The spec outcomes of the fixed sibling `spec-authority-verdict.json` of a judge verdict (ADR 0089). An absent sibling
 * gives null. An unreadable, invalid or identity-mismatched one fails closed. `findings` are the findings read only.
 *
 * The findings log reads the verdict here; `judge-pass` reads it through `enforceSpecAuthority`. Three differences
 * stay, because the log keeps the behavior it had before this module and only `judge-pass` feeds the fixer:
 * - no seal check here, so a seal mismatch refuses only in `judge-pass`;
 * - an absent verdict is accepted here, and `judge-pass` refuses it;
 * - the criterion ids come from the identity file, because this step gets no spec file.
 */
export async function readSiblingSpecOutcomes(findings: Json[], judgePath: string, identity: Json, order: Json, parseErr: ParseError) {
  const verdictPath = path.join(path.dirname(judgePath), "spec-authority-verdict.json");
  let raw;
  try {
    raw = await readFile(verdictPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return null;
    throw parseErr(`spec-authority verdict ${verdictPath} could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  let validated;
  try {
    validated = validateSpecAuthorityVerdict(withoutCopilotBodyDecision(JSON.parse(raw), order), {
      findingsCount: findings.length,
      clusterIds: findings.map((f: Json) => f?.clusterId),
      criterionIds: identity?.checkedCriteria,
    });
  } catch (error: any) {
    throw parseErr(`spec-authority verdict ${verdictPath} failed validation${error?.code ? ` [${error.code}]` : ""}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const key of ["specDigest", "headSha", "contentDigest"] as const) {
    if (validated[key] !== identity[key]) {
      throw parseErr(`spec-authority verdict ${verdictPath} ${key} ${JSON.stringify(validated[key])} does not match --spec-authority ${JSON.stringify(identity[key])} (fail closed)`);
    }
  }
  return specOutcomes(validated);
}

type SpecAuthorityOptions = {
  gate: string; headSha: string; specFile?: string; contentDigest?: string; specAuthorityVerdict?: string;
  priorApprovals?: string; carryForwardProof?: string; changedPaths?: string; coverageMap?: string;
};

/**
 * The immutable spec-authority gate of `judge-pass`, run when --spec-file is supplied.
 *
 * Derives the two revision identities on the live path via buildRevisionIdentity (so SPEC-AUTHORITY-REVISION-IDENTITIES'
 * collision/derivation checks run for a real gate): specDigest from the normalized spec, plus the reviewed headSha +
 * contentDigest. Then validates the judge's whole-spec authority verdict against those identities, the finding count
 * and the complete criterion set.
 *
 * When --prior-approvals is supplied, computes resolveCriterionInvalidation against the prior clean round's approval
 * record so a changed revision stales the right approvals (a new specDigest stales all; a fixer push stales affected
 * criteria, carrying an unaffected one forward only with positive proof).
 */
export async function enforceSpecAuthority(options: SpecAuthorityOptions, findings: Json[], resolvedRoot: string, order: Json, parseErr: ParseError) {
  if (options.specFile === undefined) return null;
  const spec = await readJsonArtifact(path.resolve(resolvedRoot, options.specFile), "--spec-file", parseErr);
  if (spec?.specKind === PR_SCOPE_SPEC_KIND && options.gate !== "review") {
    throw parseErr(`--spec-file has specKind "${PR_SCOPE_SPEC_KIND}", which only the review gate accepts; ${options.gate} requires a formal spec with acceptance criteria`);
  }
  let identity;
  let criterionIds;
  try {
    identity = buildRevisionIdentity({
      spec,
      headSha: options.headSha,
      // validateCliArgs required --content-digest with --spec-file.
      contentDigest: options.contentDigest!,
    });
    criterionIds = specCriterionIds(spec);
  } catch (error) {
    throw parseErr(`--spec-file / revision identities invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const { specDigest, headSha, contentDigest } = identity;
  const verdict = await readJsonArtifact(
    path.resolve(resolvedRoot, options.specAuthorityVerdict!), // required with --spec-file
    "--spec-authority-verdict",
    parseErr,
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

  // Criterion-scoped invalidation across re-entry: when a prior clean round's
  // approval record is supplied, resolve which approvals survive this revision.
  let invalidation = null;
  let criterionCoverageUsed;
  if (options.priorApprovals !== undefined) {
    const prior = await readJsonArtifact(path.resolve(resolvedRoot, options.priorApprovals), "--prior-approvals", parseErr);
    // Fail closed on a malformed durable record — a non-array approvedCriteria
    // must not silently degrade to a no-op invalidation.
    if (!Array.isArray(prior?.approvedCriteria)) {
      throw new Error("--prior-approvals record is malformed: approvedCriteria must be an array (fail closed)");
    }
    let carryForwardProof = {};
    if (options.carryForwardProof !== undefined) {
      carryForwardProof = await readJsonArtifact(path.resolve(resolvedRoot, options.carryForwardProof), "--carry-forward-proof", parseErr);
    }
    // ADR 0061 AC7: when the changed-content->criteria producer's
    // inputs are BOTH supplied, use it to narrow affectedCriteria instead of the
    // all-stale fallback. An UNCERTAIN result (some changed path matched no
    // criterion's coverage) still fails closed to all-stale, but now against the
    // FULL prior-approved set rather than an unconditional empty array — a
    // strict improvement, never a loosening (ADR 0061 decision 4).
    let affectedCriteria: string[] = [];
    if (options.changedPaths !== undefined && options.coverageMap !== undefined) {
      const changedPaths = await readJsonArtifact(path.resolve(resolvedRoot, options.changedPaths), "--changed-paths", parseErr);
      const coverageMap = await readJsonArtifact(path.resolve(resolvedRoot, options.coverageMap), "--coverage-map", parseErr);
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

  const { remediationScopes, humanDecisionIndices, findingConflictIndices, remediationConflictIndices } = specOutcomes(validated);
  return {
    specDigest,
    headSha,
    contentDigest,
    criterionIds,
    remediationScopes,
    outcomeCounts: validated.outcomeCounts,
    humanDecisionRequired: validated.humanDecisionRequired,
    humanDecisionIndices,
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
export async function writeApprovalsRecord(approvalsPath: string, specAuthority: NonNullable<Awaited<ReturnType<typeof enforceSpecAuthority>>>, roundClean: boolean) {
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
