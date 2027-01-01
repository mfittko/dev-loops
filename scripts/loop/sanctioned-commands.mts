/**
 * Canonical sanctioned operation → wrapper command map.
 *
 * SINGLE SOURCE OF TRUTH for "which wrapper does a dev-loop subagent use for
 * which GitHub/loop operation". Previously this knowledge was re-derived per
 * handoff and scattered across SKILL.md / copilot-loop-operations.md /
 * pr-lifecycle-contract.md, so subagents burned cycles rediscovering e.g.
 * `gh pr ready` → scripts/github/ready-for-review.mjs.
 *
 * This lives in the CONSUMER layer (scripts/), NOT in @dev-loops/core, because
 * the values are THIS repo's `scripts/...` wrapper paths. Core stays
 * consumer-agnostic: it defines the envelope SHAPE and carries whatever
 * `sanctionedCommands` object the consumer supplies. The
 * `loop build-envelope` CLI injects this map into every emitted envelope so a
 * spawned subagent receives it verbatim by DEFAULT, regardless of who wrote
 * the handoff.
 *
 * Wrapper paths are repo-root-relative. A contract test
 * (test/contracts/sanctioned-commands-exist.test.mjs) asserts every mapped
 * wrapper exists on disk and fails closed if one is renamed/removed.
 */

import { RAW_GH_WRAPPERS } from "@dev-loops/core/loop/bash-gate-decisions";

export const SANCTIONED_COMMANDS = Object.freeze({
  // Raw `gh` forms the Bash gate denies (RAW-GH-WRAPPER-ONLY); the same rows the hook reads.
  rawGh: RAW_GH_WRAPPERS,

  // Read-only lookups. Each value is the sanctioned wrapper; several also
  // accept `loop info` as an equivalent aggregate read (noted in the doc).
  reads: Object.freeze({
    "pr-facts": "scripts/github/view-pr.mjs",
    "ci-status": "scripts/github/probe-ci-status.mjs",
    "ci-wait": "scripts/github/wait-pr-checks.mjs",
    "ci-logs": "scripts/github/fetch-ci-logs.mjs",
    "issue-list": "scripts/github/list-issues.mjs",
    "issue-facts": "scripts/github/view-issue.mjs",
    "copilot-review-state": "scripts/github/probe-copilot-review.mjs",
    "review-threads": "scripts/github/list-review-threads.mjs",
    "gate-coordination": "scripts/loop/detect-pr-gate-coordination-state.mjs",
    "agent-stall": "scripts/loop/detect-agent-stall.mjs",
    "size-budget": "scripts/loop/check-size-budget.mjs",
    "generic-read": "scripts/github/gh-read.mjs",
    // Its only write is the pull receipt (delivery evidence), so a read-only
    // worker role pulls through it without an unrestricted shell (ADR 0106).
    "work-order-pull": "scripts/github/pull-work-order.mjs",
  }),

  // Metadata edits.
  edits: Object.freeze({
    "pr-body-title-assignee-milestone": "scripts/github/edit-pr.mjs",
    "issue-body-title-assignee-milestone": "scripts/github/edit-issue.mjs",
    "issue-comment": "scripts/github/comment-issue.mjs",
    "issue-comment-edit": "scripts/github/edit-comment.mjs",
  }),

  // Lifecycle mutations a subagent MAY perform (state transitions on the PR /
  // review). Board status transitions are deliberately NOT here — they are
  // orchestratorOwned (see below): in the current batch model the orchestrator
  // owns board moves, and `loop startup` makes the In-Progress move, so there is
  // no standalone subagent-sanctioned board-sync op.
  lifecycle: Object.freeze({
    "ready-for-review": "scripts/github/ready-for-review.mjs",
    "convert-to-draft": "scripts/github/convert-to-draft.mjs",
    "restore-ready": "scripts/github/restore-ready.mjs",
    "pr-create": "scripts/github/create-pr.mjs",
    "pre-pr-review-record": "scripts/loop/record-pre-pr-review.mjs",
    "copilot-request": "scripts/github/request-copilot-review.mjs",
    "reply-resolve-thread": "scripts/github/reply-resolve-review-thread.mjs",
    "reply-resolve-threads": "scripts/github/reply-resolve-review-threads.mjs",
    "unresolve-thread": "scripts/github/unresolve-review-thread.mjs",
    "gate-verdict-comment": "scripts/github/upsert-checkpoint-verdict.mjs",
    "gate-findings-log-quarantine": "scripts/github/quarantine-gate-findings-log.mjs",
    "rerun-failed-ci": "scripts/github/rerun-failed-ci.mjs",
  }),

  // Never allowed for any operation above — the sanctioned wrapper is mandatory.
  forbidden: Object.freeze([
    "gh pr checks",
    "gh pr edit",
    "gh pr ready --undo",
    "node -e",
    "node --input-type=module -e",
    "node -p",
    "python -c",
    "python3 -c",
    "tailing subagent transcripts",
    "sleep-poll loops",
  ]),

  // Orchestrator-owned: a spawned dev-loop subagent must NEVER do these. Board
  // status transitions live here (not in `lifecycle`) — the orchestrator owns
  // move-queue-item/sync-item-status in the current batch model. Merge is
  // orchestrator-owned too, and the orchestrator performs it through the
  // sanctioned wrapper (scripts/github/merge-pr.mjs --human-approved-by <login>);
  // raw `gh pr merge` is forbidden (RAW-GH-PR-MERGE-BYPASS in anti-patterns.md).
  orchestratorOwned: Object.freeze([
    "pr merge via scripts/github/merge-pr.mjs --human-approved-by <login> (raw gh pr merge forbidden; the wrapper refuses a subagent merge run with `merge_owner_required`, and a subagent never runs `--check`)",
    "board status transitions (move-queue-item / sync-item-status.mjs; current batch model)",
    "board-item removal via scripts/projects/remove-queue-item.mjs (undo of a wrong queue add only; raw deleteProjectV2Item forbidden)",
    "issue creation via scripts/github/create-issue.mjs (the dev-loop child emits prio-routed findings; the orchestrator files/routes them; #2173 tracks the deterministic child-origin enforcement check)",
    "PR close or reopen via scripts/github/close-pr.mjs (guarded close comment; --reopen undoes a wrong close only, never a retrigger of CI or gate-evidence; raw gh pr close forbidden)",
    "milestone create or edit via scripts/github/milestone.mjs (main agent only; raw gh api milestone writes forbidden)",
    "human reviewer request via gate offer-human-handoff --request-review <login> --repo <owner/name> --pr <n> (run by the orchestrator after operator confirmation; a subagent hands back the login; a raw requested_reviewers write is denied for every login)",
  ]),
});

