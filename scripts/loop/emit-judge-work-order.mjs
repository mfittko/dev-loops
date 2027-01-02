#!/usr/bin/env node
/**
 * Judge role of the work-order pull protocol (ADR 0106): the deterministic
 * producer of the judge's work order and the `judge` role adapter that
 * pull-work-order.mjs selects by the ref's `judge:` prefix. Serializer, envelope,
 * reader and receipt stay in _work-order-protocol.mjs.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { rethrowParseArgsError } from "@dev-loops/core/cli/primitives";
import { fileURLToPath } from "node:url";
import { loadDevLoopConfigStrict, resolveGateConfig } from "@dev-loops/core/config";
import { GATE_CONFIG_KEY } from "@dev-loops/core/loop/gate-fanin";
import { resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { sha256Hex } from "@dev-loops/core/loop/review-dispatch-plan";
import { SPEC_AUTHORITY_VERDICT_SCHEMA, computeSpecDigest, specCriterionIds, stampSpecAuthorityIdentity } from "@dev-loops/core/loop/spec-authority";
import { formatCliError, isDirectCliRun, readJsonIfExists as readJson } from "../_core-helpers.mjs";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, preflightJqFilter } from "../lib/jq-output.mjs";
import { WorkOrderRefusal, materializationHash, publishExecution, registerWorkOrderRole, renderTemplatePullRead, workOrderDigest } from "../github/_work-order-protocol.mjs";
import { assertContextReads, pinRoleTemplate } from "../github/_role-template.mjs";
import { buildGateArtifactPath, buildGateContextPath, buildLogPath, repoSlugFor } from "../github/_gate-artifact-paths.mjs";
import { PR_BODY_ABSENT_SENTINEL, isInRoundRewrite, listPriorActItems, readClosedPriorRoundLogs, renderPrBodyRead } from "../github/write-gate-context.mjs";
import { viewPr } from "../github/view-pr.mjs";
import { viewIssue } from "../github/view-issue.mjs";
import { isTrustedAssociation } from "@dev-loops/core/github/comment-trust";
import { latestResultsBody } from "@dev-loops/core/loop/refinement-grill-state";
import { copilotBodyJudgePath } from "../github/_copilot-body-disposition.mjs";
import { SECOND_MODEL_ANGLE, SECOND_MODEL_RULE, findSecondModelResult } from "../github/_second-model-review.mjs";
import { findRetirementAfter } from "../github/pull-work-order.mjs";
import { ANY_SCOPE } from "@dev-loops/core/loop/gate-round-retirement";
import { OUT_OF_BAND_WRITE, readSealed } from "../github/_gate-artifact-seal.mjs";
import { gitEnvNoDirOverrides, resolveGateArtifactTmpRoot, resolveLedgerCheckouts, resolveRepoRoot } from "./_repo-root-resolver.mjs";
import { extractSection } from "@dev-loops/core/loop/markdown-sections";
import { draftDigest, duplicateCandidates, findTriageVerdict, parseIssueDraft, readTriageComments, searchFiledIssues } from "@dev-loops/core/loop/issue-triage";
import { SLICE_LINKAGE_SENTENCE, sliceLinkageIssues } from "./_slice-linkage.mjs";
import { isThreadsCapture } from "./_fixer-admission.mjs";
import { OperatorFocusRefusal, deferredFingerprints, operatorFocusDigestEntry, readOperatorFocusFile, rejectedFingerprints, renderOperatorFocusSection } from "./_operator-focus.mjs";
import { isFindingsLogName, parseFindingMarker, resolveGateRound } from "../github/_gate-finding-surface.mjs";
import { RULE_ID_CITATION_RE, ruleOwnerIndex } from "../docs/validate-rule-ownership.mjs";
import { loadKnownRuleIds } from "../lib/known-rule-ids.mjs";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";

const USAGE = `Usage: emit-judge-work-order.mjs --repo <owner/name> --pr <n> --gate <gate> --head-sha <sha> --findings-file <ledger> --spec-file <spec> --identity-file <identity> [--prior-verdict <path>]... [--harness <claude|pi|codex>] [--round <n>] [--tmp-root <path>] [--operator-focus-file <path>]
   or: emit-judge-work-order.mjs --repo <owner/name> --pr <n> --head-sha <sha> --threads-file <capture> --spec-file <spec> --identity-file <identity> [--harness <claude|pi|codex>] [--tmp-root <path>] [--operator-focus-file <path>]
Thread mode (--threads-file, EXTERNAL-REVIEW-JUDGE-BEFORE-FIX) judges the external threads of a capture-review-threads --unresolved --bodies file before the fixer: every thread whose root comment carries no dev-loops:finding marker. It writes the order under <tmp-root>/gate-judge/<repo-slug>/pr-<N>/external_threads-<headSha>/ with one verdict outputRef, and takes no --gate, --findings-file, --prior-verdict or --round. With no such thread it writes nothing and prints { ok, judgeSkipped: true }. apply-thread-judge.mjs applies the verdict.
   or: emit-judge-work-order.mjs --repo <owner/name> --triage-issue <n> [--harness <claude|pi|codex>] [--tmp-root <path>]
Triage mode (--triage-issue, ARTIFACT-TRIAGE-START-ORDER) asks the judge for the verdict of one issue. The order pins the title, the body and the level definitions, leaves out the labels and the milestone, and writes under <tmp-root>/gate-judge/<repo-slug>/issue-<n>/issue_triage-<checkout head>/. An issue with a verdict refuses with verdict_exists. \`issue triage --record\` posts the verdict.
   or: emit-judge-work-order.mjs --repo <owner/name> --triage-draft <draft.json> [--harness <claude|pi|codex>] [--tmp-root <path>]
Draft triage (--triage-draft) runs the duplicate search for one draft {title, body, milestone?} before it is filed. The order also pins the candidates, carries the number 0 and the draft digest, and writes under <tmp-root>/gate-judge/<repo-slug>/issue-0/issue_triage-<digest>/. A failed search refuses with search_failed. \`issue create\` reads the verdict.
Derives the judge's work order from the round's authoritative inputs: the consolidated
ledger (consolidate-fanin --ledger-out), the structured spec and identity stamp
(spec-context.mjs --spec-out/--identity-out), the gate-context evidence and pr-body reads and the
prior-round judge verdicts. It writes the immutable work order under
<tmp-root>/gate-judge/<repo-slug>/pr-<N>/<gate>-<headSha>/ and prints
{ ok, workOrderRef, workOrderDigest, executionIdentity, dispatchPrompt, planPath }.
A completed second-model result of a draft_gate head is pinned as a second-model read (ADR 4177).
On a well-formed empty ledger with no pinned Copilot body and no second-model finding it writes nothing and prints { ok, judgeSkipped, scopeDrift, nextStep } (GATE-EXEC-JUDGE-PHASE, ADR 0302).
The work order's two verdict outputRefs sit under that directory's <roundId>/ segment.
--harness overrides the harness resolved from the environment (CLAUDECODE, CODEX_THREAD_ID, else pi); claude or pi omits the Codex-only setup paragraph from the work order, codex keeps it. A coordinator that dispatches a judge to a harness other than its own must pass --harness.
Without --prior-verdict the producer derives the prior verdicts: for each closed prior-round ledger of this gate (a head other than --head-sha, oldest first) whose roundIdentity.judgeExecution is set, it pins that execution's judge-verdict.json from the first listed checkout that holds it. A first round pins none. An unreadable prior ledger refuses and names it; a verdict no listed checkout holds refuses with prior_verdict_unresolvable and an operator: recovery: --prior-verdict replaces the whole derivation, so the operator passes one per prior ledger that stamps a judgeExecution, with the verdict path gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/judge-verdict.json or, when that file no longer exists, the ledger file itself. An unreadable prior ledger carries an operator: recovery too: quarantine-gate-findings-log.mjs --prev-head <head> for a live ledger with invalid JSON, or --prior-verdict as above; for an unreadable ledger that quarantine does not move, pass the first file that exists: a judge-verdict.json under gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/, the ledger file itself when it is valid JSON, or gate-fanin/<repo-slug>/pr-<N>/<gate>-<head>/ledger.json. The orchestrator writes the approved --prior-verdict paths into the round text of the operator focus file with the --gate and --head-sha of the refused run and resumes; the paths apply to that run only, and a later head derives them again. A round with no findings and no pinned Copilot body and no second-model finding skips before the derivation, so it never refuses on a prior ledger. Any --prior-verdict replaces the derivation.
A pinned judge-verdict.json also pins the spec-authority-verdict.json beside it when that file exists.
--tmp-root must be a listed checkout's tmp directory (the default is <checkout root>/tmp).
Dispatch the judge with the compact dispatchPrompt only; each run supersedes the
previous emission for this PR and gate at any head. The only operator input is --operator-focus-file, a JSON file { round?: string, items?: [...] } whose round
renders as a bounded, sanitized "Operator focus" section and is pinned by the digest (GATE-EXEC-OPERATOR-FOCUS). Items are validated; a fingerprint item with the decision "defer" or one that starts with "reject:" is listed in the work order as "operatorDeferred" or "operatorRejected", and a repeat of it that the judge binds through "resurfaces" takes that disposition.
It accepts no other brief or summary input. When the body holds exactly one closing reference and its number is named by a reopen line in the body or spec Non-goals, the work order carries "sliceLinkage" and "sliceLinkageIssues" (SPEC-SLICE-PR-KEEPS-CLOSING-REF) and renders it.
The work order pins its role template, stored under <tmp-root>/role-templates/, and names the bound template pull as its first required read (ADR 2482); acceptance needs the template receipt too.
The pinned pr-body read must match the live PR body (GATE-EXEC-BODY-ONLY-RERUN); a body edited after the round refuses with pr_body_stale and names both digests, so rebuild the round context. A live PR body that cannot be read refuses with pr_body_unreadable, because the pin cannot be compared.
When the gate context's scope.acceptanceCriteria is exactly #<n>, the work order also pins a grill-results read: the latest trusted "🔬 Grill / refinement results" comment of that issue (OWNER, MEMBER, COLLABORATOR or the viewer; a trust.reviewers login never counts), written to <roundId>/grill-results.md. It is absent for any other scope value or when the issue has no such comment. Issue comments that cannot be read refuse with grill_results_unreadable and write no plan; rerun the emitter at the same head once GitHub is reachable, or rebuild the round context with write-gate-context.mjs for a deleted, transferred or inaccessible issue, and drop or correct --acceptance-criteria when you supplied it.
Exit codes: 0 emitted, 1 refused (missing or inconsistent source), 2 usage/IO error, 3 comment trust config refused (stderr JSON with a state field).`;

// ref = judge:<owner/repo>#<pr>:<gate>:<headSha>:<roundId>; executionIdentity = roundId.
const JUDGE_REF_RE = /^judge:([^/\s#]+\/[^/\s#]+)#(\d+):([a-z_]+):([0-9a-f]{40}|[0-9a-f]{64}):(j(\d+)-[0-9a-f]+)$/;
// Pinned judge contracts: the work order digest changes when either changes.
export const JUDGE_CONTRACTS = ["agents/judge.agent.md", "skills/docs/spec-authority-contract.md"];
const PACKAGE_ROOT = new URL("../../", import.meta.url);
// The gate segment of a thread-mode ref and directory. It gates nothing, so GATE_NAMES does not hold it.
const THREAD_JUDGE_GATE = "external_threads";
// The same for a triage-mode order. Its ref carries the issue number and the checkout head.
const TRIAGE_JUDGE_GATE = "issue_triage";
const LEVELS_DOC = "skills/docs/artifact-authority-contract.md";

// The directory of a judge order that gates nothing: a PR's threads, or one issue.
function threadJudgeDir({ repo, pr, headSha, tmpRoot = "tmp", gate = THREAD_JUDGE_GATE }) {
  const [flag, kind] = gate === TRIAGE_JUDGE_GATE ? ["--triage-issue", "issue"] : ["--pr", "pr"];
  // The number 0 names the triage order of a draft, which carries the draft digest in place of the checkout head.
  const draftOrder = gate === TRIAGE_JUDGE_GATE && String(pr) === "0" && /^[0-9a-f]{64}$/.test(headSha);
  if (!draftOrder && !/^[1-9]\d*$/.test(String(pr))) throw new Error(`${flag} ${JSON.stringify(pr)} is not a positive integer`);
  return path.join(tmpRoot, "gate-judge", repoSlugFor(repo), `${kind}-${pr}`, `${gate}-${headSha}`);
}

/**
 * The registered rule IDs the findings ledger cites, each with its rule paragraph and owning doc (the file that carries
 * its `<!-- rule: ID -->` marker), so the judge reads the rule text without searching the oversize contract.
 */
