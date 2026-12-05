#!/usr/bin/env node
import { buildParseError, formatCliError, isCopilotLogin, isDirectCliRun, isGateMachineArtifactBody, normalizeTimestamp, parseJsonText } from "../_core-helpers.mjs";
import { resolveDraftGateAdjustedRoundCount as sharedDraftGateAdjustedRoundCount } from "../github/_gate-finding-surface.mjs";
import { parsePrNumber, requireTokenValue, runChild as defaultRunChild } from "../_cli-primitives.mjs";
import { detectPostConvergenceSignificantChange } from "./_post-convergence-change.mjs";
import { resolveCarriedConvergence, resolvePostConvergenceReviewSuppressed } from "./_copilot-convergence-carry.mjs";
import { resolvePrConflicts } from "./resolve-pr-conflicts.mjs";
import { parseCopilotBodyDispositionMarker, parseReviewBodyDispositionMarkers } from "../github/_copilot-body-disposition.mjs";
import { isTrustedRestComment, UNTRUSTED_CONVERSATION_COMMENT_REMEDY } from "@dev-loops/core/github/comment-trust";
import { detectRepoSlug, parseRepoSlug } from "@dev-loops/core/github/repo-slug";
import { resolveRunId, resolveRuntimeHarness } from "@dev-loops/core/loop/run-context";
import { fanoutUnavailableError } from "@dev-loops/core/loop/gate-fanin";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadDevLoopConfigStrict, resolveClassifyRules, resolveEffectiveCopilotRoundCap, resolveRefinement, resolveRequireCopilotConvergenceAtLatestHead } from "@dev-loops/core/config";
import { autoDetectSnapshot } from "./detect-copilot-loop-state.mjs";
import { performCopilotReviewRequest } from "../github/request-copilot-review.mjs";
import { detectInternalOnly as detectPrInternalOnly } from "./detect-internal-only-pr.mjs";
import { applyConfirmedReviewRequest, interpretLoopState, NEXT_ACTIONS, reopenRoundCapCycle, STATE, summarizeLoopInterpretation, toSharedRequestStatus, TRANSITIONS } from "@dev-loops/core/loop/copilot-loop-state";
import { PR_LIFECYCLE_STATE } from "@dev-loops/core/loop/pr-lifecycle";
import { ensureAsyncRunnerOwnership, releaseAsyncRunnerOwnership } from "./_pr-runner-coordination.mjs";
import { resolveRepoRoot } from "./_repo-root-resolver.mjs";


import {
  EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY,
  enforceExternalHealthyWaitTimeout,
} from "@dev-loops/core/loop/timeout-policy";
import { parseArgs } from "node:util";
import { JQ_OUTPUT_PARSE_OPTIONS, JQ_OUTPUT_USAGE, emitResult, matchJqOutputToken } from "../lib/jq-output.mjs";
import {
  DEFAULT_POLL_INTERVAL_MS,
  COPILOT_REVIEW_WAIT_TIMEOUT_MS,
} from "@dev-loops/core/loop/policy-constants";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mjs";
const VALID_WATCH_STATUSES = new Set(["changed", "timeout", "idle"]);
const REMOVED_FLAGS = new Set([
  "--force-rerequest-review",
]);
const USAGE = `Usage: copilot-pr-handoff.mjs --pr <number> [--repo <owner/name>] [--watch-status <changed|timeout|idle>]
Detect the Copilot-loop state for a PR, request Copilot review only when
a new request is still needed, and emit the recommended next action with
exact parameters.
Required:
  --pr <number>         Pull request number
Optional:
  --repo <owner/name>   Repository slug (e.g. owner/repo). Auto-detected from git remote when omitted.
  --codex-reviewer-spawn-unavailable
                        Internal signal: the running Codex coordinator observed
                        no collaboration.spawn_agent in its actual tool surface.
                        Resolve full lifecycle routing before claiming a runner;
                        FANOUT_UNAVAILABLE stops without gate evidence. Omit on
                        ordinary PR-entry retry in a verified child with spawn.
  --watch-status <status>   Refresh deterministic loop state after a prior
                           watcher result (changed|timeout|idle). This mode
                           never requests review; it only re-detects state,
                           including the requester's converged-once carry.
  --lightweight         This PR is light-dispatched (#1210): compose the
                        Copilot round cap with localImplementation.lightMode.
                        maxCopilotRounds (default 1) via
                        min(lightMode.maxCopilotRounds, refinement.maxCopilotRounds)
                        instead of using refinement.maxCopilotRounds alone.
                        refinement.maxCopilotRounds: 0 still disables Copilot
                        rounds even with --lightweight.
Output (stdout, JSON):
  Missing-spawn full-gate refusal (exit 1):
  { "ok": false, "action": "stop", "code": "FANOUT_UNAVAILABLE", "routeToConductor": true,
    "error": "...", "repo": "...", "pr": N, "headSha": "...", "gate": "...",
    "missingTool": "collaboration.spawn_agent", "recovery": "..." }
  { "ok": true, "action": "watch"|"fix"|"stop", "state": "...",
    "allowedTransitions": [...], "nextAction": "...", "snapshot": {...},
    "reviewRequestStatus"?: "...", "watchStatus"?: "...",
    "fixerDispositionWarning"?: { "warning": "...", "incomplete": [{ "threadId": "...", "failedStep": "..." }] },
    "suppressedPostConvergence"?: true, "suppressedPostConvergenceDocsOnly"?: true,
    "carriedConvergence"?: { "source", "sourceReviewId", "sourceHeadSha", "reason", "bodyDisposition" },
    "carryUnverified"?: "carry facts unavailable",
    "autoRerequestEligible": true|false, "sameHeadCleanConverged": true|false,
    "roundCapCleanEligible": true|false, "loopDisposition": "...", "terminal": true|false,
    "requestWatchContract": {
      "action": "watch"|"fix"|"stop",
      "nextAction": "...",
      "requestStatus": "requested"|"already-requested"|"unavailable"|"failed"|"none",
      "routingState": "copilot_request_confirmed_waiting"|"ready_state_needs_copilot_request"|"draft_reset_requires_ready_state_reentry"|"non_ready_state",
      "watchEntryConfirmed": true|false,
      "watchArgs": { ... }|null,
      "stopState"?: "unavailable"|"blocked"|"draft_requires_ready_state_reentry"|"no_automatic_next_step"
    },
    "watchTimeoutPolicy"?: { "classification": "...", "minimumTimeoutMs": N, "defaultTimeoutMs": N },
    "watchArgs"?: { "repo": "...", "pr": N, "pollIntervalMs": N, "timeoutMs": N } }
Actions:
  watch   Copilot review was requested; use watchArgs with probe-copilot-review.mjs
  fix     Unresolved feedback exists; address it before re-requesting review
  stop    No automatic Copilot-sub-loop step; not necessarily a blocked or completed PR lifecycle
Stop interpretation: see "Interpreting Copilot completion versus PR lifecycle completion" in skills/docs/copilot-loop-state-graph.md. A clean terminal or direct_gate open PR consults fresh loop gate-coordination, whose nextAction supersedes any pre_approval_gate hint here.
suppressedPostConvergenceDocsOnly:
  Present (true) only when strict mode found the post-convergence head bump, at or
  below the round cap, to be a provable pure doc/prose or integrate-only delta, so
  no fresh Copilot round was placed.
  This is a clean terminal Copilot outcome (action=stop): consult fresh canonical
  gate coordination, which may permit pre-approval or require draft-evidence
  reconciliation. Never enter a Copilot wait merely because no round was placed.
  requestWatchContract.requestStatus is "none" (no active request).
suppressedPostConvergence:
  Present (true) only when the request tool returned suppressed_post_convergence:
  converged-once mode (the default; refinement.requireCopilotConvergenceAtLatestHead
  is false) found the latest Copilot review converged on an earlier head, so no
  fresh Copilot round was placed. In that mode a post-convergence change never
  reopens a cycle at the round cap. Consult fresh canonical gate coordination;
  do not infer pre-approval permission or enter a Copilot wait.
  requestWatchContract.requestStatus is "none" for this case.
carriedConvergence:
  Present only on a --watch-status readback that would otherwise read
  ready_to_rerequest_review and where the request tool would suppress the
  request (converged-once carry or operator marker). The state then maps to
  the suppressed disposition above and "reason" is the requester's machine
  reason.
carryUnverified:
  Present only on such a readback when the carry facts cannot be fetched.
  The value is the reason string "carry facts unavailable". The state stays
  ready_to_rerequest_review, and the advice is unverified against the
  request tool.
Watch refresh rule:
  watcher timeout/idle is observational only. Re-run this helper with
  --watch-status. Terminal outcomes end the Copilot watch and follow the stop
  interpretation above, not unconditional lifecycle continuation or abortion.
  Pending or unresolved states remain non-terminal even after a timeout.
Watch defaults:
  pollIntervalMs  60000  (1 minute)
  timeoutMs       1800000   (30 minutes)
Error output (stderr, JSON):
  Argument/usage errors:
    { "ok": false, "error": "...", "usage": "..." }
  gh/runtime failures:
    { "ok": false, "error": "..." }
${JQ_OUTPUT_USAGE}
Exit codes:
  0  Success
  1  Argument error, gh failure or FANOUT_UNAVAILABLE
  2  Invalid --jq filter
  3  Comment trust config refused (stderr JSON with a state field)`.trim();