// The wrapper-path-bearing groups are the object-valued groups (reads/edits/
// lifecycle); `forbidden`/`orchestratorOwned` are string arrays and `rawGh` is an
// array of row objects, not path maps.
const PATH_GROUP_KEYS = Object.freeze(
  Object.keys(SANCTIONED_COMMANDS).filter(
    // cast: `k` comes from Object.keys of the same map.
    (k) => !Array.isArray(SANCTIONED_COMMANDS[k as keyof typeof SANCTIONED_COMMANDS]),
  ),
);

/**
 * EVERY value named across the path-bearing groups — with NO shape filtering,
 * so a malformed/typo'd entry is RETURNED (and then fails the contract test's
 * shape+existence assertions) rather than being silently skipped. Auto-includes
 * any future path-bearing group. This is what keeps the map from drifting off
 * disk. For a well-formed map every element is a repo-root-relative
 * `scripts/*.mjs` string; the no-filtering contract means a malformed map can
 * yield a non-string here, which the contract test is designed to catch.
 * @returns {unknown[]} wrapper-path values (strings for a well-formed map)
 */
export function listSanctionedWrapperPaths() {
  const out: unknown[] = SANCTIONED_COMMANDS.rawGh.map((row: { wrapper: string }) => row.wrapper);
  for (const key of PATH_GROUP_KEYS) {
    // cast: PATH_GROUP_KEYS holds keys of the map only.
    for (const value of Object.values(SANCTIONED_COMMANDS[key as keyof typeof SANCTIONED_COMMANDS])) {
      out.push(value);
    }
  }
  return out;
}
