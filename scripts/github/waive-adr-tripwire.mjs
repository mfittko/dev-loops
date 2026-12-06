#!/usr/bin/env node
/**
 * waive-adr-tripwire — the sanctioned writer of the ADR tripwire waiver
 * (ADR-TRIPWIRE-STANDING-WAIVER). It writes one head-pinned
 * `adr-tripwire:allow standing-authorization ...` line into the PR body through
 * edit-pr.mjs, and only when a standing authorization is in force on the
 * default branch and every eligibility check passes. Any failed check refuses
 * with a typed reason and leaves the body unchanged. The scope is fixed here;
 * the standing authorization record carries no scope field.
 */
import { parseArgs } from "node:util";

import { buildParseError, formatCliError, isDirectCliRun } from "../_core-helpers.mjs";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { detectRepoSlug, parseRepoSlug, repoSlugEquals } from "@dev-loops/core/github/repo-slug";
import { ghJson } from "@dev-loops/core/github/gh";
import { extractClosingIssueNumbers } from "@dev-loops/core/github/closing-ref-guard";
import { detectAcDodMatrix, readNonGoalItems, stripFencesAndCodeSpans } from "@dev-loops/core/loop/issue-refinement-artifact";
import { computeSpecDigest, normalizeCriterionText, requireSpecFromBody } from "@dev-loops/core/loop/spec-authority";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken, preflightFieldsSpec } from "../lib/jq-output.mjs";
import { evaluateAdrTripwire as realEvaluateAdrTripwire } from "../loop/check-adr-tripwire.mjs";
import { buildStandingWaiverLine, replaceStandingWaiverLine } from "../loop/adr-waiver-markers.mjs";
import { SPIKE_PR_MARKER, hasSpikePrMarker } from "./_spike-pr-marker.mjs";
import { defaultFetchOrigin, readStandingAuthorization as realReadStandingAuthorization } from "../loop/standing-authorization.mjs";
import { resolveGateArtifactTmpRoot } from "../loop/_repo-root-resolver.mjs";
import { fetchIssueBody as realFetchIssueBody } from "../loop/detect-issue-refinement-artifact.mjs";
import { fetchDraftGateEvidence as realFetchDraftGateEvidence } from "./_gate-finding-surface.mjs";
import { buildLogPath } from "./_gate-artifact-paths.mjs";
import { readSealed } from "./_gate-artifact-seal.mjs";
import { editPr as realEditPr } from "./edit-pr.mjs";
import { loadCommentTrustConfigOrExit } from "./_comment-trust-config.mjs";

function noProofRefusal({ repo, pr, headSha }) {
  return refuse("no_clean_draft_gate", `no clean draft_gate or pre_approval_gate checkpoint verdict on the current head ${headSha.slice(0, 7)}. Run: node <dev-loops-package-root>/cli/index.mjs loop gate-coordination --repo ${repo} --pr ${pr} and follow its next action`);
}

const USAGE = `Usage: waive-adr-tripwire.mjs --repo <owner/name> --pr <number>
Write the head-pinned ADR tripwire waiver into the PR body (ADR-TRIPWIRE-STANDING-WAIVER).
The only sanctioned writer of an \`adr-tripwire:allow\` line: edit-pr.mjs and
create-pr.mjs refuse a hand-written one. It applies the waiver only when:
  - a standing authorization (.devloops standingAuthorizations.adrTripwireWaiver
    on origin/<defaultBranch>) is in force (present, well-formed, at most 90 days,
    not expired);
  - the PR body links exactly one tracker issue (Closes/Fixes, or Refs when the
    body has no closing keyword: the one Refs target with an AC / DoD matrix; two
    or more refuse ambiguous_refs_tracker_issue) and is not on the lightweight
    pr_body path;
  - the ADR tripwire blocks, and every trigger is a skills/docs/*-contract.md path;
  - every triggering path appears, backticked, in a row of the linked issue's AC / DoD matrix;
  - the current head has a clean draft_gate or pre_approval_gate verdict, whose recorded specDigest equals the specDigest of
    the linked issue's current body. A differing digest is also accepted when the
    issue's edit history holds the body that digest was computed from and the two
    bodies differ only by added backticked trigger skills/docs/*-contract.md paths as one contiguous run
    (at the start or end of a spec string (before any trailing punctuation), or directly after an existing backticked repo path, one containing /), with the words in, and, see and the punctuation ( ) , ; . :
    only next to an added path, and a ( also directly before see when see directly precedes an added path (ADR 0301); any other difference refuses spec_digest_mismatch.
Otherwise it refuses with a typed reason and leaves the body unchanged. It never
waives an extension-defaults.yaml trigger, a rule-modality reversal or removal,
an unresolvable scan, a standingAuthorizations change, or any other approval.
Required:
  --repo <owner/name>   Repository slug
  --pr <number>         Pull request number
Optional:
  --check               Run every precondition and the waiver re-evaluation, then stop before writing the body
Output (stdout, JSON):
  { "ok": true, "action": "waiver_written", "repo", "pr", "head", "issue", "line" }
  with --check: { "ok": true, "action": "waiver_would_be_written", "repo", "pr", "head", "issue", "line" }
Refusal (stderr, JSON, exit 1; a thrown gh or git failure is reason "writer_error"):
  { "ok": false, "refused": true, "reason": "<code>", "detail": "...", "recovery"?: "..." }
${JQ_OUTPUT_USAGE}`.trim();
const parseError = buildParseError(USAGE);