async function citedRulesFor(findingsValue) {
  const known = loadKnownRuleIds();
  const ids = [...new Set(JSON.stringify(findingsValue).match(RULE_ID_CITATION_RE) ?? [])].filter((id) => known.has(id)).sort();
  if (ids.length === 0) return [];
  const owners = await ruleOwnerIndex(fileURLToPath(PACKAGE_ROOT));
  return ids.filter((id) => owners.has(id)).map((id) => ({ id, ...owners.get(id) }));
}

const renderCitedRules = (rules = []) => rules.length === 0 ? "" : `## Cited rules

| Rule | Doc | Text |
| --- | --- | --- |
${rules.map((rule) => `| \`${rule.id}\` | ${rule.doc} | ${rule.text.replaceAll("|", "\\|")} |`).join("\n")}

`;

const livePrBody = async ({ repo, pr }) => (await viewPr({ repo, pr, fields: "body" })).pr.body;

const liveIssueComments = async ({ repo, issue }) => (await viewIssue({ repo, issue, fields: "comments" })).issue.comments ?? [];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const judgeDir = ({ repo, pr, gate, headSha, tmpRoot }) => (gate === THREAD_JUDGE_GATE || gate === TRIAGE_JUDGE_GATE
  ? threadJudgeDir({ repo, pr, headSha, tmpRoot, gate })
  : buildGateArtifactPath({ repo, pr, gate, headSha, tmpRoot, dir: "gate-judge" }));

// The existing operator focus file carries the operator's --prior-verdict paths to the coordinator that runs the emitter.
const priorVerdictCarrier = (gate, headSha) => `The orchestrator writes the approved --prior-verdict paths into the round text of the operator focus file (--operator-focus-file) together with this run's --gate ${gate} and --head-sha ${headSha}, and then resumes. The paths apply to this run only: a later head derives the paths again.`;

class Refusal extends Error {
  constructor(message, refusal, recovery) {
    super(message);
    if (refusal) this.refusal = refusal;
    if (recovery) this.recovery = recovery;
  }
}

/**
 * The judge verdicts of the closed prior rounds, oldest first: for each clean or findings_present ledger of this gate at another head
 * (retained rounds included, as `gate prior-heads` reads them), the `judge-verdict.json` that its stamped `judgeExecution` names, found in
 * the first listed checkout that holds it. A ledger with no stamped execution (unjudged or judgeSkipped) pins nothing; the first round has no ledger.
 */