const POST_CONVERGENCE_SUPPRESSED_NEXT_ACTION = "The converged Copilot review stands for this head, so no Copilot round was placed; continue to pre_approval_gate instead of re-requesting Copilot review";
// The converged review stands for this head: route to the same stop/terminal,
// pre_approval_gate-bound disposition as the clean round-cap fallback.
function toPostConvergenceSuppressed(interpretation) {
  return {
    ...interpretation,
    state: STATE.ROUND_CAP_CLEAN_FALLBACK,
    nextAction: POST_CONVERGENCE_SUPPRESSED_NEXT_ACTION,
    allowedTransitions: [...(TRANSITIONS[STATE.ROUND_CAP_CLEAN_FALLBACK] || [])],
    autoRerequestEligible: false,
  };
}
const WATCH_STATES = new Set([
  STATE.WAITING_FOR_COPILOT_REVIEW,
]);
const FIX_STATES = new Set([
  STATE.UNRESOLVED_FEEDBACK_PRESENT,
  STATE.ALREADY_FIXED_NEEDS_REPLY_RESOLVE,
  STATE.INTERNAL_TOOLING_DIRECT_GATE,
]);
function summarizeRequestWatchContract({
  interpretation,
  action,
  requestStatus,
  watchArgs,
}) {
  let routingState = "non_ready_state";
  if (action === "watch" && (requestStatus === "requested" || requestStatus === "already-requested")) {
    routingState = "copilot_request_confirmed_waiting";
  } else if (interpretation.state === STATE.PR_DRAFT) {
    routingState = "draft_reset_requires_ready_state_reentry";
  } else if (
    interpretation.state === STATE.PR_READY_NO_FEEDBACK
    || interpretation.state === STATE.READY_TO_REREQUEST_REVIEW
    && interpretation.sameHeadCleanConverged !== true
  ) {
    routingState = PR_LIFECYCLE_STATE.READY_STATE_NEEDS_COPILOT_REQUEST;
  } else if (interpretation.state === STATE.INTERNAL_TOOLING_DIRECT_GATE) {
    routingState = "internal_tooling_skip_copilot";
  }
  let stopState;
  if (action === "stop") {
    if (interpretation.state === STATE.REVIEW_REQUEST_UNAVAILABLE) {
      stopState = "unavailable";
    } else if (interpretation.state === STATE.BLOCKED_NEEDS_USER_DECISION) {
      stopState = "blocked";
    } else if (interpretation.state === STATE.PR_DRAFT) {
      stopState = "draft_requires_ready_state_reentry";
    } else {
      stopState = "no_automatic_next_step";
    }
  }
  return {
    action,
    nextAction: interpretation.nextAction,
    requestStatus,
    routingState,
    watchEntryConfirmed: action === "watch" && watchArgs !== undefined,
    watchArgs: watchArgs ?? null,
    stopState,
  };
}
const parseError = buildParseError(USAGE);
function rejectRemovedFlag(token) {
  throw parseError(
    `${token} has been removed. Copilot re-requests are managed internally. Omit the flag.`,
  );
}
export function parseHandoffCliArgs(argv, { cwd = process.cwd() } = {}) {
  const options = {
    help: false,
    repo: undefined,
    pr: undefined,
    watchStatus: undefined,
    lightweight: false,
    jq: undefined,
    silent: false,
  };
  const { tokens } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      pr: { type: "string" },
      "watch-status": { type: "string" },
      lightweight: { type: "boolean" },
      "codex-reviewer-spawn-unavailable": { type: "boolean" },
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
    if (token.name === "help") {
      options.help = true;
      return options;
    }
    if (REMOVED_FLAGS.has(token.rawName)) {
      rejectRemovedFlag(token.rawName);
    }
    if (token.name === "repo") {
      options.repo = requireTokenValue(token, parseError).trim();
      continue;
    }
    if (token.name === "pr") {
      options.pr = parsePrNumber(requireTokenValue(token, parseError), parseError);
      continue;
    }
    if (token.name === "watch-status") {
      const watchStatus = requireTokenValue(token, parseError).trim().toLowerCase();
      if (!VALID_WATCH_STATUSES.has(watchStatus)) {
        throw parseError(`--watch-status must be one of: ${[...VALID_WATCH_STATUSES].join(", ")}`);
      }
      options.watchStatus = watchStatus;
      continue;
    }
    if (token.name === "lightweight") {
      options.lightweight = true;
      continue;
    }
    if (token.name === "codex-reviewer-spawn-unavailable") {
      options.codexReviewerSpawnUnavailable = true;
      continue;
    }
    if (matchJqOutputToken(token, options, (t) => requireTokenValue(t, parseError))) continue;
    throw parseError(`Unknown argument: ${token.rawName}`);
  }
  if (options.pr === undefined) {
    throw parseError("copilot-pr-handoff requires --pr <number>");
  }
  if (options.repo === undefined) {
    options.repo = detectRepoSlug(cwd);
    if (!options.repo) {
      throw parseError(
        "Repo auto-detection failed. " +
        "Run from a git repo checkout or provide --repo <owner/name>."
      );
    }
  }
  try {
    parseRepoSlug(options.repo);
  } catch (error) {
    throw parseError(error instanceof Error ? error.message : String(error));
  }
  return options;
}
/**
 * Detect recent human (non-bot) comments on a PR since the last subagent action.
 * Determines "last subagent action" by finding the most recent bot/Copilot comment
 * on the PR issue comments. If a human comment exists after that timestamp, the
 * loop should pause for operator review.
 * Returns { paused: true, humanComments: [...] } when human comments need attention.
 */
