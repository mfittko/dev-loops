#!/usr/bin/env node
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
} from "../_core-helpers.mjs";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { fetchDraftGateEvidence } from "../github/_gate-finding-surface.mjs";
import { describeUnresolvedGateThreadReasons, fetchCiStatus } from "../github/ready-for-review.mjs";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { parseArgs } from "node:util";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "./check-size-budget.mjs";
import { evaluateAdrTripwire as realEvaluateAdrTripwire } from "./check-adr-tripwire.mjs";
import { verifyPolicyChangeApproval as realVerifyPolicyChangeApproval, policyChangeApprovalRefusal } from "../github/_policy-change-approval.mjs";
import { evaluateCommentDiscipline as realEvaluateCommentDiscipline } from "./check-comment-discipline.mjs";
import { extractSliceRef, validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/issue-refinement-artifact";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";

const USAGE = `Usage:
  pre-pr-ready-gate.mjs --repo <owner/name> --pr <number>

Gate guard for gh pr ready (draft → ready-for-review transition). Blocks
unless a visible clean draft_gate checkpoint verdict exists for the PR's
current head SHA (on either surface it can live on: the round's PR review, or
a legacy verdict issue comment) AND the fail-closed PR size budget
(gates.size) does not return a block outcome AND — for a tracker-backed PR
(one or more closing issue references) — the PR's own body passes the
PR-description contract (Acceptance criteria + Definition of done checklists,
an explicit Non-goals section, and a Closes #N/Fixes #N reference; issue
#1863). This is the guard the raw \`gh pr ready\` hook path runs — no
--waive-size-budget surface here; a size waiver can only be granted through
ready-for-review.mjs. Also enforces the fail-closed ADR tripwire (issue
#1867): a PR touching a decision-shaped surface (skills/docs/*-contract.md,
the shared gate config, or a rule-modality reversal) must add/update a
docs/decisions/NNNN-*.md record or carry \`adr-tripwire:allow <reason>\` in its
PR body. The ADR waiver is body-derived, so unlike the size-budget flag it is
honored identically on this raw path. Also enforces the fail-closed
comment-discipline guard (LOCAL-COMMENT-DISCIPLINE, issue #2054): a newly added
runtime-source comment citing issue-number chronology or over the design-essay
threshold blocks unless it carries the inline \`comment-discipline:allow\`
marker; diff-scoped and added-lines-only, so it never flags pre-existing
comments.

Exit codes:
  0  Draft gate evidence exists and the size budget does not block — ready transition is allowed
  1  Draft gate evidence missing/insufficient, or the size budget blocks — transition blocked
  3  Comment trust config refused (stderr JSON with a state field)

Output (stdout, JSON on success):
  {
    "ok": true,
    "repo": "owner/repo",
    "pr": 17,
    "currentHeadSha": "abc1234",
    "draftGateSatisfied": true,
    "draftGate": { "visible": true, "headSha": "abc1234", "verdict": "clean", ... },
    "sizeBudget": { "outcome": "pass"|"escalate", ... },
    "adrTripwire": { "outcome": "pass", "satisfiedBy": "adr"|"waiver"|null, ... },
    "prBodySpec": { "ok": true, "checker": "validate-pr-body-spec", ... } | null
  }
  ("prBodySpec" is null for a PR with no closing issue reference — that path
  stays the lightweight/issue-less path's job, unchanged.)

Error output (stderr, JSON):
  { "ok": false, "error": "<reason>" }
${JQ_OUTPUT_USAGE}`.trim();

const parseError = buildParseError(USAGE);
const PR_VIEW_QUERY = `query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { id, isDraft, headRefOid, baseRefName, state, body, closingIssuesReferences(first:10){ nodes{ number } } } } }`;

export function parsePrePrReadyGateCliArgs(argv) {
  const options = { help: false, repo: undefined, pr: undefined };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      ...JQ_OUTPUT_PARSE_OPTIONS,
    },
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  for (const token of tokens) {
    if (token.kind === "positional") {
      throw parseError(`Unknown argument: ${token.value}`);
    }
    if (token.kind !== "option") {
      continue;
    }
    if (token.name === "help") { options.help = true; return options; }
    if (token.name === "repo") { options.repo = requireTokenValue(token, parseError).trim(); continue; }
    if (token.name === "pr") { options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError); continue; }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("pre-pr-ready-gate requires both --repo <owner/name> and --pr <number>");
  }
  try { parseRepoSlug(options.repo); } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