async function derivePriorVerdictPaths({ repo, pr, gate, headSha, checkoutRoot, cwd }) {
  const unreadable = [];
  const rounds = await readClosedPriorRoundLogs({ repo, pr, gate, headSha, tmpRoot: resolveGateArtifactTmpRoot(checkoutRoot) }, { repoRoot: checkoutRoot, withPaths: true, onUnreadable: (name) => unreadable.push(name) });
  if (unreadable.length > 0) {
    const ledgerDir = path.dirname(path.resolve(checkoutRoot, buildLogPath({ repo, pr, gate, headSha, tmpRoot: resolveGateArtifactTmpRoot(checkoutRoot) })));
    throw new Refusal(`prior-round ledger(s) ${unreadable.join(", ")} are unreadable, so the prior judge verdicts cannot be derived`, undefined, `operator: hand back, and delete or hand-edit no ledger in ${ledgerDir}. The operator runs scripts/github/quarantine-gate-findings-log.mjs with --prev-head <that head> for a live ledger (<name>-<sha>.json) that holds invalid JSON, or passes --prior-verdict <path> for each prior ledger that stamps a judgeExecution (it replaces the whole derivation). For an unreadable ledger that quarantine does not move, the operator passes as --prior-verdict the first file that exists: a judge-verdict.json under gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/, the ledger file itself when it is valid JSON, or gate-fanin/<repo-slug>/pr-<N>/<gate>-<head>/ledger.json. ${priorVerdictCarrier(gate, headSha)}`);
  }
  const checkoutTmps = resolveLedgerCheckouts(cwd).map((root) => path.join(root, "tmp"));
  const found = [];
  for (const { log, ledgerPath } of rounds) {
    const execution = log.roundIdentity?.judgeExecution;
    if (typeof execution !== "string" || !/^j\d+-[0-9a-f]+$/.test(execution)) continue;
    const verdict = checkoutTmps.map((tmp) => path.resolve(judgeDir({ repo, pr, gate, headSha: log.headSha.trim().toLowerCase(), tmpRoot: tmp }), execution, "judge-verdict.json")).find((candidate) => existsSync(candidate));
    if (!verdict) throw new Refusal(`the ledger ${ledgerPath} names judge execution ${execution}, but no listed checkout holds its judge-verdict.json`, "prior_verdict_unresolvable", `operator: hand back. The operator passes one --prior-verdict for each prior ledger that stamps a judgeExecution (it replaces the whole derivation, so ${log.headSha} is not the only one): the path gate-judge/<repo-slug>/pr-<N>/<gate>-<head>/<judgeExecution>/judge-verdict.json under the tmp of the checkout that holds it, or the ledger file itself when that verdict no longer exists. A ledger with no judgeExecution needs none. ${priorVerdictCarrier(gate, headSha)}`);
    found.push(verdict);
  }
  return found;
}