/** ADR 0247: logins only, never comment text; omitted when nothing was skipped. */
function skippedUntrustedField(check) {
  const logins = check?.skippedUntrusted ?? [];
  return logins.length > 0 ? { skippedUntrustedComments: { logins, remedy: UNTRUSTED_CONVERSATION_COMMENT_REMEDY } } : {};
}

export async function detectRecentHumanComments({ repo, pr, claimedAtMs }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  try {
    const result = await runChild(
      ghCommand,
      ["api", `repos/${repo}/issues/${pr}/comments`, "--paginate", "--jq", ".[]"],
      env,
    );
    if (result.code !== 0) {
      return { paused: false, error: "comment_fetch_failed", detail: "Failed to fetch PR comments; human comment detection unavailable." };
    }
    const lines = result.stdout.trim().split("\n").filter(Boolean);
    if (lines.length === 0) {
      return { paused: false };
    }
    let comments;
    try {
      comments = lines.map((line) => JSON.parse(line));
    } catch {
      return { paused: false, error: "comment_parse_failed", detail: "Failed to parse PR comments JSON; human comment detection unavailable." };
    }
    if (!Array.isArray(comments)) {
      return { paused: false };
    }

    // Find the most recent bot/Copilot comment timestamp (last subagent action)
    let lastBotActionMs = null;
    for (const comment of comments) {
      const authorLogin = comment?.user?.login ?? "";
      if (!isCopilotLogin(authorLogin)) {
        continue;
      }
      const createdAt = normalizeTimestamp(comment?.created_at);
      if (createdAt !== null && (lastBotActionMs === null || createdAt > lastBotActionMs)) {
        lastBotActionMs = createdAt;
      }
    }

    // If no Copilot comments found, use the run's claim time as baseline when available
    if (lastBotActionMs === null) {
      if (typeof claimedAtMs === "number" && claimedAtMs > 0) {
        lastBotActionMs = claimedAtMs;
      } else {
        return { paused: false };
      }
    }

    // Find human comments after the last bot action
    const humanComments = [];
    const skippedUntrusted = new Set();
    for (const comment of comments) {
      const authorLogin = comment?.user?.login ?? "";
      const authorType = comment?.user?.type ?? "";
      // Skip bot authors (GitHub type "Bot") and Copilot
      if (authorType === "Bot" || isCopilotLogin(authorLogin)) {
        continue;
      }
      const createdAt = normalizeTimestamp(comment?.created_at);
      // Only in-window comments count: older ones were already visible before the last bot action.
      if (createdAt === null || createdAt <= lastBotActionMs) {
        continue;
      }
      // ADR 0247: a non-maintainer comment is never handed to the coordinator (no bodyPreview, no pause).
      if (!isTrustedRestComment(comment)) {
        skippedUntrusted.add(authorLogin || "unknown");
        continue;
      }
      // Skip if comment body is a gate verdict comment (system action, not operator input)
      const body = typeof comment?.body === "string" ? comment.body : "";
      if (body.includes("Gate review:") || body.includes("**draft_gate**") || body.includes("**pre_approval_gate**") || isGateMachineArtifactBody(body)) {
        continue;
      }
      // The loop's own fixer and judge-bound disposition markers are tool output, whatever login `gh` posts under.
      // shortcut: markers are not matched to loop records, a pasted marker silences a comment; upgrade if abused.
      const copilotMarker = parseCopilotBodyDispositionMarker(body);
      if (parseReviewBodyDispositionMarkers(body).length > 0 || copilotMarker?.fixSha || copilotMarker?.judgeBinding) {
        continue;
      }
      humanComments.push({
        id: comment.id,
        author: authorLogin,
        createdAt: comment.created_at,
        bodyPreview: body.slice(0, 200),
      });
    }

    return {
      paused: humanComments.length > 0,
      humanComments: humanComments.length > 0 ? humanComments : undefined,
      ...(skippedUntrusted.size > 0 ? { skippedUntrusted: [...skippedUntrusted] } : {}),
      lastBotCommentAt: lastBotActionMs !== null ? new Date(lastBotActionMs).toISOString() : undefined,
    };
  } catch {
    return { paused: false, error: "unexpected_error", detail: "Unexpected error during human comment detection." };
  }
}

// Facts needed by the round-cap escape-hatch significant-change detector: the
// current head, the Copilot reviews (to find the last reviewed head), and the
// PR's changed files. Fetched only when the interpreter already resolved
// ROUND_CAP_CLEAN_FALLBACK, so this extra call is off the hot path.
// The carry predicate takes the draft-gate-adjusted round count, as the
// detector, the request tool and merge do; a raw count would treat a reset
// review as at the cap. Best-effort: a gate-evidence read failure keeps the raw count.
function resolveDraftGateAdjustedRoundCount(options, facts, rawCount, effectiveCap, runtime) {
  return sharedDraftGateAdjustedRoundCount({ repo: options.repo, pr: options.pr, currentHeadSha: facts?.headRefOid, reviews: facts?.reviews, rawCount, effectiveCap }, runtime);
}

async function fetchReopenCycleFacts({ repo, pr }, { env = process.env, ghCommand = "gh", runChild = defaultRunChild } = {}) {
  let result;
  try {
    result = await runChild(
      ghCommand,
      ["pr", "view", String(pr), "--repo", repo, "--json", "headRefOid,reviews,files"],
      env,
    );
  } catch {
    // A spawn failure (e.g. gh missing) reads as unavailable facts, same as a non-zero exit.
    return null;
  }
  if (result.code !== 0) {
    return null;
  }
  try {
    return parseJsonText(result.stdout, { label: "gh pr view reopen-cycle facts" });
  } catch {
    return null;
  }
}