export function parseWaiveAdrTripwireCliArgs(argv) {
  const { tokens } = parseArgs({
    args: [...argv],
    options: { help: { type: "boolean", short: "h" }, repo: { type: "string" }, pr: { type: "string" }, check: { type: "boolean" }, ...JQ_OUTPUT_PARSE_OPTIONS },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const options = { help: false, repo: undefined, pr: undefined, check: false, jq: undefined, silent: false };
  for (const token of tokens) {
    if (token.kind === "positional") throw parseError(`Unknown argument: ${token.value}`);
    if (token.kind !== "option") continue;
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "pr") { options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError); continue; }
    if (token.name === "check") { options.check = true; continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (!options.repo || options.pr === undefined) throw parseError("waive-adr-tripwire requires --repo and --pr");
  parseRepoSlug(options.repo);
  return options;
}

const refuse = (reason, detail, extra = {}) => ({ ok: false, refused: true, reason, detail, ...extra });

// The one spec edit ADR 0301 tolerates, with an example for `path`.
const toleratedEditRecovery = (path) => `the tolerated spec edit is an added backticked contract-doc path inside an existing spec string: add \` (see \`${path}\`)\` at the end of an existing AC / DoD matrix cell of the linked issue, before any trailing punctuation`;

async function defaultFetchPr({ repo, pr }, { env, ghCommand, runChild }) {
  return ghJson(["pr", "view", String(pr), "--repo", repo, "--json", "body,headRefOid,baseRefName,closingIssuesReferences,isDraft"], { env, ghCommand, runChild });
}

/** Default branch of --repo as GitHub reports it (never the local origin/HEAD symbolic ref, which any local actor can repoint). */
async function defaultFetchDefaultBranch({ repo }, { env, ghCommand, runChild }) {
  const data = await ghJson(["repo", "view", repo, "--json", "defaultBranchRef"], { env, ghCommand, runChild });
  return typeof data?.defaultBranchRef?.name === "string" ? data.defaultBranchRef.name : null;
}

export async function defaultReadRecordedSpecDigest({ repo, pr, headSha, repoRoot, gate = "draft_gate" }) {
  try {
    const ledgerPath = buildLogPath({ repo, pr, gate, headSha, tmpRoot: resolveGateArtifactTmpRoot(repoRoot) });
    const ledger = JSON.parse(await readSealed(ledgerPath));
    return typeof ledger?.specAuthority?.specDigest === "string" ? ledger.specAuthority.specDigest : null;
  } catch {
    return null;
  }
}

// Same-repo issue numbers of `Refs a/b#1, #2 and c/d#3` lists outside code spans and fences; each entry carries its own optional qualifier. De-duplicated.
const REF_ENTRY = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d+\b`;
const REFS_RE = new RegExp(String.raw`\brefs\s*:?\s+${REF_ENTRY}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)${REF_ENTRY})*`, "giu");
function extractSameRepoRefsIssueNumbers(body, repo) {
  const numbers = new Set();
  for (const [list] of stripFencesAndCodeSpans(body).matchAll(REFS_RE)) {
    for (const [, slug, raw] of list.matchAll(/(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/gu)) {
      if (slug && !repoSlugEquals(slug, repo)) continue;
      const n = Number(raw);
      if (Number.isSafeInteger(n) && n > 0) numbers.add(n);
    }
  }
  return [...numbers];
}

/** Every trigger path must appear, backticked, in some row of the issue's valid AC / DoD matrix. */
export function pathsMissingFromMatrix(paths, issueBody) {
  const matrix = detectAcDodMatrix(issueBody);
  if (!matrix.found || !matrix.valid) return { matrixInvalid: true, missing: paths };
  const missing = paths.filter((p) => !matrix.rows.some((row) => `${row.criterion}\n${row.evidence}`.includes(`\`${p}\``)));
  return { matrixInvalid: false, missing };
}