async function readSource(kind, filePath) {
  // The findings ledger is a sealed artifact: verify its bytes before pinning them.
  const reader = kind === "findings" ? async () => Buffer.from(await readSealed(filePath), "utf8") : () => readFile(filePath);
  const bytes = await reader().catch((error) => {
    if (error?.code === OUT_OF_BAND_WRITE) throw new Refusal(error.message);
    return null;
  });
  const copilotBodyKind = kind === "copilot-body-feedback";
  if (bytes === null && copilotBodyKind) throw new Refusal(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: required judge source ${kind} is missing or unreadable: ${filePath}`);
  if (bytes === null) throw new Refusal(`required judge source ${kind} is missing or unreadable: ${filePath}`);
  return { read: { kind, path: filePath, sha256: sha256(bytes), bytes: bytes.length, required: true, before: "judgment" }, bytes };
}

function parseSource({ read, bytes }) {
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw new Refusal(`required judge source ${read.kind} is not JSON: ${read.path}`); }
}

const pinnedContracts = () => Promise.all(JUDGE_CONTRACTS.map(async (rel) => ({ path: rel, digest: sha256(await readFile(new URL(rel, PACKAGE_ROOT))) })));

// The context renders only its own fields; the procedure lives in the role template (ADR 2482).
export function renderWorkOrder(workOrder, executionIdentity) {
  // The Cited rules table above holds the rule text; the JSON block prints only {id, doc} (plan.workOrder keeps the text).
  const printed = workOrder.citedRules ? { ...workOrder, citedRules: workOrder.citedRules.map(({ id, doc }) => ({ id, doc })) } : workOrder;
  return `# Judge work order (ADR 0106)

${renderTemplatePullRead(workOrder.roleTemplate, executionIdentity)}${renderOperatorFocusSection(workOrder.operatorFocus)}${renderCitedRules(workOrder.citedRules)}## Work order

\`\`\`json
${JSON.stringify(printed, null, 2)}
\`\`\`
`;
}

/**
 * Emit one judge work order. Returns the plan record written beside it. Throws
 * Refusal on a missing or inconsistent source. `roundId` is injectable for tests.
 */
export async function emitJudgeWorkOrder({ repo, pr, gate, headSha, findingsFile, specFile, identityFile, priorVerdicts = [], round = null, harness, operatorFocusFile, env = process.env, cwd = process.cwd(), tmpRoot, fetchLivePrBody = livePrBody, fetchIssueComments = liveIssueComments, roundId = `j${Date.now()}-${randomBytes(4).toString("hex")}` }) {
  harness = checkHeadAndHarness(headSha, harness, env);
  if (round !== null && !(Number.isInteger(round) && round > 0)) {
    throw Object.assign(new Refusal(`--round must be a positive integer, got ${round}`), { refusal: "invalid_round" });
  }
  // Anchor at the checkout root, never a cwd subdirectory the pull and write guard never scan.
  const checkoutRoot = resolveRepoRoot(cwd);
  const { config } = await loadDevLoopConfigStrict({ repoRoot: checkoutRoot });
  // The round counts this gate's local findings-log ledgers (main-anchored, as close-gate-findings reads them) plus this head.
  // The judge runs before this head's ledger is written, so add one when it is absent. An explicit --round wins.
  if (round === null) {
    const ledgerTmpRoot = resolveGateArtifactTmpRoot(checkoutRoot);
    const resolved = await resolveGateRound({ repo, pr, gate, headSha, reviews: [], issueComments: [], tmpRoot: ledgerTmpRoot, repoRoot: checkoutRoot });
    const currentLedger = path.resolve(checkoutRoot, buildLogPath({ repo, pr, gate, headSha, tmpRoot: ledgerTmpRoot }));
    const names = (await readdir(path.dirname(currentLedger)).catch(() => [])).filter((name) => isFindingsLogName(gate, name));
    // The live current-head ledger counts only when the writer will retain it (the shared isInRoundRewrite predicate).
    let rewrite = false;
    if (names.includes(path.basename(currentLedger))) {
      try { rewrite = isInRoundRewrite(JSON.parse(await readSealed(currentLedger))); } catch (err) { if (err?.code === OUT_OF_BAND_WRITE) throw err; }
    }
    const prior = names.length - (rewrite ? 1 : 0);
    round = Math.max(resolved, prior + 1);
  }
  tmpRoot ??= path.join(checkoutRoot, "tmp");
  const abs = (p) => path.resolve(cwd, p);
  const dir = path.resolve(judgeDir({ repo, pr, gate, headSha, tmpRoot }));
  const findings = await readSource("findings", abs(findingsFile));
  const { spec, identitySource, identity, specDigest } = await readSpecSources({ specFile: abs(specFile), identityFile: abs(identityFile), headSha });
  // The PR declared scope and the diff reach the judge through the round's evidence read.
  const context = await readJson(abs(buildGateContextPath({ repo, pr, gate, headSha, tmpRoot })));
  const evidenceRead = context?.requiredReads?.find((read) => read?.kind === "evidence");
  if (!evidenceRead) throw new Refusal(`no gate-context evidence read for ${gate} at ${headSha}; pass the --tmp-root the round's context was written with, or run write-gate-context.mjs for this round first`);
  // write-gate-context records the evidence path relative to the checkout that owns tmpRoot (<checkout>/tmp).
  const evidence = await readSource("evidence", path.resolve(path.dirname(abs(tmpRoot)), evidenceRead.path));
  if (evidence.read.sha256 !== evidenceRead.sha256) throw new Refusal(`gate-context evidence ${evidenceRead.path} changed since the round was built; rebuild the round context`);
  // The PR body is a separate round-bound read; it must still be the live body, and the emitter never refreshes the pin.
  const prBodyRead = context?.requiredReads?.find((read) => read?.kind === "pr-body");
  if (!prBodyRead) throw new Refusal(`no gate-context pr-body read for ${gate} at ${headSha}; rebuild the round context with write-gate-context.mjs`);
  const prBody = await readSource("pr-body", path.resolve(path.dirname(abs(tmpRoot)), prBodyRead.path));
  if (prBody.read.sha256 !== prBodyRead.sha256) throw new Refusal(`gate-context pr-body ${prBodyRead.path} changed since the round was built; rebuild the round context`);
  let liveBody;
  try {
    liveBody = await fetchLivePrBody({ repo, pr });
  } catch (err) {
    throw Object.assign(new Refusal(`GATE-EXEC-BODY-ONLY-RERUN: the live PR body could not be read (${err.message}); the pinned pr-body ${prBodyRead.path} cannot be compared`), { refusal: "pr_body_unreadable" });
  }
  const liveSha256 = sha256(renderPrBodyRead(liveBody));
  if (liveSha256 !== prBody.read.sha256) {
    throw Object.assign(new Refusal(`GATE-EXEC-BODY-ONLY-RERUN: the pinned pr-body ${prBodyRead.path} has sha256 ${prBody.read.sha256}, but the live PR body has sha256 ${liveSha256}; rebuild the round context with write-gate-context.mjs at this head`), { refusal: "pr_body_stale" });
  }
  const priors = [];
  const priorSpecVerdicts = [];
  const pinPriors = async (paths) => {
    for (const prior of paths) {
      priors.push(await readSource("prior-judge-verdict", prior));
      // The prior round's spec-authority verdict sits beside its judge verdict; it shows the verdict shape and the prior outcomes.
      const sibling = path.join(path.dirname(prior), "spec-authority-verdict.json");
      if (path.basename(prior) === "judge-verdict.json" && existsSync(sibling)) priorSpecVerdicts.push(await readSource("prior-spec-authority-verdict", sibling));
    }
  };
  // An explicit --prior-verdict is validated here and replaces the derivation; the derivation runs after the zero-finding skip below.
  await pinPriors(priorVerdicts.map(abs));
  // The detector's derived file is pinned when it exists.
  const derivedBodyFile = copilotBodyJudgePath({ tmpRoot: resolveGateArtifactTmpRoot(checkoutRoot), repo, pr, headSha });
  const bodyFile = existsSync(derivedBodyFile) ? derivedBodyFile : null;
  const copilotBody = bodyFile ? await readSource("copilot-body-feedback", bodyFile) : null;
  if (copilotBody) {
    let parsedBody = null;
    try { parsedBody = JSON.parse(copilotBody.bytes.toString("utf8")); } catch { /* refused below */ }
    if (typeof parsedBody?.angle !== "string" || !Array.isArray(parsedBody?.findings)) throw new Refusal(`GATE-EXEC-COPILOT-BODY-TO-JUDGE: ${bodyFile} is not JSON with an angle and a findings array`);
  }
  // The judge pass appends the pinned finding after the findings read, so its cluster id is the array index of the first appended finding (the read length; 0 for an empty read).
  const findingsRead = parseSource(findings);
  const copilotBodyClusterId = (Array.isArray(findingsRead) ? findingsRead : findingsRead?.findings ?? []).length;
  // Read before the skip check so a bad --operator-focus-file refuses on both branches.
  const focusFile = await readOperatorFocusFile(operatorFocusFile ? abs(operatorFocusFile) : undefined);
  const operatorFocus = focusFile?.round !== undefined ? { round: focusFile.round } : null;
  const operatorDeferred = [...deferredFingerprints(focusFile)].sort();
  const operatorRejected = [...rejectedFingerprints(focusFile)].sort();
  // ADR 4177: a completed second-model result of this draft_gate head is its own read; its findings follow the Copilot cluster.
  const secondResult = gate === "draft_gate" ? findSecondModelResult({ repo, pr, headSha }, checkoutRoot) : null;
  const secondModel = secondResult?.status === "completed" ? await readSource("second-model", secondResult.resultPath) : null;
  if (secondModel) secondModel.read.angle = SECOND_MODEL_ANGLE;
  const secondStart = copilotBodyClusterId + (copilotBody ? parseSource(copilotBody).findings.length : 0);
  const secondModelClusterIds = (secondModel ? parseSource(secondModel).findings : []).map((_finding, i) => secondStart + i);
  // A well-formed empty ledger with no pinned Copilot body or second-model finding has nothing to dispose (GATE-EXEC-JUDGE-PHASE); write no plan, work order or index entry.
  const ledgerFindings = Array.isArray(findingsRead) ? findingsRead : findingsRead?.findings;
  if (Array.isArray(ledgerFindings) && ledgerFindings.length === 0 && !copilotBody && secondModelClusterIds.length === 0) {
    return {
      judgeSkipped: { reason: "no_findings", specDigest },
      scopeDrift: { verdict: "within_scope", derivedFrom: "spec_identity", rationale: "The round has no findings and the spec identity pins the spec digest, so no drift is recorded.", driftedAreas: [] },
      nextStep: "Dispatch no judge, run no judge-pass, and write the findings log without --judge-verdict.",
    };
  }
  // A skipped round pins nothing, so a missing or unreadable prior ledger never blocks it.
  if (priorVerdicts.length === 0) await pinPriors(await derivePriorVerdictPaths({ repo, pr, gate, headSha, checkoutRoot, cwd }));
  // The grill decisions of the single same-repository linked issue (`#<n>` only). A grill decision has authority, so a configured trust.reviewers login never sources it (ADR 0290).
  let grillResults = null;
  const ac = context?.scope?.acceptanceCriteria;
  const linkedIssue = typeof ac === "string" ? /^#(\d+)$/.exec(ac)?.[1] : undefined;
  if (linkedIssue) {
    let comments;
    try {
      comments = await fetchIssueComments({ repo, issue: Number(linkedIssue) });
    } catch (err) {
      throw Object.assign(new Refusal(`the comments of linked issue #${linkedIssue} could not be read (${err.message}); rerun the emitter at the same head once GitHub is reachable, or, for a deleted, transferred or inaccessible issue, rebuild the round context with write-gate-context.mjs and drop or correct --acceptance-criteria when you supplied it`), { refusal: "grill_results_unreadable" });
    }
    const body = latestResultsBody(comments.filter((comment) => comment?.viewerDidAuthor === true || isTrustedAssociation(comment?.authorAssociation)));
    if (body !== null) {
      // Per-roundId file: each emission uses a fresh roundId, so this file is never rewritten.
      const grillFile = path.join(dir, roundId, "grill-results.md");
      await mkdir(path.dirname(grillFile), { recursive: true });
      await writeFile(grillFile, body);
      grillResults = await readSource("grill-results", grillFile);
    }
  }
  // Slice linkage arms from the sha-verified pr-body read. An empty body is the absence sentinel line and arms nothing.
  const prBodyText = prBody.bytes.toString("utf8").replace(/\n$/, "");
  const linkageIssues = sliceLinkageIssues(parseSource(spec).nonGoals, prBodyText === PR_BODY_ABSENT_SENTINEL ? "" : prBodyText, repo);
  const contracts = await pinnedContracts();
  // The Codex setup section prints unless the emitter named a Claude or Pi run.
  const roleTemplate = await pinRoleTemplate({ role: "judge", tmpRoot, keys: ["claude", "pi"].includes(harness) ? [] : ["harness:codex"] });
  const workOrder = {
    role: "judge",
    roleTemplate,
    target: { repo, pr: Number(pr) },
    operation: "judge",
    roundIdentity: { gate, headSha },
    headSha,
    harness,
    // Judge inputs, never a deferral rule: the gate round and the medium fix window. The judge decides act, defer or reject for every cluster in every round.
    round,
    mediumFixWindow: resolveGateConfig(config, GATE_CONFIG_KEY[gate] ?? "preApproval").mediumFixWindow,
    // Act items of the closed prior rounds. A cluster that repeats one sets `resurfaces` to its fingerprint; every other act item is new.
    // A closure round carries its own list in the context (it may come from another --tmp-root); copy it rather than re-reading this checkout's history.
    ...(copilotBody ? { copilotBodyClusterId } : {}),
    ...(secondModelClusterIds.length > 0 ? { secondModelClusterIds, secondModelRule: SECOND_MODEL_RULE } : {}),
    priorActItems: Array.isArray(context?.scope?.closureRound?.priorActItems)
      ? context.scope.closureRound.priorActItems
      : await listPriorActItems({ repo, pr, gate, headSha, tmpRoot: resolveGateArtifactTmpRoot(checkoutRoot) }, { repoRoot: checkoutRoot }),
    // GATE-EXEC-ROUND-CAP: the one past-cap closure round (the gate context records scope.closureRound).
    ...(context?.scope?.closureRound ? { closureRound: true } : {}),
    ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}),
    // GATE-EXEC-OPERATOR-FOCUS: the act items the operator decided; judge-pass and the log writer coerce a `resurfaces` repeat of one.
    ...(operatorDeferred.length > 0 ? { operatorDeferred } : {}),
    ...(operatorRejected.length > 0 ? { operatorRejected } : {}),
    ...(linkageIssues.length > 0 ? { sliceLinkage: SLICE_LINKAGE_SENTENCE, sliceLinkageIssues: linkageIssues } : {}),
    configSha256: sha256(JSON.stringify(config ?? {})),
    authority: {
      specDigest,
      contentDigest: identity.contentDigest,
      checkedCriteria: identity.checkedCriteria,
      findingsDigest: sha256Hex(parseSource(findings)),
      priorVerdictDigests: priors.map((prior) => sha256Hex(parseSource(prior))),
    },
    contracts,
    citedRules: await citedRulesFor(findingsRead),
    requiredReads: [findings.read, spec.read, identitySource.read, evidence.read, prBody.read, ...priors.map((prior) => prior.read), ...priorSpecVerdicts.map((prior) => prior.read), ...(copilotBody ? [copilotBody.read] : []), ...(secondModel ? [secondModel.read] : []),...(grillResults ? [grillResults.read] : [])],
    // Per-round paths: a superseded round's late verdict never lands where this round's is read.
    outputRefs: [path.join(dir, roundId, "judge-verdict.json"), path.join(dir, roundId, "spec-authority-verdict.json")],
    outputSchemas: {
      "spec-authority-verdict.json": SPEC_AUTHORITY_VERDICT_SCHEMA,
      "judge-verdict.json": "the relevance verdict shape in the Output section of the judge role template",
    },
    suggestedReads: [],
    executionRules: { contract: fileURLToPath(new URL("agents/judge.agent.md", PACKAGE_ROOT)) },
  };
  return publishJudgePlan({ workOrder, dir, tmpRoot, checkoutRoot, repo, pr, gate, headSha, roundId });
}