// A PR whose base has diverged into a merge conflict reports mergeable
// CONFLICTING / mergeStateStatus DIRTY. GitHub does NOT dispatch pull_request CI
// on such a branch, so any loop that proceeds to a CI/review wait there waits
// forever (the deadlock). BEHIND is not itself a deadlock, but pickup integrates
// the base then too so the branch re-gates current.
export function isConflictingMergeState(snapshot) {
  return snapshot?.mergeStateStatus === "DIRTY" || snapshot?.mergeable === "CONFLICTING";
}
export function isBehindBaseMergeState(snapshot) {
  return snapshot?.mergeStateStatus === "BEHIND";
}

// Default base integration: the sanctioned resolve-pr-conflicts.mjs fetches
// origin/<base>, merges (auto-resolving ONLY the safe additive CHANGELOG case
// and root lockfiles, else fail-closed), parse-checks the merged .mjs files, verifies the resolved files with the base validation.paths, and pushes. It operates on repoRoot's
// checked-out branch, so repoRoot MUST be the PR head's worktree (the sanctioned
// per-PR pickup checkout) — the same assumption the resolve-pr-conflicts CLI
// carries. Injected in tests.
async function defaultIntegrateBase({ repoRoot, base }, { env = process.env } = {}) {
  return resolvePrConflicts(
    { repoRoot, base: base ?? null, verify: true, push: true },
    { env },
  );
}

// Deterministic PR-pickup preflight (#deadlock): integrate the base branch FIRST,
// before any gate or CI-wait, and NEVER enter a CI-wait on a CONFLICTING/DIRTY
// branch. Returns `integrated` (head advanced → re-baseline and re-gate),
// `blocked` (fail closed — resolve the conflict before gating), or `none`.
export async function runBasePickupPreflight(
  { repo, pr, snapshot, repoRoot, watchStatus },
  { env = process.env, integrateBase = defaultIntegrateBase } = {},
) {
  if (!snapshot?.prExists || snapshot.prMerged || snapshot.prClosed) {
    return { action: "none", integrated: false, reason: "no_open_pr" };
  }
  const conflicting = isConflictingMergeState(snapshot);
  const behind = isBehindBaseMergeState(snapshot);
  if (!conflicting && !behind) {
    // ponytail: UNKNOWN/null merge state (GitHub still computing it, common
    // right after a push) reads as non-conflicting here and proceeds. This is
    // bounded and self-correcting, not a re-opened deadlock: once GitHub
    // computes DIRTY, the very next watch-refresh cycle hits the conflicting
    // guard below and blocks. Add an explicit UNKNOWN re-poll only if that
    // one-cycle window is ever shown to matter in practice.
    return { action: "none", integrated: false, mergeStateStatus: snapshot.mergeStateStatus ?? null };
  }
  // Pass the PR's actual base through; when it is unknown (null) let
  // resolve-pr-conflicts derive it from `gh pr view` rather than defaulting to
  // "main" — a repo whose base is not main must never merge the wrong branch.
  // baseLabel is display-only (messages), where "main" is a readable fallback.
  const base = snapshot.baseRefName ?? null;
  const baseLabel = base ?? "main";
  // A watch-refresh re-entry polls the same head; it MUST NOT auto-integrate
  // (that would merge/push on every poll) but MUST still refuse to re-enter a
  // CI-wait while conflicting.
  if (watchStatus !== undefined) {
    if (conflicting) {
      return {
        action: "blocked",
        integrated: false,
        base: baseLabel,
        conflicting: true,
        mergeStateStatus: snapshot.mergeStateStatus ?? null,
        message: `PR #${pr} is CONFLICTING/DIRTY against ${baseLabel}; GitHub cannot dispatch CI on a conflicted branch, so no CI-wait is entered (FACADE-NEVER-CI-WAIT-WHILE-DIRTY). Integrate origin/${baseLabel} first (resolve-pr-conflicts.mjs) and re-gate (FACADE-PICKUP-INTEGRATE-BASE-FIRST).`,
      };
    }
    return { action: "none", integrated: false, mergeStateStatus: snapshot.mergeStateStatus ?? null };
  }
  try {
    const res = await integrateBase({ repoRoot, base }, { env });
    return {
      action: "integrated",
      integrated: true,
      base: res?.base ?? baseLabel,
      resolveAction: res?.action ?? null,
      pushed: Boolean(res?.pushed),
    };
  } catch (error) {
    return {
      action: "blocked",
      integrated: false,
      base: baseLabel,
      conflicting,
      mergeStateStatus: snapshot.mergeStateStatus ?? null,
      conflictFiles: Array.isArray(error?.conflictFiles) ? error.conflictFiles : undefined,
      message: `PR #${pr} cannot enter a CI-wait: it could not be integrated with origin/${baseLabel}: ${error instanceof Error ? error.message : String(error)}. Resolve the conflict, push, and re-gate at the new head (FACADE-PICKUP-INTEGRATE-BASE-FIRST / FACADE-NEVER-CI-WAIT-WHILE-DIRTY).`,
    };
  }
}