async function fetchPrState({ repo, pr }, { env, ghCommand, runChild }) {
  const [owner, name] = repo.split("/");
  const r = await runGhJson(
    ["api", "graphql", "-f", `query=${PR_VIEW_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`],
    { env, ghCommand, runChild },
  );
  const d = r?.data?.repository?.pullRequest;
  if (!d) throw new Error(`Could not fetch PR #${pr}`);
  const closingIssues = (d.closingIssuesReferences?.nodes ?? [])
    .map((n) => n?.number)
    .filter((n) => Number.isInteger(n) && n > 0);
  return {
    id: d.id,
    isDraft: d.isDraft === true,
    headRefOid: typeof d.headRefOid === "string" ? d.headRefOid.trim() : null,
    baseRefName: typeof d.baseRefName === "string" ? d.baseRefName.trim() : null,
    state: typeof d.state === "string" ? d.state.trim() : null,
    body: typeof d.body === "string" ? d.body : "",
    closingIssues,
  };
}

export async function prePrReadyGate(options, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild = defaultRunChild, evaluatePrSizeBudget = realEvaluatePrSizeBudget, evaluateAdrTripwire = realEvaluateAdrTripwire, verifyPolicyChangeApproval = realVerifyPolicyChangeApproval, evaluateCommentDiscipline = realEvaluateCommentDiscipline } = {}) {
  const prState = await fetchPrState({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild });
  const headSha = prState.headRefOid;
  if (!headSha) throw new Error(`Could not resolve PR head SHA`);

  const gate = await fetchDraftGateEvidence({ repo: options.repo, pr: options.pr, headSha }, { env, ghCommand, runChild, repoRoot });

  // When the PR is no longer draft, a visible clean draft_gate comment that
  // exists at all (one-time transition record) satisfies the VERDICT check
  // (don't require head-SHA matching after draft has been left). The gate-close
  // invariant is still enforced below: threadsResolved (0 unresolved
  // gate-authored threads) is required regardless of draft state.
  const verdictClean = prState.isDraft
    ? gate.effectiveHeadClean
    : gate.cleanEvidenceExists;
  // A clean verdict is necessary but not sufficient — every gate-authored
  // review thread (high, medium, low, question, AND nit) must be resolved
  // first. A clean verdict with dangling low threads must not pass this
  // guard at the ready-for-review boundary instead of stalling at the merge
  // boundary.
  const threadsResolved = gate.unresolvedGateThreadCount === 0;
  const gateSatisfied = verdictClean && threadsResolved;

  // A carried verdict (ADR 0186) was never CI-checked at the current head.
  if (gateSatisfied && prState.isDraft && gate.draftGateMarker?.carriedFrom) {
    const ci = await fetchCiStatus({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild });
    if (ci.status !== "success") {
      return { ok: false, error: `PR #${options.pr} draft_gate verdict is carried from an earlier head and current-head CI is not green (${ci.status}). Wait for green CI before marking ready for review.`, repo: options.repo, pr: options.pr, currentHeadSha: headSha, draftGateSatisfied: false, unresolvedGateThreadCount: gate.unresolvedGateThreadCount, draftGate: gate.draftGate, draftGateMarker: gate.draftGateMarker };
    }
  }

  if (!gateSatisfied) {
    const shortSha = headSha.slice(0, 7);
    let reason;
    if (!verdictClean) {
      reason = gate.cleanEvidenceExists
        ? `PR #${options.pr} draft_gate evidence exists but does not match current head ${shortSha}. Re-run draft gate for the current head.`
        : `No visible clean draft_gate checkpoint verdict found on PR #${options.pr} for head ${shortSha}. Run the draft gate review and post a clean verdict before marking ready for review.`;
    } else {
      // Verdict is clean, but gate-authored threads remain unresolved. Same
      // per-blocking-reason remedy text ready-for-review.mjs's own refusal
      // uses (ADR 0088) — this raw `gh pr ready` path must never name a
      // remedy that cannot actually clear the reported count either.
      const threadReason = gate.unresolvedGateThreadCount === -1
        ? "could not read review-thread state from GitHub; re-run when API connectivity is restored"
        : `${gate.unresolvedGateThreadCount} unresolved gate-authored review thread(s) remain: ${describeUnresolvedGateThreadReasons(gate.unresolvedGateThreadBreakdown, gate.unresolvedGateThreadCount)}`;
      reason = `PR #${options.pr} draft_gate verdict is clean for head ${shortSha} but ${threadReason}.`;
    }
    return {
      ok: false,
      error: reason,
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: false,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
    };
  }

  // Fail-closed PR size budget (gates.size): the same computation
  // readyForReview() runs, via the shared evaluatePrSizeBudget code path in
  // check-size-budget.mjs — but with no waiver surface. A raw `gh pr ready`
  // intercepted by this guard can never be waived; only ready-for-review.mjs's
  // --waive-size-budget can grant one.
  if (!prState.baseRefName) throw new Error(`Could not resolve PR #${options.pr} base branch`);
  const sizeBudget = await evaluatePrSizeBudget({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
  });
  if (sizeBudget.outcome === "block") {
    return {
      ok: false,
      error: `PR #${options.pr} blocked by size budget: ${sizeBudget.reasons.join("; ")}`,
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: true,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
      sizeBudget,
    };
  }

  // Fail-closed ADR tripwire: the same body-derived check
  // readyForReview() runs — a decision-shaped surface touch requires a
  // docs/decisions/NNNN-*.md record in the diff or an `adr-tripwire:allow
  // <reason>` waiver in the PR body. Body-derived, so this raw path honors
  // the waiver exactly like the canonical path; no flag surface exists.
  if (!prState.baseRefName) throw new Error(`Could not resolve PR #${options.pr} base branch`);
  const adrTripwire = await evaluateAdrTripwire({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    prBody: prState.body,
    repoRoot,
  });
  if (adrTripwire.outcome === "block") {
    return {
      ok: false,
      error: `PR #${options.pr} blocked by the ADR tripwire: ${adrTripwire.reasons.join("; ")}`,
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: true,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
      sizeBudget,
      adrTripwire,
    };
  }

  // A PR that changes the .devloops standingAuthorizations block also needs a
  // fresh head-pinned human approval (same check readyForReview() runs).
  const policyApproval = await verifyPolicyChangeApproval(
    { repo: options.repo, pr: options.pr, headSha, adrTripwire },
    { env, ghCommand, runChild },
  );
  if (!policyApproval.satisfied) {
    return {
      ok: false,
      error: policyChangeApprovalRefusal({ pr: options.pr, headSha, approval: policyApproval }),
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: true,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
      sizeBudget,
      adrTripwire,
      policyApproval,
    };
  }

  // Fail-closed comment-discipline guard (LOCAL-COMMENT-DISCIPLINE):
  // the same added-lines-only check readyForReview() runs — a newly added
  // runtime comment citing issue chronology or over the design-essay
  // threshold blocks unless the comment carries the inline escape marker.
  const commentDiscipline = await evaluateCommentDiscipline({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
  });
  if (commentDiscipline.outcome === "block") {
    return {
      ok: false,
      error: `PR #${options.pr} blocked by comment discipline: ${commentDiscipline.reasons.join("; ")}`,
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: true,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
      sizeBudget,
      adrTripwire,
      commentDiscipline,
    };
  }

  // Fail-closed PR-description contract for a TRACKER-BACKED PR: the
  // deterministic validate-pr-body-spec check, previously wired only to
  // the lightweight/issue-less path, now also runs on a draft PR that
  // closes one or more issues — a linked issue with real ACs is necessary but
  // not sufficient; the PR's OWN body must carry Acceptance criteria +
  // Definition of done checklists, an explicit Non-goals section, and a
  // Closes #N/Fixes #N reference (skills/docs/copilot-loop-operations.md "PR
  // description contract"). `null` (not run) for an issue-less PR — that path
  // stays validate-pr-body-spec's existing --no-issue job, unchanged.
  const sliceRef = extractSliceRef(prState.body);
  const specIssues = prState.closingIssues.length > 0 ? prState.closingIssues : (sliceRef?.keyword === "Refs" ? [sliceRef.issue] : []);
  const prBodySpec = specIssues.length > 0
    ? validateTrackerBackedPrBodySpec({ body: prState.body, closingIssues: specIssues })
    : null;
  if (prBodySpec && !prBodySpec.ok) {
    return {
      ok: false,
      error: `PR #${options.pr} ${prState.closingIssues.length > 0 ? "closes" : "links"} ${specIssues.map((n) => `#${n}`).join(", ")} but its own body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e) => e.code).join(", ")}); the PR body must independently carry Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #N/Fixes #N reference (or a Refs #N [slice: <id>] line).`,
      repo: options.repo,
      pr: options.pr,
      currentHeadSha: headSha,
      draftGateSatisfied: true,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
      sizeBudget,
      adrTripwire,
      prBodySpec,
    };
  }

  return {
    ok: true,
    repo: options.repo,
    pr: options.pr,
    currentHeadSha: headSha,
    draftGateSatisfied: true,
    unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
    draftGate: gate.draftGate,
    draftGateMarker: gate.draftGateMarker,
    sizeBudget,
    adrTripwire,
    prBodySpec,
  };
}

export async function runCli(argv = process.argv.slice(2), runtime = {}) {
  const options = parsePrePrReadyGateCliArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return { ok: true, help: true };
  }
  const result = await prePrReadyGate(options, runtime);
  if (!result.ok) {
    // Failure prints to stderr (existing contract); jq/silent apply there too.
    process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: process.stderr, stderr: process.stderr });
    return result;
  }
  process.exitCode = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout: process.stdout, stderr: process.stderr });
  return result;
}

if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parsePrePrReadyGateCliArgs(process.argv.slice(2)).help);
  runCli().catch((error) => {
                process.stderr.write(`${formatCliError(error, { usage: USAGE })}\n`);
    process.exitCode = 1;
  });
}