function checkHeadAndHarness(headSha, harness, env) {
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)) throw new Refusal(`--head-sha must be a full 40- or 64-char lowercase SHA, got ${headSha}`);
  const resolved = harness ?? resolveRuntimeHarness(env);
  if (!["claude", "pi", "codex"].includes(resolved)) throw Object.assign(new Refusal(`--harness must be claude, pi or codex, got ${resolved}`), { refusal: "invalid_harness" });
  return resolved;
}

async function readSpecSources({ specFile, identityFile, headSha }) {
  const spec = await readSource("spec", specFile);
  const identitySource = await readSource("spec-identity", identityFile);
  const identity = parseSource(identitySource);
  const specDigest = computeSpecDigest(parseSource(spec));
  if (identity?.specDigest !== specDigest) throw new Refusal(`spec identity ${identityFile} pins specDigest ${identity?.specDigest}, but the spec file digests to ${specDigest}; re-run spec-context.mjs`);
  if (String(identity.headSha ?? "").toLowerCase() !== headSha.toLowerCase()) throw new Refusal(`spec identity ${identityFile} is for head ${identity.headSha}, not ${headSha}; re-run spec-context.mjs at the current head`);
  // The full stamp shape (content digest, whole-spec checkedCriteria) per the shared validator.
  let stamp;
  try { stamp = stampSpecAuthorityIdentity({}, identity).specAuthority; } catch (err) { throw new Refusal(`spec identity ${identityFile} is malformed (${err.message}); re-run spec-context.mjs`); }
  if (JSON.stringify(stamp.checkedCriteria) !== JSON.stringify(specCriterionIds(parseSource(spec)).sort())) throw new Refusal(`spec identity ${identityFile} checkedCriteria is not the spec's complete criterion set; re-run spec-context.mjs`);
  return { spec, identitySource, identity, specDigest };
}