export async function runHandoff(options, { env = process.env, ghCommand = "gh", runChild = defaultRunChild, repoRoot, integrateBase, execPreflight = execFileSync, ensureRunnerOwnership = ensureAsyncRunnerOwnership, performReview = performCopilotReviewRequest } = {}) {
  // Single resolved repo root for config + runner-coordination reads/writes.
  // Defaults to the checkout's git toplevel (production); an injected repoRoot
  // keeps the whole cascade hermetic when driven in-process.
  const resolvedRepoRoot = repoRoot ?? resolveRepoRoot(process.cwd());
  // A config load error refuses before any ownership claim or gh read.
  const config = await loadDevLoopConfigStrict({ repoRoot: resolvedRepoRoot });
  if (options.codexReviewerSpawnUnavailable === true && resolveRuntimeHarness(env) === "codex") {
    const read = (script, args) => JSON.parse(execPreflight(process.execPath,
      [fileURLToPath(new URL(script, import.meta.url)), ...args],
      { cwd: resolvedRepoRoot, env, encoding: "utf8", timeout: 60_000, maxBuffer: 10 * 1024 * 1024 }));
    const target = ["--repo", options.repo, "--pr", String(options.pr)];
    // Live routing wins over startup/retained state; coordination may release an existing terminal claim.
    const route = read("./detect-pr-gate-coordination-state.mjs", [...target, ...(options.lightweight ? ["--lightweight"] : [])]);
    const gate = { run_draft_gate: "draft_gate", run_pre_approval_gate: "pre_approval_gate" }[route.nextAction];
    if (route.ok === true && gate) {
      const { pr } = read("../github/view-pr.mjs", [...target, "--json", "headRefOid,baseRefName,labels"]);
      // A moved head goes through ordinary handoff and final runbook rechecks, never a stale refusal.
      if (pr.headRefOid === route.currentHeadSha) {
        const dispatch = read("./resolve-gate-dispatch.mjs", ["--gate", gate === "draft_gate" ? "draft" : "preApproval",
          "--base", `origin/${pr.baseRefName}`, "--head", pr.headRefOid,
          ...(pr.labels.some((label) => label.name.toLowerCase() === "gate:full") ? ["--full-label"] : [])]);
        if (dispatch.ok === true && dispatch.mode === "full_fanout") {
          const missingTool = "collaboration.spawn_agent";
          const recovery = `Retry the ordinary PR entry for ${options.repo} PR #${options.pr} in a verified Codex child exposing ${missingTool}; inspect its tools again and omit --codex-reviewer-spawn-unavailable when present.`;
          const error = fanoutUnavailableError(`${options.repo} PR #${options.pr}, head ${pr.headRefOid}, ${gate}: missing ${missingTool}. ${recovery}`);
          return { ok: false, action: "stop", code: error.code, routeToConductor: error.routeToConductor,
            error: error.message, repo: options.repo, pr: options.pr, headSha: pr.headRefOid, gate, missingTool, recovery };
        }
      }
    }
  }
  const runnerOwnership = await ensureRunnerOwnership({
    repo: options.repo,
    pr: options.pr,
    env,
    cwd: resolvedRepoRoot,
    claimIfMissing: true,
    // A confirmed-dead or stale competing claim (recorded exit signal or past
    // the stale-max-age window) is taken over so pre-flight handoff proceeds
    // instead of returning a blocking stop against a leaked lock. Genuinely live
    // owners still stand this handoff down (one-runner-per-PR preserved).
    supersedeStale: true,
  });
  if (!runnerOwnership.ok) {
    return {
      ok: true,
      action: "stop",
      state: STATE.BLOCKED_NEEDS_USER_DECISION,
      allowedTransitions: [],
      nextAction: runnerOwnership.message,
      autoRerequestEligible: false,
      sameHeadCleanConverged: false,
      roundCapCleanEligible: false,
      loopDisposition: "blocked",
      terminal: true,
      snapshot: { repo: options.repo, pr: options.pr },
      runnerOwnership,
      requestWatchContract: {
        action: "stop",
        nextAction: runnerOwnership.message,
        requestStatus: "none",
        routingState: "non_ready_state",
        watchEntryConfirmed: false,
        watchArgs: null,
        stopState: "blocked",
      },
    };
  }
  let snapshot = await autoDetectSnapshot(
    { repo: options.repo, pr: options.pr },
    { env, ghCommand, runChild },
  );
  // Deterministic PR-pickup preflight (#deadlock): integrate the base branch
  // FIRST — before any gate or CI-wait — and never enter a CI-wait on a
  // CONFLICTING/DIRTY branch (GitHub cannot dispatch CI there, so the wait never
  // ends). Runs ahead of loop interpretation so integration precedes gate/CI.
  const basePickup = await runBasePickupPreflight(
    { repo: options.repo, pr: options.pr, snapshot, repoRoot: resolvedRepoRoot, watchStatus: options.watchStatus },
    { env, integrateBase },
  );
  if (basePickup.action === "blocked") {
    const runnerRelease = await releaseAsyncRunnerOwnership({
      repo: options.repo,
      pr: options.pr,
      env,
      cwd: resolvedRepoRoot,
    });
    return {
      ok: true,
      action: "stop",
      state: STATE.BLOCKED_NEEDS_USER_DECISION,
      allowedTransitions: [],
      nextAction: basePickup.message,
      autoRerequestEligible: false,
      sameHeadCleanConverged: false,
      roundCapCleanEligible: false,
      loopDisposition: "blocked",
      terminal: true,
      snapshot,
      runnerOwnership,
      runnerRelease,
      basePickupPreflight: basePickup,
      requestWatchContract: {
        action: "stop",
        nextAction: basePickup.message,
        requestStatus: "none",
        routingState: "non_ready_state",
        watchEntryConfirmed: false,
        watchArgs: null,
        stopState: "blocked",
      },
    };
  }
  if (basePickup.integrated) {
    // The base integration advanced the head; re-baseline at the new head so the
    // gate / CI re-runs there (re-gate-on-new-head).
    snapshot = await autoDetectSnapshot(
      { repo: options.repo, pr: options.pr },
      { env, ghCommand, runChild },
    );
  }
  const refinementConfig = resolveRefinement(config.config);
  if (options.lightweight) {
    // Compose (not replace) the round cap for light-dispatched PRs:
    // min(lightMode.maxCopilotRounds ?? 1, refinement.maxCopilotRounds), so
    // maxCopilotRounds: 0 still disables Copilot rounds everywhere.
    refinementConfig.maxCopilotRounds = resolveEffectiveCopilotRoundCap(
      config.config,
      { lightweight: true },
    );
  }
  const requireCopilotConvergenceAtLatestHead = resolveRequireCopilotConvergenceAtLatestHead(config.config);
  let interpretation = interpretLoopState(snapshot, refinementConfig);

  // Check for human comments since last subagent action
  // Only active in async subagent context (DEVLOOPS_RUN_ID set)
  let humanCommentCheck = { paused: false };
  if (resolveRunId(env, { cwd: resolvedRepoRoot })) {
    humanCommentCheck = await detectRecentHumanComments(
      { repo: options.repo, pr: options.pr, claimedAtMs: runnerOwnership?.activeRun?.claimedAt ? new Date(runnerOwnership.activeRun.claimedAt).getTime() : undefined },
      { env, ghCommand, runChild },
    );
  }
  const TERMINAL_STATES = new Set([STATE.NO_PR, STATE.DONE, STATE.BLOCKED_NEEDS_USER_DECISION]);
  const humanCommentUnavailable = humanCommentCheck.error && !humanCommentCheck.paused;
  if ((humanCommentCheck.paused || humanCommentUnavailable) && !TERMINAL_STATES.has(interpretation.state)) {
    const runnerRelease = await releaseAsyncRunnerOwnership({
      repo: options.repo,
      pr: options.pr,
      env,
      cwd: resolvedRepoRoot,
    });
    return {
      ok: true,
      action: "stop",
      state: STATE.BLOCKED_NEEDS_USER_DECISION,
      allowedTransitions: [],
      nextAction: humanCommentCheck.paused
        ? "Human comment detected on PR since last subagent action; review the comment(s) before continuing the automated loop."
        : `Human comment detection unavailable (${humanCommentCheck.error}); review PR comments manually before continuing.`,
      autoRerequestEligible: false,
      sameHeadCleanConverged: false,
      roundCapCleanEligible: false,
      loopDisposition: "blocked",
      terminal: true,
      snapshot,
      runnerOwnership,
      runnerRelease,
      ...skippedUntrustedField(humanCommentCheck),
      humanCommentPause: {
        reason: humanCommentCheck.paused ? "human_comment_detected" : "human_comment_check_unavailable",
        error: humanCommentCheck.error || undefined,
        humanComments: humanCommentCheck.humanComments,
        lastBotCommentAt: humanCommentCheck.lastBotCommentAt,
      },
      requestWatchContract: {
        action: "stop",
        nextAction: humanCommentCheck.paused
        ? "Human comment detected on PR since last subagent action; review the comment(s) before continuing the automated loop."
        : `Human comment detection unavailable (${humanCommentCheck.error}); review PR comments manually before continuing.`,
        requestStatus: "none",
        routingState: "non_ready_state",
        watchEntryConfirmed: false,
        watchArgs: null,
        stopState: "blocked",
      },
    };
  }


  // Detect internal tooling PRs — suppress Copilot review request step entirely.
  // Internal-only PRs (scripts/docs/tests/config) skip the request, not just the wait.
  let internalOnlySkipCopilot = false;
  // Config opt-out: maxCopilotRounds: 0 disables the external Copilot review
  // gate for the repo (local-harness-only review). Treat it like an internal-only PR
  // — skip the request, not just the wait — regardless of stub/sequence mode. This
  // mirrors the gate-coordination side, which routes maxCopilotRounds: 0 to internal_only.
  if (refinementConfig?.maxCopilotRounds === 0 &&
      options.watchStatus === undefined &&
      (interpretation.state === STATE.PR_READY_NO_FEEDBACK ||
       interpretation.state === STATE.READY_TO_REREQUEST_REVIEW)) {
    internalOnlySkipCopilot = true;
    interpretation = {
      ...interpretation,
      state: STATE.INTERNAL_TOOLING_DIRECT_GATE,
      nextAction: NEXT_ACTIONS[STATE.INTERNAL_TOOLING_DIRECT_GATE],
      allowedTransitions: TRANSITIONS[STATE.INTERNAL_TOOLING_DIRECT_GATE] || [STATE.DONE],
    };
  }
  // Skip internal detection in sequential stub/test mode to avoid consuming stub entries.
  // Claims-mode stubs handle interleaved calls; detection runs normally.
  // Run again after a draft-gate reinterpretation below, which can newly reach a requestable state.
  const applyInternalOnlyDetection = async () => {
    if (
      !internalOnlySkipCopilot &&
      (!env.GH_SEQUENCE_PATH || env.GH_STUB_MODE === "claims") &&
      options.watchStatus === undefined &&
      (interpretation.state === STATE.PR_READY_NO_FEEDBACK ||
        interpretation.state === STATE.READY_TO_REREQUEST_REVIEW)
    ) {
      try {
        const internalCheck = await detectPrInternalOnly(options, { env, ghCommand, runChild });
        if (internalCheck.ok && internalCheck.internalOnly) {
          internalOnlySkipCopilot = true;
          interpretation = {
            ...interpretation,
            state: STATE.INTERNAL_TOOLING_DIRECT_GATE,
            nextAction: NEXT_ACTIONS[STATE.INTERNAL_TOOLING_DIRECT_GATE],
            allowedTransitions: TRANSITIONS[STATE.INTERNAL_TOOLING_DIRECT_GATE] || [STATE.DONE],
          };
        }
      } catch {
        // Best-effort: if detection fails, fall through to normal request behavior
      }
    }
  };
  await applyInternalOnlyDetection();

  // In-flight-rerequest race: the interpreter routes to
  // ROUND_CAP_CLEAN_FALLBACK even when a Copilot review is REQUESTED and pending
  // on the current head, because at the cap it treats any assignment as a stale
  // leftover (copilot-loop-state.mjs). An in-flight request is usually a fresh
  // review genuinely coming (e.g. a force-rerequest for a significant
  // post-convergence change) — but it can also be a stale at-cap assignment
  // mislabeled as requested, as detect-copilot-loop-state.mjs's own fallback
  // notes. Proceeding to pre_approval_gate on a real in-flight review would skip
  // it, and detect-pr-gate-coordination-state gates pre-approval here. The reopen escape
  // hatch below can only recover the wait verdict via a SECOND, fail-silent gh
  // fetch (fetchReopenCycleFacts) whose failure/compare-miss silently drops back
  // to "proceed", diverging from detect (which reused already-validated facts).
  // Fail closed instead: while the in-flight evidence stands, wait for it to
  // resolve rather than stop. If it never lands, a --watch-status refresh
  // (which skips this branch) re-resolves to the clean fallback, so this never
  // dead-ends the loop.
  const reviewRequestInFlight = snapshot.copilotReviewRequestStatus === "requested"
    || snapshot.copilotReviewRequestStatus === "already-requested";
  if (!internalOnlySkipCopilot
      && options.watchStatus === undefined
      && interpretation.state === STATE.ROUND_CAP_CLEAN_FALLBACK
      && reviewRequestInFlight) {
    interpretation = {
      ...interpretation,
      state: STATE.WAITING_FOR_COPILOT_REVIEW,
      nextAction: NEXT_ACTIONS[STATE.WAITING_FOR_COPILOT_REVIEW],
      allowedTransitions: [...(TRANSITIONS[STATE.WAITING_FOR_COPILOT_REVIEW] || [])],
      roundCapCleanEligible: false,
      roundCapReopenEligible: false,
    };
  }

  // Round-cap escape hatch: the interpreter resolves
  // ROUND_CAP_CLEAN_FALLBACK (stop, no re-request) at the cap. But when a
  // SIGNIFICANT post-convergence change (new product/test-logic since the last
  // Copilot review — not doc/comment-only) has landed, a new Copilot cycle is
  // owed. Reopen it here via the SAME shared detector detect-pr-gate-coordination-state
  // uses, so the two agree: both offer a re-request iff (cap reached AND
  // significant post-convergence change). A doc-only change stays at the clean
  // fallback (stop), unchanged.
  let reopenedCapCycle = false;
  let reopenFacts = null;
  // The draft-gate reset runs for readbacks (--watch-status) too, so a readback never
  // reports the terminal cap fallback where the requester would reset below the cap.
  if (!internalOnlySkipCopilot
      && interpretation.roundCapReopenEligible === true) {
    reopenFacts = await fetchReopenCycleFacts(options, { env, ghCommand, runChild });
    // A draft-gate reset below the cap changes cap routing itself, not only the carry:
    // apply the adjusted count to the snapshot and reinterpret, so a request below the cap
    // never depends on change significance.
    if (!requireCopilotConvergenceAtLatestHead) {
      const adjustedCount = await resolveDraftGateAdjustedRoundCount(options, reopenFacts, snapshot.copilotReviewRoundCount, refinementConfig.maxCopilotRounds, { env, ghCommand, runChild });
      if (adjustedCount !== snapshot.copilotReviewRoundCount) {
        snapshot = { ...snapshot, copilotReviewRoundCount: adjustedCount };
        interpretation = interpretLoopState(snapshot, refinementConfig);
        await applyInternalOnlyDetection();
      }
    }
  }
  if (!internalOnlySkipCopilot
      && options.watchStatus === undefined
      && interpretation.roundCapReopenEligible === true) {
    const currentHeadSha = typeof reopenFacts?.headRefOid === "string" ? reopenFacts.headRefOid.trim() : null;
    const carryRoundCount = snapshot.copilotReviewRoundCount;
    // Converged-once mode: a converged latest review stands for this head, so
    // no post-convergence change reopens the cycle (the shared predicate the
    // request tool and the gate coordination detector use).
    const convergedOnce = !requireCopilotConvergenceAtLatestHead && (await resolveCarriedConvergence(
      {
        repo: options.repo,
        pr: options.pr,
        currentHeadSha,
        prData: { reviews: reopenFacts?.reviews },
        copilotReviewRequestStatus: snapshot.copilotReviewRequestStatus ?? "none",
        unresolvedThreadCount: snapshot.unresolvedThreadCount,
        requireCopilotConvergenceAtLatestHead,
        rules: resolveClassifyRules(config.config),
        copilotReviewRoundCount: carryRoundCount,
        effectiveCap: refinementConfig.maxCopilotRounds,
      },
      { env, ghCommand, runChild },
    )).carried;
    const significant = !convergedOnce && await detectPostConvergenceSignificantChange(
      {
        repo: options.repo,
        pr: options.pr,
        currentHeadSha,
        reviews: reopenFacts?.reviews,
        changedFiles: reopenFacts?.files,
        roundCapReached: true,
        regularCopilotRounds: (snapshot.copilotReviewRoundCount ?? 0) > 0,
        rules: resolveClassifyRules(config.config),
      },
      { env, ghCommand, runChild },
    );
    if (significant) {
      reopenedCapCycle = true;
      interpretation = reopenRoundCapCycle(interpretation);
    }
  }

  // Readback (--watch-status) never calls the requester, so resolve the same
  // carry decision it would make; otherwise the readback advises a re-request
  // the requester refuses as suppressed_post_convergence.
  let carriedConvergence;
  let carryUnverified;
  if (!internalOnlySkipCopilot
      && options.watchStatus !== undefined
      && interpretation.state === STATE.READY_TO_REREQUEST_REVIEW) {
    const facts = await fetchReopenCycleFacts(options, { env, ghCommand, runChild });
    if (facts === null) {
      // Keep the state, but mark the projection unverified against the requester.
      carryUnverified = "carry facts unavailable";
    } else {
      const carryFacts = {
        repo: options.repo,
        pr: options.pr,
        currentHeadSha: typeof facts.headRefOid === "string" ? facts.headRefOid.trim() : null,
        prData: { reviews: facts.reviews },
        copilotReviewRequestStatus: snapshot.copilotReviewRequestStatus ?? "none",
        unresolvedThreadCount: snapshot.unresolvedThreadCount,
        requireCopilotConvergenceAtLatestHead,
        rules: resolveClassifyRules(config.config),
        copilotReviewRoundCount: requireCopilotConvergenceAtLatestHead
          ? snapshot.copilotReviewRoundCount
          : await resolveDraftGateAdjustedRoundCount(options, facts, snapshot.copilotReviewRoundCount, refinementConfig.maxCopilotRounds, { env, ghCommand, runChild }),
        effectiveCap: refinementConfig.maxCopilotRounds,
      };
      const runtime = { env, ghCommand, runChild };
      const markerCarry = await resolvePostConvergenceReviewSuppressed(carryFacts, runtime);
      const carried = markerCarry.carried ? markerCarry : await resolveCarriedConvergence(carryFacts, runtime);
      if (carried.carried) {
        const { source, sourceReviewId, sourceHeadSha, reason, bodyDisposition } = carried;
        carriedConvergence = { source, sourceReviewId, sourceHeadSha, reason, bodyDisposition };
        interpretation = toPostConvergenceSuppressed(interpretation);
      }
    }
  }

  let reviewRequestStatus;
  let fixerDispositionWarning;
  const shouldRequestReview = !internalOnlySkipCopilot && options.watchStatus === undefined
    && (interpretation.state === STATE.PR_READY_NO_FEEDBACK
    || interpretation.state === STATE.READY_TO_REREQUEST_REVIEW
    && interpretation.autoRerequestEligible);
  if (shouldRequestReview) {
    const requestResult = await performReview(
      {
        repo: options.repo,
        pr: options.pr,
        sameHeadCleanConverged: interpretation.sameHeadCleanConverged,
        // A reopened cap cycle was decided via the shared significant-change
        // detector; tell the requester to honor it. performCopilotReviewRequest
        // still refuses unless the head actually advanced past the last review
        // (its hasNewCommits guard), so this cannot force an over-cap same-head request.
        forceRerequestReview: reopenedCapCycle,
        // Thread the light-dispatch signal so the requester enforces the same
        // composed round cap this handoff resolved — the enforcement
        // backstop must never permit rounds the interpreter already forbids.
        lightweight: options.lightweight,
      },
      // Thread runHandoff's already-resolved repoRoot into the review sub-call so
      // its round-cap resolves from the same config source. No-op
      // from the repo root (resolvedRepoRoot === resolveRepoRoot(process.cwd()));
      // more correct from a subdir.
      { env, ghCommand, runChild, repoRoot: resolvedRepoRoot },
    );
    reviewRequestStatus = requestResult.status;
    // ADR 0155: advisory only; carry it into the output, never route on it.
    fixerDispositionWarning = requestResult.fixerDispositionWarning;
    snapshot = applyConfirmedReviewRequest(snapshot, reviewRequestStatus);
    interpretation = interpretLoopState(snapshot, refinementConfig);
    // The re-interpretation re-hits the round cap (rounds still >= max) and would
    // flip a reopened cycle back to ROUND_CAP_CLEAN_FALLBACK. A confirmed request
    // for a significant new change is a genuine new wait cycle, so map it to the
    // honest WAITING_FOR_COPILOT_REVIEW state (what a below-cap re-request yields).
    if (reopenedCapCycle
        && (reviewRequestStatus === "requested" || reviewRequestStatus === "already-requested")) {
      interpretation = {
        ...interpretation,
        state: STATE.WAITING_FOR_COPILOT_REVIEW,
        nextAction: NEXT_ACTIONS[STATE.WAITING_FOR_COPILOT_REVIEW],
        allowedTransitions: [...(TRANSITIONS[STATE.WAITING_FOR_COPILOT_REVIEW] || [])],
        roundCapCleanEligible: false,
      };
    }
    // A post-convergence suppression means the converged review stands for this
    // head. Below the cap the re-interpretation still reads READY_TO_REREQUEST_REVIEW,
    // so route it to the same converged/proceed disposition as the clean
    // round-cap fallback: stop, terminal, next boundary pre_approval_gate.
    if ((reviewRequestStatus === "suppressed_post_convergence"
        || reviewRequestStatus === "suppressed_post_convergence_docs_only")
        && interpretation.state === STATE.READY_TO_REREQUEST_REVIEW) {
      interpretation = toPostConvergenceSuppressed(interpretation);
    }
  }
  let interpretationSummary = summarizeLoopInterpretation(interpretation, refinementConfig);
  const effectiveReviewRequestStatus = reviewRequestStatus
    ?? (snapshot.copilotReviewRequestStatus === "requested" || snapshot.copilotReviewRequestStatus === "already-requested"
      ? snapshot.copilotReviewRequestStatus
      : undefined);
  let action;
  if (reviewRequestStatus === "requested" || reviewRequestStatus === "already-requested") {
    action = "watch";
  } else if (WATCH_STATES.has(interpretation.state)) {
    action = "watch";
  } else if (FIX_STATES.has(interpretation.state)) {
    action = "fix";
  } else {
    action = "stop";
  }
  // Fail-closed backstop (#deadlock): a CONFLICTING/DIRTY head can never route to
  // a CI/review wait — GitHub cannot dispatch CI there. The pickup preflight
  // above integrates or blocks a conflicted branch first, so this guards the
  // watch decision itself as defense-in-depth.
  if (action === "watch" && isConflictingMergeState(snapshot)) {
    const conflictBase = snapshot.baseRefName ?? "main";
    action = "stop";
    interpretation = {
      ...interpretation,
      state: STATE.BLOCKED_NEEDS_USER_DECISION,
      nextAction: `PR #${options.pr} is CONFLICTING/DIRTY against ${conflictBase}; GitHub cannot dispatch CI on a conflicted branch, so no CI-wait is entered (FACADE-NEVER-CI-WAIT-WHILE-DIRTY). Integrate origin/${conflictBase} first (resolve-pr-conflicts.mjs), push, and re-gate at the new head (FACADE-PICKUP-INTEGRATE-BASE-FIRST).`,
      allowedTransitions: [],
    };
    // Re-derive the summary from the blocked interpretation so terminal /
    // loopDisposition reflect the stop (BLOCKED is terminal); the terminal
    // release path below then frees the async-runner claim.
    interpretationSummary = summarizeLoopInterpretation(interpretation, refinementConfig);
  }
  const result = {
    ok: true,
    action,
    state: interpretation.state,
    allowedTransitions: interpretation.allowedTransitions,
    nextAction: interpretation.nextAction,
    autoRerequestEligible: interpretation.autoRerequestEligible,
    sameHeadCleanConverged: interpretation.sameHeadCleanConverged,
    roundCapCleanEligible: interpretation.roundCapCleanEligible ?? false,
    loopDisposition: interpretationSummary.loopDisposition,
    terminal: interpretationSummary.terminal,
    snapshot,
    internalOnlySkipCopilot: internalOnlySkipCopilot || undefined,
  };
  if (runnerOwnership.status !== "skipped_no_async_run_id") {
    result.runnerOwnership = runnerOwnership;
  }
  if (effectiveReviewRequestStatus !== undefined) {
    result.reviewRequestStatus = effectiveReviewRequestStatus;
  }
  if (fixerDispositionWarning !== undefined) {
    result.fixerDispositionWarning = fixerDispositionWarning;
  }
  if (options.watchStatus !== undefined) {
    result.watchStatus = options.watchStatus;
  }
  if (action === "watch") {
    result.watchTimeoutPolicy = EXTERNAL_HEALTHY_WAIT_TIMEOUT_POLICY;
    result.watchArgs = {
      repo: options.repo,
      pr: options.pr,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      timeoutMs: enforceExternalHealthyWaitTimeout({
        timeoutMs: COPILOT_REVIEW_WAIT_TIMEOUT_MS,
        contextLabel: "Copilot review wait",
      }),
    };
  }
  // The request tool reports a richer status enum than the shared loop contract
  // (round_cap_reached, suppressed_*, no_changes_since_last_review, ...). Collapse
  // any such non-shared outcome to the canonical snapshot enum before it enters
  // requestWatchContract.requestStatus, so a suppression/cap diagnostic never
  // leaks into that shared field. The diagnostic itself is preserved on the
  // top-level reviewRequestStatus (open field) and, for the docs-only case, on
  // suppressedPostConvergenceDocsOnly below.
  const normalizedRequestStatus = toSharedRequestStatus(
    effectiveReviewRequestStatus
    ?? (snapshot.copilotReviewRequestStatus === "unavailable"
      || snapshot.copilotReviewRequestStatus === "failed"
      ? snapshot.copilotReviewRequestStatus
      : "none"),
  );
  // Post-convergence docs-only suppression is a refinement of the round-cap
  // "converged / proceed" disposition (NOT a Copilot-wait). The request status
  // has already been collapsed to "none" for the shared contract, so surface the
  // diagnostic explicitly: callers proceed to the gate exactly as they would on a
  // clean round-cap fallback — never enter a wait seam on it.
  if (reviewRequestStatus === "suppressed_post_convergence_docs_only") {
    result.suppressedPostConvergenceDocsOnly = true;
  }
  if (reviewRequestStatus === "suppressed_post_convergence") {
    result.suppressedPostConvergence = true;
  }
  if (carriedConvergence) {
    result.carriedConvergence = carriedConvergence;
  }
  if (carryUnverified) {
    result.carryUnverified = carryUnverified;
  }
  result.requestWatchContract = summarizeRequestWatchContract({
    interpretation,
    action,
    requestStatus: normalizedRequestStatus,
    watchArgs: result.watchArgs,
  });
  Object.assign(result, skippedUntrustedField(humanCommentCheck));
  if (result.terminal === true) {
    const runnerRelease = await releaseAsyncRunnerOwnership({
      repo: options.repo,
      pr: options.pr,
      env,
      cwd: resolvedRepoRoot,
    });
    result.runnerRelease = runnerRelease;
  }
  return result;
}
export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    env = process.env,
    ghCommand = "gh",
  } = {},
) {
  const options = parseHandoffCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return;
  }
  const result = await runHandoff(options, { env, ghCommand });
  return emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, stdout });
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseHandoffCliArgs(process.argv.slice(2)).help);
  runCli().then((code) => {
    if (typeof code === "number") {
      process.exitCode = code;
    }
  }).catch((error) => {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  });
}
