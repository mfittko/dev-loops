#!/usr/bin/env node
import {
  buildParseError,
  formatCliError,
  isDirectCliRun,
} from "../_core-helpers.mts";
import { parseCommandArgs, parsePrNumber, runChild as defaultRunChild } from "../_cli-primitives.mts";
import { fetchDraftGateEvidence } from "../github/_round-ledger.mts";
import { COMMENT_DISCIPLINE_RECOVERY, PR_BODY_SPEC_RECOVERY, describeUnresolvedGateThreadReasons, fetchCiStatus } from "../github/ready-for-review.mts";
import { parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { ghJson as runGhJson } from "@dev-loops/core/github/gh";
import { evaluatePrSizeBudget as realEvaluatePrSizeBudget } from "./check-size-budget.mts";
import { evaluateAdrTripwire as realEvaluateAdrTripwire } from "./_adr-tripwire.mts";
import { verifyPolicyChangeApproval as realVerifyPolicyChangeApproval, policyChangeApprovalRefusal } from "../github/_policy-change-approval.mts";
import { evaluateCommentDiscipline as realEvaluateCommentDiscipline } from "./check-comment-discipline.mts";
import { extractSliceRef } from "@dev-loops/core/github/issue-references";
import { validateTrackerBackedPrBodySpec } from "@dev-loops/core/loop/pr-body-spec";
import { COMMAND_OPTIONS, JQ_OUTPUT_USAGE, runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import type { OptionSpec } from "@dev-loops/core/cli/primitives";
import { CommentTrustConfigError, loadCommentTrustConfig, TRUST_REFUSAL } from "../github/_comment-trust-config.mts";

const USAGE = `Usage:
  pre-pr-ready-gate.mjs --repo <owner/name> --pr <number>

Gate guard for gh pr ready (draft → ready-for-review transition). Blocks
unless a visible clean draft_gate checkpoint verdict exists for the PR's
current head SHA (on either surface it can live on: the round's PR review, or
a legacy verdict issue comment) AND the fail-closed PR size budget
(gates.size) does not return a block outcome (an evidence failure; an
escalate outcome proceeds) AND — for a tracker-backed PR
(one or more closing issue references) — the PR's own body passes the
PR-description contract (Acceptance criteria + Definition of done checklists,
an explicit Non-goals section, and a Closes #N/Fixes #N reference; issue
#1863). This is the guard the raw \`gh pr ready\` hook path runs. Also enforces the fail-closed ADR tripwire (issue
#1867): a PR touching a decision-shaped surface (the trigger list is in
skills/docs/decision-record-contract.md) must add/update a
docs/decisions/NNNN-*.md record or carry \`adr-tripwire:allow <reason>\` in its
PR body. The ADR waiver is body-derived and honored identically on this raw
path. Also enforces the fail-closed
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

const parseError = (message: string) => buildParseError(USAGE)(message);
const PR_VIEW_QUERY = `query($owner:String!, $name:String!, $number:Int!) { repository(owner:$owner, name:$name) { pullRequest(number:$number) { id, isDraft, headRefOid, baseRefName, state, body, closingIssuesReferences(first:10){ nodes{ number } } } } }`;

interface Options extends OutputOptions {
  repo?: string;
  pr?: number;
}

const OPTIONS: Record<string, OptionSpec> = { ...COMMAND_OPTIONS, repo: { type: "string" }, pr: { type: "string" } };

export function parsePrePrReadyGateCliArgs(argv: readonly string[]): Options {
  const args = parseCommandArgs<OutputOptions & { repo?: string; pr?: string }>(argv, OPTIONS, parseError, { flagPattern: /^--/u, positionalLabel: null });
  const options: Options = { help: false, ...args, repo: args.repo?.trim(), pr: undefined };
  if (options.help) return options;
  if (args.pr !== undefined) options.pr = parsePrNumber(args.pr, parseError);
  if (options.repo === undefined || options.pr === undefined) {
    throw parseError("pre-pr-ready-gate requires both --repo <owner/name> and --pr <number>");
  }
  try { parseRepoSlug(options.repo); } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}

interface Gh {
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  runChild: typeof defaultRunChild;
}

async function fetchPrState({ repo, pr }: { repo: string; pr: number }, { env, ghCommand, runChild }: Gh) {
  const [owner, name] = repo.split("/");
  const r = await runGhJson(
    ["api", "graphql", "-f", `query=${PR_VIEW_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`],
    { env, ghCommand, runChild },
  );
  const d = r?.data?.repository?.pullRequest;
  if (!d) throw new Error(`Could not fetch PR #${pr}`);
  const closingIssues = (d.closingIssuesReferences?.nodes ?? [])
    .map((n: { number?: number } | null) => n?.number)
    .filter((n: number) => Number.isInteger(n) && n > 0) as number[];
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

interface Seams {
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  repoRoot?: string;
  runChild?: typeof defaultRunChild;
  evaluatePrSizeBudget?: typeof realEvaluatePrSizeBudget;
  evaluateAdrTripwire?: typeof realEvaluateAdrTripwire;
  verifyPolicyChangeApproval?: typeof realVerifyPolicyChangeApproval;
  evaluateCommentDiscipline?: typeof realEvaluateCommentDiscipline;
}

export async function prePrReadyGate(parsed: Options, { env = process.env, ghCommand = "gh", repoRoot = process.cwd(), runChild = defaultRunChild, evaluatePrSizeBudget = realEvaluatePrSizeBudget, evaluateAdrTripwire = realEvaluateAdrTripwire, verifyPolicyChangeApproval = realVerifyPolicyChangeApproval, evaluateCommentDiscipline = realEvaluateCommentDiscipline }: Seams = {}): Promise<{ ok: boolean; [key: string]: unknown }> {
  // cast: the parser requires both for a run without --help.
  const options = parsed as Options & { repo: string; pr: number };
  const prState = await fetchPrState({ repo: options.repo, pr: options.pr }, { env, ghCommand, runChild });
  const headSha = prState.headRefOid;
  if (!headSha) throw new Error(`Could not resolve PR head SHA`);
  const fail = (error: string, extra: object) => ({ ok: false, error, repo: options.repo, pr: options.pr, currentHeadSha: headSha, ...extra });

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
      return fail(`PR #${options.pr} draft_gate verdict is carried from an earlier head and current-head CI is not green (${ci.status}). Wait for green CI before marking ready for review.`, { draftGateSatisfied: false, unresolvedGateThreadCount: gate.unresolvedGateThreadCount, draftGate: gate.draftGate, draftGateMarker: gate.draftGateMarker });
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
    return fail(reason, {
      draftGateSatisfied: false,
      unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
      draftGate: gate.draftGate,
      draftGateMarker: gate.draftGateMarker,
    });
  }

  const passedGate = {
    draftGateSatisfied: true,
    unresolvedGateThreadCount: gate.unresolvedGateThreadCount,
    draftGate: gate.draftGate,
    draftGateMarker: gate.draftGateMarker,
  };

  // Fail-closed PR size budget (gates.size): the same computation
  // readyForReview() runs, via the shared evaluatePrSizeBudget code path in
  // check-size-budget.mjs. Only a `block` (evidence failure) refuses; an
  // `escalate` proceeds and is cleared by the merge approval.
  if (!prState.baseRefName) throw new Error(`Could not resolve PR #${options.pr} base branch`);
  const sizeBudget = await evaluatePrSizeBudget({
    base: `origin/${prState.baseRefName}`,
    head: headSha,
    repoRoot,
  });
  if (sizeBudget.outcome === "block") {
    return fail(`PR #${options.pr} blocked by size budget: ${sizeBudget.reasons.join("; ")}`, { ...passedGate, sizeBudget });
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
    return fail(`PR #${options.pr} blocked by the ADR tripwire: ${adrTripwire.reasons.join("; ")}`, { ...passedGate, sizeBudget, adrTripwire });
  }

  // A PR that changes the .devloops standingAuthorizations block also needs a
  // fresh head-pinned human approval (same check readyForReview() runs).
  const policyApproval = await verifyPolicyChangeApproval(
    { repo: options.repo, pr: options.pr, headSha, adrTripwire },
    { env, ghCommand, runChild },
  );
  if (!policyApproval.satisfied) {
    return fail(policyChangeApprovalRefusal({ pr: options.pr, headSha, approval: policyApproval as Parameters<typeof policyChangeApprovalRefusal>[0]["approval"] }), { ...passedGate, sizeBudget, adrTripwire, policyApproval });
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
    return fail(`PR #${options.pr} blocked by comment discipline: ${commentDiscipline.reasons.join("; ")}`, { ...passedGate, sizeBudget, adrTripwire, commentDiscipline, recovery: COMMENT_DISCIPLINE_RECOVERY });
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
    return fail(`PR #${options.pr} ${prState.closingIssues.length > 0 ? "closes" : "links"} ${specIssues.map((n) => `#${n}`).join(", ")} but its own body fails the PR-description contract (validate-pr-body-spec: ${prBodySpec.errors.map((e) => e.code).join(", ")}); the PR body must independently carry Acceptance criteria + Definition of done checklists, an explicit Non-goals section, and a Closes #N/Fixes #N reference (or a Refs #N [slice: <id>] line).`, { ...passedGate, sizeBudget, adrTripwire, prBodySpec, recovery: PR_BODY_SPEC_RECOVERY });
  }

  return {
    ok: true,
    repo: options.repo,
    pr: options.pr,
    currentHeadSha: headSha,
    ...passedGate,
    sizeBudget,
    adrTripwire,
    prBodySpec,
  };
}

const SHELL: CommandShell<Options, Awaited<ReturnType<typeof prePrReadyGate>>, Seams> = {
  usage: `${USAGE}\n`,
  parse: parsePrePrReadyGateCliArgs,
  operate: (options, context) => prePrReadyGate(options, context as Seams),
  loadTrust: () => loadCommentTrustConfig(),
  // A failed gate prints its result on stderr.
  outputToStderr: (result) => !result.ok,
  formatError: (error) => (error instanceof CommentTrustConfigError ? TRUST_REFUSAL.formatError(error) : formatCliError(error, { usage: USAGE })),
  errorExit: TRUST_REFUSAL.errorExit,
  strictPaths: false,
};

async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));

export { runCli };