async function publishJudgePlan({ workOrder, dir, tmpRoot, checkoutRoot, repo, pr, gate, headSha, roundId }) {
  assertContextReads("judge", workOrder, checkoutRoot);
  const identityTriple = {
    workOrderRef: `judge:${repo}#${pr}:${gate}:${headSha}:${roundId}`,
    workOrderDigest: workOrderDigest(workOrder),
    executionIdentity: roundId,
  };
  const text = renderWorkOrder(workOrder, roundId);
  const promptPath = path.join(dir, "work-orders", `${roundId}.md`);
  await mkdir(path.dirname(promptPath), { recursive: true });
  // Immutable per ref: a different payload never replaces an emitted work order.
  try {
    await writeFile(promptPath, text, { flag: "wx" });
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    if (await readFile(promptPath, "utf8") !== text) throw new Refusal(`work order ${identityTriple.workOrderRef} already exists with different content; emit a new reference instead`);
  }
  const dispatchPrompt = await publishExecution({ tmpRoot, identity: identityTriple });
  const plan = { ...identityTriple, roundId, materializationHash: materializationHash(text), promptPath, dispatchPrompt, workOrder };
  const planPath = path.join(dir, "judge-emit-plan.json");
  // Atomic: a concurrent pull never reads a half-written plan.
  const tempPath = `${planPath}.tmp-${roundId}`;
  await writeFile(tempPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  await rename(tempPath, planPath);
  return { ...plan, planPath };
}

/**
 * Emit the judge work order of a thread-mode pickup: the external threads of one capture are the findings.
 * Returns { judgeSkipped: true } and writes nothing when the capture holds no external thread.
 */
export async function emitThreadJudgeWorkOrder({ repo, pr, headSha, threadsFile, specFile, identityFile, harness, operatorFocusFile, env = process.env, cwd = process.cwd(), tmpRoot, roundId = `j${Date.now()}-${randomBytes(4).toString("hex")}` }) {
  harness = checkHeadAndHarness(headSha, harness, env);
  const checkoutRoot = resolveRepoRoot(cwd);
  const { config } = await loadDevLoopConfigStrict({ repoRoot: checkoutRoot });
  tmpRoot ??= path.join(checkoutRoot, "tmp");
  const abs = (p) => path.resolve(cwd, p);
  const capture = await readSource("threads", abs(threadsFile));
  const parsed = parseSource(capture);
  const ids = isThreadsCapture(parsed, repo, pr) ? parsed.threads.map((thread) => thread.threadId) : null;
  if (!ids || !ids.every((id) => typeof id === "string" && id !== "") || new Set(ids).size !== ids.length) {
    throw new Refusal(`threads file ${threadsFile} is not a github-sourced capture-review-threads --unresolved --bodies file for ${repo}#${pr}`, "invalid_threads_file", `dev-loops-run scripts/github/capture-review-threads.mjs --repo ${repo} --pr ${pr} --unresolved --bodies --output <path>`);
  }
  // Read before the skip check so a bad --operator-focus-file refuses on both branches.
  const focusFile = await readOperatorFocusFile(operatorFocusFile ? abs(operatorFocusFile) : undefined);
  const threads = parsed.threads.filter((thread) => !parseFindingMarker(thread.bodies[0]))
    .map(({ threadId, path: file, line, bodies }, index) => ({ index, threadId, path: file, line, bodies }));
  if (threads.length === 0) return { judgeSkipped: true };
  const { spec, identitySource, identity, specDigest } = await readSpecSources({ specFile: abs(specFile), identityFile: abs(identityFile), headSha });
  const focusRead = focusFile ? await readSource("operator-focus", abs(operatorFocusFile)) : null;
  const operatorFocus = focusFile?.round !== undefined ? { round: focusFile.round } : null;
  const dir = path.resolve(threadJudgeDir({ repo, pr, headSha, tmpRoot }));
  const workOrder = {
    role: "judge",
    roleTemplate: await pinRoleTemplate({ role: "judge", tmpRoot, keys: ["claude", "pi"].includes(harness) ? [] : ["harness:codex"] }),
    target: { repo, pr: Number(pr) },
    operation: "judge",
    threadMode: true,
    roundIdentity: { gate: THREAD_JUDGE_GATE, headSha },
    headSha,
    harness,
    checkoutRoot,
    threads,
    ...(operatorFocus ? { operatorFocus, ...operatorFocusDigestEntry(operatorFocus) } : {}),
    configSha256: sha256(JSON.stringify(config ?? {})),
    authority: { specDigest, contentDigest: identity.contentDigest, checkedCriteria: identity.checkedCriteria, findingsDigest: sha256Hex(parsed) },
    contracts: await pinnedContracts(),
    requiredReads: [capture.read, spec.read, identitySource.read, ...(focusRead ? [focusRead.read] : [])],
    outputRefs: [path.join(dir, roundId, "judge-verdict.json")],
    outputSchemas: { "judge-verdict.json": "the relevance verdict shape in the Output section of the judge role template, with a severity on every disposition (Thread mode)" },
    suggestedReads: [],
    executionRules: { contract: fileURLToPath(new URL("agents/judge.agent.md", PACKAGE_ROOT)) },
  };
  return publishJudgePlan({ workOrder, dir, tmpRoot, checkoutRoot, repo, pr, gate: THREAD_JUDGE_GATE, headSha, roundId });
}

const liveIssue = async ({ repo, issue }) => ({ ...(await viewIssue({ repo, issue, fields: "title,body" })).issue, comments: await readTriageComments({ repo, issue }) });

/** The four level bullets of ARTIFACT-PRIORITY-LEVELS; the label mapping text stays out of the order. */
async function priorityLevelDefinitions() {
  const section = extractSection(await readFile(new URL(LEVELS_DOC, PACKAGE_ROOT), "utf8"), "Priority levels") ?? "";
  const levels = section.split("\n").filter((line) => /^- P[0-3]:/.test(line));
  if (levels.length !== 4) throw new Refusal(`${LEVELS_DOC} does not hold the four level definitions of ARTIFACT-PRIORITY-LEVELS`, "levels_unreadable", "operator: reinstall the dev-loops package, then re-run this emit-judge-work-order.mjs command");
  return levels;
}

/**
 * Emit the triage order of one issue (ARTIFACT-TRIAGE-START-ORDER). It pins the title, the body and the level
 * definitions, and leaves out the labels and the milestone. An issue with a verdict of a trusted author gets no order.
 */
export async function emitTriageJudgeWorkOrder({ repo, issue, harness, env = process.env, cwd = process.cwd(), tmpRoot, fetchIssue = liveIssue, roundId = `j${Date.now()}-${randomBytes(4).toString("hex")}` }) {
  const checkoutRoot = resolveRepoRoot(cwd);
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkoutRoot, env: gitEnvNoDirOverrides(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }).trim();
  harness = checkHeadAndHarness(headSha, harness, env);
  let facts;
  try {
    facts = await fetchIssue({ repo, issue: Number(issue) });
  } catch (error) {
    throw new Refusal(`issue #${issue} could not be read (${error.message}), so no triage order was written`, "issue_unreadable", "re-run the same emit-judge-work-order.mjs command once GitHub is reachable");
  }
  if (findTriageVerdict(facts.comments, issue)) throw new Refusal(`issue #${issue} already has a triage verdict, and an issue gets one verdict`, "verdict_exists", `re-run \`loop startup --issue ${issue}\`: it reads the existing verdict`);
  return publishTriageOrder({
    repo, number: Number(issue), headSha, harness, checkoutRoot, tmpRoot, roundId,
    target: { repo, issue: Number(issue) },
    // Labels and milestone are left out on purpose: the level is the judge's own.
    pinned: { issue: { title: facts.title, body: facts.body }, leftOut: "the labels and the milestone of the issue" },
    schema: "{ decision: \"accept\"|\"refuse\"|\"duplicate\", level: \"P0\"|\"P1\"|\"P2\"|\"P3\"|\"none\", reason: string, evidence: string[] } (Triage mode of the judge role template; accept needs a level)",
  });
}

/**
 * Emit the triage order of one draft (The order of filing, step 2). It runs the duplicate search and pins the
 * candidates. The order carries the number 0 and the draft digest in place of the checkout head.
 */
export async function emitDraftTriageJudgeWorkOrder({ repo, draftPath, harness, env = process.env, cwd = process.cwd(), tmpRoot, run, roundId = `j${Date.now()}-${randomBytes(4).toString("hex")}` }) {
  const checkoutRoot = resolveRepoRoot(cwd);
  let draft;
  try {
    draft = parseIssueDraft(await readFile(path.resolve(cwd, draftPath), "utf8"));
  } catch (error) {
    throw new Refusal(`--triage-draft ${draftPath} is no usable draft: ${error.message}`, "invalid_draft", "write the draft as a JSON file {title, body, milestone?}, then re-run the same emit-judge-work-order.mjs command");
  }
  const headSha = draftDigest(draft);
  harness = checkHeadAndHarness(headSha, harness, env);
  let issues;
  try {
    issues = await searchFiledIssues({ repo }, { env, ...(run ? { run } : {}) });
  } catch (error) {
    throw new Refusal(`the duplicate search failed (${error.message}), so no triage order was written`, "search_failed", "re-run the same emit-judge-work-order.mjs command once GitHub is reachable");
  }
  const candidates = duplicateCandidates(draft.title, issues);
  return publishTriageOrder({
    repo, number: 0, headSha, harness, checkoutRoot, tmpRoot, roundId,
    target: { repo, issue: 0, draft: headSha },
    pinned: { issue: { title: draft.title, body: draft.body }, candidates, leftOut: "the milestone of the draft" },
    schema: "{ decision: \"accept\"|\"refuse\"|\"duplicate\", level: \"P0\"|\"P1\"|\"P2\"|\"P3\"|\"none\", reason: string, evidence: string[], candidates: [{ number, answer: string }] } (Triage mode of the judge role template; accept needs a level, and every pinned candidate needs an answer)",
  });
}