const PATH_WORD_RE = /^`([^`\s]+)`$/u;
const PUNCT_WORD_RE = /^[(),;.:]$/u;
const CONNECTOR_RE = /^(?:in|and|see)$/u;

// Whitespace words with leading "(" and trailing ) , ; . : split off as one token per character, so `(see` and `\`a\`.` align by their parts.
function tokenize(t) {
  return normalizeCriterionText(t).split(/\s+/u).filter(Boolean).flatMap((w) => {
    const [, lead, core, trail] = /^(\(*)(.*?)([),;.:]*)$/u.exec(w);
    return [...lead, ...(core ? [core] : []), ...trail];
  });
}

/**
 * True when `cur` is `prior` plus one contiguous run of extra tokens that adds at least one backticked trigger path.
 * The run sits at the start of the string, at its end (before any trailing punctuation) or directly after an existing backticked repo path (one containing "/").
 * Inside the run, the connectors `in`, `and`, `see` and the `( ) , ; . :` tokens must touch an added trigger path (a `(` may touch it through `see`).
 * Every contiguous insertion position that reproduces `prior` is tried.
 */
function onlyAddsPathWords(prior, cur, triggerPaths) {
  const want = tokenize(prior);
  const have = tokenize(cur);
  const n = have.length - want.length;
  if (n < 0) return false;
  if (n === 0) return normalizeCriterionText(prior) === normalizeCriterionText(cur);
  for (let start = 0; start + n <= have.length; start++) {
    if (!want.slice(0, start).every((w, k) => w === have[k]) || !want.slice(start).every((w, k) => w === have[start + n + k])) continue;
    if (start !== 0 && !have.slice(start + n).every((t) => PUNCT_WORD_RE.test(t)) && !PATH_WORD_RE.exec(have[start - 1])?.[1]?.includes("/")) continue;
    const isAddedPath = (k) => k >= start && k < start + n && triggerPaths.has(PATH_WORD_RE.exec(have[k])?.[1]);
    let ok = false;
    for (let k = start; k < start + n; k++) if (isAddedPath(k)) ok = true;
    if (!ok) continue;
    let all = true;
    for (let k = start; k < start + n; k++) if (!(isAddedPath(k) || ((CONNECTOR_RE.test(have[k]) || PUNCT_WORD_RE.test(have[k])) && (isAddedPath(k - 1) || isAddedPath(k + 1) || (have[k] === "(" && have[k + 1] === "see" && isAddedPath(k + 2)))))) all = false;
    if (all) return true;
  }
  return false;
}

/**
 * ADR 0301: true when `currentBody` differs from `priorBody` only by backticked trigger paths (`triggerPaths`, the skills/docs/*-contract.md
 * paths that fired the tripwire), with the connectors `in`, `and`, `see` and `( ) , ; . :` next to them, added as one run per spec string.
 * Row count and non-goals must be equal.
 */
export function isMatrixPathOnlySpecChange(priorBody, currentBody, triggerPaths) {
  const trigger = new Set(triggerPaths);
  const prior = detectAcDodMatrix(priorBody);
  const current = detectAcDodMatrix(currentBody);
  if (!prior.valid || !current.valid || prior.rows.length !== current.rows.length) return false;
  const norm = (items) => items.map(normalizeCriterionText).join("\n");
  if (norm(readNonGoalItems(priorBody)) !== norm(readNonGoalItems(currentBody))) return false;
  // The digested spec (criteria, done items, non-goals) must match too, not only the matrix rows.
  const specStrings = (body) => { const out = []; JSON.stringify(requireSpecFromBody(body), (_k, v) => { if (typeof v === "string") out.push(v); return v; }); return out; };
  try {
    const a = specStrings(priorBody);
    const b = specStrings(currentBody);
    if (a.length !== b.length || !a.every((t, i) => onlyAddsPathWords(t, b[i], trigger))) return false;
  } catch { return false; }
  return true;
}

/** Issue body revisions (full bodies, newest first) from the GitHub edit history. */
export async function defaultFetchIssueBodyHistory({ repo, issue }, { env, ghCommand, runChild }) {
  const { owner, name } = parseRepoSlug(repo);
  // shortcut: reads only the first 100 revisions; paginate if a real issue exceeds that.
  const data = await ghJson(["api", "graphql", "-f", "query=query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){userContentEdits(first:100){nodes{diff}}}}}", "-f", `o=${owner}`, "-f", `n=${name}`, "-F", `i=${issue}`], { env, ghCommand, runChild });
  return (data?.data?.repository?.issue?.userContentEdits?.nodes ?? []).map((node) => node?.diff).filter((d) => typeof d === "string");
}

/** The head whose sealed draft_gate ledger holds the recorded specDigest: a converged origin, else a carried origin (ADR 0186), else the head itself. */
export function draftGateLedgerHead(draftGateMarker, headSha) {
  return draftGateMarker?.convergedFromHeadSha ?? draftGateMarker?.carriedFrom ?? headSha;
}

/**
 * How the recorded spec digest relates to the issue's current body: `current` (equal), `ok` (ADR 0301 matrix-path-only edit),
 * `edit_goes_beyond`, `no_prior_revision`, or `history_unavailable` (fail closed; `historyError` names the fetch error).
 */
export async function specDigestCurrency({ recordedDigest, issueBody, triggerPaths, fetchHistory }) {
  if (computeSpecDigest(requireSpecFromBody(issueBody)) === recordedDigest) return { since: "current", historyError: "" };
  try {
    for (const prior of await fetchHistory()) {
      let digest;
      try { digest = computeSpecDigest(requireSpecFromBody(prior)); } catch { continue; }
      if (digest === recordedDigest) return { since: isMatrixPathOnlySpecChange(prior, issueBody, triggerPaths) ? "ok" : "edit_goes_beyond", historyError: "" };
    }
  } catch (error) {
    return { since: "history_unavailable", historyError: error instanceof Error ? error.message : String(error) };
  }
  return { since: "no_prior_revision", historyError: "" };
}

export async function waiveAdrTripwire(options, {
  env = process.env,
  ghCommand = "gh",
  repoRoot = process.cwd(),
  runChild = defaultRunChild,
  now = new Date(),
  readStandingAuthorization = realReadStandingAuthorization,
  detectOriginSlug = detectRepoSlug,
  fetchDefaultBranch = defaultFetchDefaultBranch,
  fetchBaseBranch = defaultFetchOrigin,
  fetchPr = defaultFetchPr,
  fetchIssueBody = realFetchIssueBody,
  fetchIssueBodyHistory = defaultFetchIssueBodyHistory,
  evaluateAdrTripwire = realEvaluateAdrTripwire,
  fetchDraftGateEvidence = realFetchDraftGateEvidence,
  readRecordedSpecDigest = defaultReadRecordedSpecDigest,
  editPr = realEditPr,
} = {}) {
  const { repo, pr } = options;
  const gh = { env, ghCommand, runChild, repoRoot };

  // The record and the tripwire are read from the local checkout: it must be --repo.
  const originSlug = detectOriginSlug(repoRoot);
  if (!originSlug || !repoSlugEquals(originSlug, repo)) {
    return refuse("repo_mismatch", `the checkout origin (${originSlug ?? "unresolved"}) is not ${repo}; run from a clone of ${repo}`);
  }
  const defaultBranch = await fetchDefaultBranch({ repo }, gh);
  if (!defaultBranch) return refuse("no_standing_authorization", `cannot resolve the default branch of ${repo} from GitHub`, { state: "default_branch_unresolved" });

  const authorization = readStandingAuthorization({ repoRoot, defaultBranch, now });
  if (!authorization.inForce) {
    return refuse("no_standing_authorization", `no standing authorization is in force (${authorization.state}: ${authorization.detail})`, { state: authorization.state });
  }

  const prState = await fetchPr({ repo, pr }, gh);
  const headSha = typeof prState?.headRefOid === "string" ? prState.headRefOid.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{40}$/u.test(headSha) || !prState?.baseRefName) return refuse("pr_state_unreadable", `cannot read PR #${pr} head and base`);
  const body = typeof prState.body === "string" ? prState.body : "";
  // Both tripwire evaluations diff against origin/<baseRefName>: fetch it fresh (bounded, prompt-free) or refuse.
  try {
    fetchBaseBranch(prState.baseRefName, { repoRoot });
  } catch {
    return refuse("base_fetch_failed", `git fetch origin ${prState.baseRefName} failed; cannot trust the local origin/${prState.baseRefName} ref`);
  }

  // A closing reference into another repo is not a link to this repo's tracker issue.
  const refRepo = (n) => n?.repository?.nameWithOwner ?? (n?.repository?.owner?.login && n?.repository?.name ? `${n.repository.owner.login}/${n.repository.name}` : null);
  const sameRepo = (r) => r === null || r.toLowerCase() === repo.toLowerCase();
  const crossRepoBody = [...stripFencesAndCodeSpans(body).matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+([\w.-]+\/[\w.-]+)#\d+/giu)].some((m) => !sameRepo(m[1]));
  const closingNodes = prState.closingIssuesReferences?.nodes ?? prState.closingIssuesReferences ?? [];
  if (crossRepoBody || closingNodes.some((n) => !sameRepo(refRepo(n)))) {
    return refuse("not_exactly_one_tracker_issue", `PR #${pr} closes an issue in another repository; exactly one tracker issue in ${repo} is required`);
  }
  const bodyIssues = extractClosingIssueNumbers(body);
  const linkedIssues = closingNodes.map((n) => n?.number).filter(Number.isInteger);
  // With no closing keyword, a same-repo Refs target is the link; the matrix step picks the issue.
  const refsIssues = bodyIssues.length > 0 ? [] : extractSameRepoRefsIssueNumbers(body, repo);
  if (bodyIssues.length === 0 && refsIssues.length === 0) {
    return refuse("lightweight_pr_body_path", `PR #${pr} links no tracker issue (a lightweight pr_body PR is not eligible)`);
  }
  if (refsIssues.length === 0 && (bodyIssues.length !== 1 || (linkedIssues.length > 0 && (linkedIssues.length !== 1 || linkedIssues[0] !== bodyIssues[0])))) {
    return refuse("not_exactly_one_tracker_issue", `PR #${pr} must link exactly one canonical tracker issue via Closes/Fixes (body: ${bodyIssues.join(", ")}; GitHub: ${linkedIssues.join(", ") || "none"})`);
  }
  let issue = bodyIssues[0];

  const tripwire = await evaluateAdrTripwire({ base: `origin/${prState.baseRefName}`, head: headSha, prBody: body, repoRoot, env, now });
  if (tripwire.outcome !== "block") {
    return refuse("tripwire_not_blocking", `the ADR tripwire does not block PR #${pr} at head ${headSha.slice(0, 7)} (satisfiedBy: ${tripwire.satisfiedBy ?? "no trigger"}); nothing to waive`);
  }
  const ineligible = tripwire.triggers.filter((t) => t.type !== "contract-doc");
  if (ineligible.length > 0) {
    return refuse("ineligible_trigger", `the standing authorization waives only skills/docs/*-contract.md triggers; found: ${ineligible.map((t) => `${t.type} ${t.path}${t.ruleId ? ` (${t.ruleId})` : ""}`).join("; ")}`, { triggers: ineligible });
  }
  const paths = [...new Set(tripwire.triggers.map((t) => t.path))].sort();

  let issueBody;
  let issueUnreadable = false;
  let unreadableRefs = [];
  if (refsIssues.length === 0) {
    issueBody = await fetchIssueBody({ repo, issue }, { env, ghCommand, runChild });
  } else {
    // The Refs target that carries a valid AC / DoD matrix is the issue; none carrying one falls to the first target and refuses below.
    // An unreadable target (deleted, transferred, a PR number) carries no matrix.
    const fetched = await Promise.all(refsIssues.map(async (n) => {
      let unreadable = false;
      const text = await fetchIssueBody({ repo, issue: n }, { env, ghCommand, runChild }).catch(() => { unreadable = true; return ""; });
      return { n, text, unreadable };
    }));
    const carrying = fetched.filter(({ text }) => { const m = detectAcDodMatrix(text); return m.found && m.valid; });
    if (carrying.length > 1) {
      return refuse("ambiguous_refs_tracker_issue", `PR #${pr} Refs ${carrying.map(({ n }) => `#${n}`).join(", ")} carry an AC / DoD matrix; exactly one matrix-carrying tracker issue is required`, { issues: carrying.map(({ n }) => n) });
    }
    const chosen = carrying[0] ?? fetched[0];
    issue = chosen.n;
    issueBody = chosen.text;
    issueUnreadable = chosen.unreadable;
    // With no matrix-carrying target, name every unreadable target so a read failure is not hidden behind the fallback.
    if (!carrying[0]) unreadableRefs = fetched.filter((f) => f.unreadable && f.n !== issue).map((f) => `#${f.n}`);
    if (linkedIssues.length > 0 && (linkedIssues.length !== 1 || linkedIssues[0] !== issue)) {
      return refuse("not_exactly_one_tracker_issue", `PR #${pr} links #${issue} via Refs but GitHub closing references are ${linkedIssues.join(", ")}`);
    }
  }
  const { matrixInvalid, missing } = pathsMissingFromMatrix(paths, issueBody);
  if (matrixInvalid) return refuse("issue_matrix_invalid", `${issueUnreadable ? `linked issue #${issue} could not be read` : `linked issue #${issue} has no valid AC / DoD matrix`}${unreadableRefs.length > 0 ? ` (unreadable Refs targets: ${unreadableRefs.join(", ")})` : ""}`);
  if (missing.length > 0) {
    return refuse("contract_doc_not_in_matrix", `contract doc(s) not named as a backticked path in a row of issue #${issue}'s AC / DoD matrix: ${missing.join(", ")}`, {
      missing,
      recovery: `${toleratedEditRecovery(missing[0])}${missing.length > 1 ? `; do the same for each path in ${missing.join(", ")}` : ""}, then re-run: pr waive-adr-tripwire --repo ${repo} --pr ${pr} --check. A new matrix row or any other spec edit refuses spec_digest_mismatch (ADR 0301)`,
    });
  }

  const gate = await fetchDraftGateEvidence({ repo, pr, headSha }, gh);
  // A post-ready push gets only a pre_approval_gate round, so that verdict is the alternative.
  // Every clean current-head gate is tried in order; the first matching digest wins.
  // A converged or carried draft_gate marker, or a carried pre_approval_gate marker, names the head whose sealed ledger recorded the digest.
  const sourceHead = draftGateLedgerHead(gate?.draftGateMarker, headSha);
  const sources = [gate?.currentHeadClean && "draft_gate", gate?.preApprovalCurrentHeadClean && "pre_approval_gate"].filter(Boolean)
    .map((name) => {
      const head = name === "draft_gate" ? sourceHead : gate?.preApprovalGateMarker?.carriedFrom ?? headSha;
      return { name, head, read: () => readRecordedSpecDigest({ repo, pr, headSha: head, repoRoot, gate: name }) };
    });
  if (sources.length === 0) {
    return noProofRefusal({ repo, pr, headSha });
  }
  let currentSpecDigest;
  try {
    currentSpecDigest = computeSpecDigest(requireSpecFromBody(issueBody));
  } catch (error) {
    return refuse("spec_unreadable", `cannot derive the spec digest of issue #${issue}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let digestRefusal = null;
  let matched = false;
  for (const { name, head, read } of sources) {
    const recorded = await read();
    const { since, historyError } = recorded !== null
      ? await specDigestCurrency({ recordedDigest: recorded, issueBody, triggerPaths: paths, fetchHistory: () => fetchIssueBodyHistory({ repo, issue }, gh) })
      : { since: null, historyError: "" };
    if (since === "current" || since === "ok") { matched = true; break; }
    // A recorded-but-stale digest outranks an unrecorded one in the refusal.
    if (recorded !== null) {
      // gate-coordination re-gates only a draft PR with a draft_gate source; no command starts a pre_approval_gate round at a clean head.
      // A ready PR (isDraft false) with a clean pre-approval marker routes to final approval, so it needs an operator-started round too.
      const freshRound = name === "draft_gate" && prState.isDraft !== false ?`run loop gate-coordination --repo ${repo} --pr ${pr}` : `operator: request a fresh pre_approval_gate round at head ${headSha.slice(0, 7)}`;
      const recovery = since === "no_prior_revision"
        ? `no prior revision of the spec has the recorded digest, so the tolerated edit cannot clear this (${toleratedEditRecovery(paths[0])});${freshRound} (ADR 3843)`
        : `restore every other spec string to the revision the gate recorded, keeping only an addition of the form \` (see \`${paths[0]}\`)\`${paths.length > 1 ? `, one per path in ${paths.join(", ")}` : ""}, or ${freshRound} (ADR 3843)`;
      digestRefusal = refuse("spec_digest_mismatch", `the ${name} recorded specDigest ${recorded}, but issue #${issue} now yields ${currentSpecDigest} (${since === "edit_goes_beyond" ? "the edit goes beyond added matrix trigger contract-doc paths" : since === "history_unavailable" ? `the issue edit history could not be fetched: ${historyError}` : "no prior issue body revision has that digest"})`, since === "history_unavailable" ? {} : { recovery });
    }
    else digestRefusal ??= refuse("spec_digest_unrecorded", `the ${name} for head ${(head ?? headSha).slice(0, 7)} recorded no specDigest`);
  }
  if (!matched) return digestRefusal;

  const { record } = authorization;
  const line = buildStandingWaiverLine({ head: headSha, issue, grantedBy: record.grantedBy, expires: record.expires, paths });
  // ADR 0293: the spike marker must stay the last non-empty body line, so the waiver line goes before it.
  const nextBody = hasSpikePrMarker(body)
    ? `${replaceStandingWaiverLine(body.trimEnd().slice(0, -SPIKE_PR_MARKER.length), line).trimEnd()}\n\n${SPIKE_PR_MARKER}\n`
    : replaceStandingWaiverLine(body, line);
  // The tripwire is first-marker-wins: an earlier bare marker can mask the new line.
  const effective = await evaluateAdrTripwire({ base: `origin/${prState.baseRefName}`, head: headSha, prBody: nextBody, repoRoot, env, now });
  if (effective.outcome === "block") {
    return refuse("waiver_ineffective", `the standing-authorization line would not waive the tripwire at head ${headSha.slice(0, 7)} (another adr-tripwire:allow line in the body likely masks it); remove that line in the GitHub UI and re-run`);
  }
  if (options.check) return { ok: true, action: "waiver_would_be_written", repo, pr, head: headSha, issue, line };
  await editPr(
    { repo, pr, body: nextBody, addAssignees: [], removeAssignees: [] },
    { env, ghCommand, run: runChild, waiverWriter: true, currentBody: body },
  );
  return { ok: true, action: "waiver_written", repo, pr, head: headSha, issue, line };
}

export async function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, ...runtime } = {}) {
  let options;
  try {
    options = parseWaiveAdrTripwireCliArgs(argv);
  } catch (error) {
    stderr.write(`${formatCliError(error)}\n`);
    return 1;
  }
  if (options.help) { stdout.write(`${USAGE}\n`); return 0; }
  const fieldsError = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr });
  if (fieldsError !== undefined) return fieldsError;
  let result;
  try {
    result = await waiveAdrTripwire(options, runtime);
  } catch (error) {
    stderr.write(`${JSON.stringify(refuse("writer_error", error instanceof Error ? error.message : String(error)))}\n`);
    return 1;
  }
  if (!result.ok) {
    stderr.write(`${JSON.stringify(result)}\n`);
    return 1;
  }
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout, stderr });
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseWaiveAdrTripwireCliArgs(process.argv.slice(2)).help);
  runCli().then((code) => { process.exitCode = code; });
}