async function publishTriageOrder({ repo, number, headSha, harness, checkoutRoot, tmpRoot, roundId, target, pinned, schema }) {
  tmpRoot ??= path.join(checkoutRoot, "tmp");
  const dir = path.resolve(threadJudgeDir({ repo, pr: number, headSha, tmpRoot, gate: TRIAGE_JUDGE_GATE }));
  const workOrder = {
    role: "judge",
    roleTemplate: await pinRoleTemplate({ role: "judge", tmpRoot, keys: ["claude", "pi"].includes(harness) ? [] : ["harness:codex"] }),
    target,
    operation: "judge",
    triageMode: true,
    roundIdentity: { gate: TRIAGE_JUDGE_GATE, headSha },
    headSha,
    harness,
    checkoutRoot,
    ...pinned,
    levelDefinitions: await priorityLevelDefinitions(),
    contracts: await pinnedContracts(),
    requiredReads: [],
    outputRefs: [path.join(dir, roundId, "judge-verdict.json")],
    outputSchemas: { "judge-verdict.json": schema },
    suggestedReads: [],
    executionRules: { contract: fileURLToPath(new URL("agents/judge.agent.md", PACKAGE_ROOT)) },
  };
  return publishJudgePlan({ workOrder, dir, tmpRoot, checkoutRoot, repo, pr: number, gate: TRIAGE_JUDGE_GATE, headSha, roundId });
}

/** The plan of the newest triage order of a draft digest across `tmpRoots`, as `{ plan, planPath }`, or null. */
export async function findDraftTriagePlan({ repo, digest, tmpRoots }) {
  let found = null;
  for (const tmpRoot of tmpRoots) {
    const planPath = path.join(threadJudgeDir({ repo, pr: 0, headSha: digest, tmpRoot, gate: TRIAGE_JUDGE_GATE }), "judge-emit-plan.json");
    const plan = await readJson(planPath).catch((error) => {
      if (!(error instanceof SyntaxError)) throw error;
      return null;
    });
    if (plan && (!found || isNewer(plan, found.plan))) found = { plan, planPath };
  }
  return found;
}

// Judge adapter. The newest emission for the PR and gate, at ANY head and across
// ALL checkouts, is current; an older ref (including an old head's) is superseded. A retired gate round, or a required
// source whose bytes changed since emission (spec, identity, ledger), makes the unit stale.
const emissionOrder = (plan) => [Number(/^j(\d+)-/.exec(plan.roundId ?? "")?.[1]) || 0, String(plan.roundId ?? "")];
const isNewer = (a, b) => {
  const [[aMs, aId], [bMs, bId]] = [emissionOrder(a), emissionOrder(b)];
  return aMs !== bMs ? aMs > bMs : aId > bId;
};

// A malformed work order has no rendering; validate() then refuses it by name.
const renderedHash = (workOrder, executionIdentity) => { try { return materializationHash(renderWorkOrder(workOrder, executionIdentity)); } catch { return null; } };

export async function locateJudgeUnit({ ref, tmpRoots }) {
  const match = JUDGE_REF_RE.exec(ref);
  if (!match) return null;
  const [, repo, pr, gate, headSha, roundId, emittedAtMs] = match;
  // A typed gate/pr/repo the path builder rejects is a retryable typo, never an IO error.
  try { judgeDir({ repo, pr, gate, headSha }); } catch { return null; }
  let newest = null;
  let newestPlanPath = null;
  let own = null;
  // The number 0 holds the orders of all drafts: only an order of the same draft digest supersedes one.
  const headDirRe = new RegExp(pr === "0" ? `^${gate}-${headSha}$` : `^${gate}-(?:[0-9a-f]{40}|[0-9a-f]{64})$`);
  for (const tmpRoot of tmpRoots) {
    const prDir = path.dirname(judgeDir({ repo, pr, gate, headSha, tmpRoot }));
    for (const name of (await readdir(prDir).catch(() => [])).filter((entry) => headDirRe.test(entry))) {
      const planPath = path.join(prDir, name, "judge-emit-plan.json");
      // A corrupt plan at another head is absent; at the ref's own head it is a named refusal.
      const plan = await readJson(planPath).catch((err) => {
        if (!(err instanceof SyntaxError)) throw err;
        if (name === `${gate}-${headSha}`) throw new WorkOrderRefusal("local_materialization_integrity_failure", `judge emit plan ${planPath} is not valid JSON; re-emit the judge work order, never hand-repair the plan`);
        return undefined;
      });
      if (!plan) continue;
      if (!newest || isNewer(plan, newest)) [newest, newestPlanPath] = [plan, planPath];
      if (plan.workOrderRef === ref) {
        // Two checkouts holding different plans under one ref is ambiguous; never pick one by scan order.
        if (own && (own.plan.workOrderDigest !== plan.workOrderDigest || own.plan.materializationHash !== plan.materializationHash)) {
          throw new WorkOrderRefusal("local_materialization_integrity_failure", `judge ref ${ref} has conflicting emit plans in ${own.tmpRoot} and ${tmpRoot}; re-emit the judge work order`);
        }
        own ??= { plan, tmpRoot };
      }
    }
  }
  if (!newest) return null;
  if (!own || newest.workOrderRef !== ref) return { stale: `judge ref ${ref} was superseded by ${newest.workOrderRef}`, newestPlanPath };
  const { plan } = own;
  // retire-gate-round writes under the checkout it ran in, so every checkout's record counts.
  let retired = null;
  for (const tmpRoot of tmpRoots) retired ??= await findRetirementAfter(tmpRoot, gate, headSha, Number(emittedAtMs), ANY_SCOPE);
  const changed = [];
  for (const read of plan.workOrder?.requiredReads ?? []) {
    const bytes = await readFile(read.path).catch(() => null);
    if (bytes === null || sha256(bytes) !== read.sha256) changed.push(read.kind);
  }
  const stale = (retired && `judge execution ${roundId} belongs to a ${gate} round at ${headSha} retired as ${retired}`)
    || (changed.length > 0 && `required judge source(s) ${changed.join(", ")} changed or vanished since emission; re-emit against current authority`);
  return {
    ...plan,
    // The pull must serve exactly the rendering of plan.workOrder, whatever hash the plan declares.
    materializationHash: renderedHash(plan.workOrder, plan.executionIdentity),
    materializationPath: plan.promptPath,
    subject: { repo, pr: Number(pr), gate, headSha, roundId },
    stale: stale || undefined,
  };
}

registerWorkOrderRole("judge", {
  locate: locateJudgeUnit,
  validate: (order) => {
    if (order.triageMode === true) {
      return typeof order.issue?.title !== "string" || typeof order.issue?.body !== "string" || !Array.isArray(order.levelDefinitions) ? "judge work order pins no issue text or level definitions"
        : !Array.isArray(order.outputRefs) || order.outputRefs.length !== 1 ? "judge work order names no one verdict outputRef" : null;
    }
    const kinds = new Set((Array.isArray(order.requiredReads) ? order.requiredReads : []).map((read) => read?.kind));
    const thread = order.threadMode === true;
    const missing = (thread ? ["threads", "spec", "spec-identity"] : ["findings", "spec", "spec-identity", "evidence", "pr-body"]).filter((kind) => !kinds.has(kind));
    return missing.length > 0 ? `judge work order is missing required read(s) ${missing.join(", ")}`
      : typeof order.authority?.specDigest !== "string" || typeof order.authority?.findingsDigest !== "string" ? "judge work order pins no spec or findings digest"
        : !Array.isArray(order.outputRefs) || order.outputRefs.length !== (thread ? 1 : 2) ? `judge work order names no ${thread ? "one verdict outputRef" : "two verdict outputRefs"}`
          : null;
  },
});

const CLI_OPTIONS = {
  repo: { type: "string" }, pr: { type: "string" }, gate: { type: "string" }, "head-sha": { type: "string" },
  "findings-file": { type: "string" }, "spec-file": { type: "string" }, "identity-file": { type: "string" },
  "threads-file": { type: "string" }, "triage-issue": { type: "string" }, "triage-draft": { type: "string" }, "prior-verdict": { type: "string", multiple: true }, round: { type: "string" }, "operator-focus-file": { type: "string" }, harness: { type: "string" }, "tmp-root": { type: "string" }, help: { type: "boolean", short: "h" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
};

export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), roundId, fetchLivePrBody } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: CLI_OPTIONS }));
  } catch (error) {
    rethrowParseArgsError(error, { help: true });
  }
  if (values.help) {
    process.stdout.write(`${USAGE}\n\n${JQ_OUTPUT_USAGE}\n`);
    return 0;
  }
  const threadMode = values["threads-file"] !== undefined;
  const triageIssue = values["triage-issue"];
  const triageDraft = values["triage-draft"];
  const triage = triageIssue !== undefined || triageDraft !== undefined;
  if (triage) {
    const clash = ["pr", "gate", "head-sha", "findings-file", "spec-file", "identity-file", "threads-file", "prior-verdict", "round", "operator-focus-file"].filter((key) => values[key] !== undefined);
    const badTarget = triageIssue !== undefined ? triageDraft !== undefined || !/^[1-9]\d*$/.test(triageIssue) : triageDraft === "";
    if (clash.length > 0 || !values.repo || badTarget) {
      process.stderr.write(`--triage-issue takes a positive issue number and --triage-draft takes a draft file, each alone with --repo, and no --${clash.join(", --") || "gate input"}\n${USAGE}\n`);
      return 2;
    }
  }
  if (threadMode && !triage) {
    const clash = ["gate", "findings-file", "prior-verdict", "round"].filter((key) => values[key] !== undefined);
    if (clash.length > 0) {
      process.stderr.write(`--threads-file takes no --${clash.join(", --")}\n${USAGE}\n`);
      return 2;
    }
  }
  const required = triage ? [] : ["repo", "pr", ...(threadMode ? ["threads-file"] : ["gate", "findings-file"]), "head-sha", "spec-file", "identity-file"].filter((key) => !values[key]);
  if (required.length > 0) {
    process.stderr.write(`missing --${required.join(", --")}\n${USAGE}\n`);
    return 2;
  }
  const emit = (payload) => emitResult(payload, { jq: values.jq, silent: values.silent, fields: values.fields });
  if (values["operator-focus-file"] === "") {
    process.stderr.write(`--operator-focus-file must not be an empty value; pass a path or omit the flag\n${USAGE}\n`);
    return 2;
  }
  const jqSyntaxError = preflightJqFilter(values.jq);
  if (jqSyntaxError !== undefined) return jqSyntaxError;
  const tmpRoot = values["tmp-root"] ? path.resolve(cwd, values["tmp-root"]) : undefined;
  if (tmpRoot) {
    // The pull scans only the listed checkouts, so any other tmp root strands the work order.
    const canonical = (p) => { try { return realpathSync(p); } catch { return p; } };
    const allowed = resolveLedgerCheckouts(cwd).map((root) => canonical(path.join(root, "tmp")));
    if (!allowed.includes(canonical(tmpRoot))) {
      return emit({ ok: false, error: `--tmp-root ${tmpRoot} is not a checkout's tmp root (${allowed.join(", ")}); the pull scans only those checkouts, so it cannot find an order elsewhere, and the judge may write verdicts only under <checkout>/tmp/gate-judge, so omit --tmp-root or pass one of these`, recovery: "re-run the same emit-judge-work-order.mjs command without --tmp-root" });
    }
  }
  try {
    if (triage) {
      const options = { repo: values.repo, harness: values.harness, cwd, ...(tmpRoot ? { tmpRoot } : {}), ...(roundId ? { roundId } : {}) };
      const plan = triageDraft !== undefined ? await emitDraftTriageJudgeWorkOrder({ ...options, draftPath: triageDraft }) : await emitTriageJudgeWorkOrder({ ...options, issue: triageIssue });
      const { workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath } = plan;
      return emit({ ok: true, workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath });
    }
    if (threadMode) {
      const plan = await emitThreadJudgeWorkOrder({
        repo: values.repo, pr: values.pr, headSha: values["head-sha"].toLowerCase(), threadsFile: values["threads-file"],
        specFile: values["spec-file"], identityFile: values["identity-file"], harness: values.harness, operatorFocusFile: values["operator-focus-file"],
        cwd, ...(tmpRoot ? { tmpRoot } : {}), ...(roundId ? { roundId } : {}),
      });
      if (plan.judgeSkipped) return emit({ ok: true, judgeSkipped: true });
      const { workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath } = plan;
      return emit({ ok: true, workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath });
    }
    const plan = await emitJudgeWorkOrder({
      repo: values.repo, pr: values.pr, gate: values.gate, headSha: values["head-sha"].toLowerCase(),
      findingsFile: values["findings-file"], specFile: values["spec-file"], identityFile: values["identity-file"],
      priorVerdicts: values["prior-verdict"] ?? [], ...(values.harness !== undefined ? { harness: values.harness } : {}), ...(values["operator-focus-file"] ? { operatorFocusFile: values["operator-focus-file"] } : {}), ...(values.round !== undefined ? { round: /^[1-9][0-9]*$/.test(values.round) ? Number(values.round) : values.round } : {}), cwd, ...(tmpRoot ? { tmpRoot } : {}), ...(roundId ? { roundId } : {}), ...(fetchLivePrBody ? { fetchLivePrBody } : {}),
    });
    if (plan.judgeSkipped) return emit({ ok: true, judgeSkipped: plan.judgeSkipped, scopeDrift: plan.scopeDrift, nextStep: plan.nextStep });
    const { workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath } = plan;
    return emit({ ok: true, workOrderRef, workOrderDigest: digest, executionIdentity, dispatchPrompt, planPath });
  } catch (err) {
    if (!(err instanceof Refusal || err instanceof WorkOrderRefusal || err instanceof OperatorFocusRefusal)) throw err;
    return emit({ ok: false, ...(err.refusal ? { refusal: err.refusal } : {}), error: err.message, recovery: err.recovery });
  }
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseArgs({ args: process.argv.slice(2), options: CLI_OPTIONS }).values.help);
  try {
    process.exitCode = await main();
  } catch (err) {
    process.stderr.write(`${formatCliError(err)}\n`);
    process.exitCode = 2;
  }
}
