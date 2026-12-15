# 4121. Any actor except a read-only role may unresolve a review thread

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r46).

Amends [0231](0231-sanctioned-unresolve-and-cap-round-thread-route.md) and [0245](0245-one-shared-bash-gate-deny-decision.md) (the record is numbered by its PR, because issue 3906 already owns a record): the Claude Code Bash hook no longer denies `scripts/github/unresolve-review-thread.mjs` to a subagent.

## Context

[ADR 0231](0231-sanctioned-unresolve-and-cap-round-thread-route.md) made the Claude Code Bash hook allow `scripts/github/unresolve-review-thread.mjs` for the main agent and the dev-loop coordinator only. The hook denied every other agent type with an escalate stop. A subagent that found a wrongly resolved thread handed back and waited for the owner to run the script.

Reopening a resolved thread only makes a merge stricter: an unresolved thread blocks the merge until someone answers it. The wrapper keeps its own refusals (`thread_not_resolved`, `thread_not_on_pr`, `pr_closed_or_merged`, `thread_author_not_reviewer`). A raw `unresolveReviewThread` mutation stays denied for every caller.

Observed: the retro records hold no count of this denial. Cost is unknown, not zero. Estimate, not measured: one escalate hand-back per occurrence.

Operator decision 2026-12-15: the orchestrator approved slice r46 under the operator's delegation (issue 3906).

## Decision

1. The Bash gate no longer denies the unresolve script by role. `decideUnresolveOwnerDeny`, `isUnresolveInvocation` and the stop class for that deny are deleted, together with the Claude seam call and its re-export.
2. Read-only roles keep their boundary. A judge unresolve stays denied on Claude Code through `JUDGE_READ_BOUNDARY`. On Pi, `BASH_RESTRICTED_ROLES` denies the judge, the review role and an unresolved role.
3. The ownership sentence in `skills/copilot-pr-followup/SKILL.md` stays as guidance: the orchestrator or the dev-loop coordinator owns the reopen.
4. The raw `unresolveReviewThread` mutation stays denied through `COPILOT-FOLLOWUP-REPLY-RESOLVE-HELPER`.

## Rejected alternatives

- Add more roles to the allowlist. The action only makes a merge stricter, so a per-role list protects nothing.

## Consequences

A subagent reopens a thread in its own turn. The Pi harness never enforced the role check, so Pi behavior is unchanged.

Revert: `git revert` of the slice PR. The trigger is a v1.2.0 combined-retro finding that a subagent reopened a thread it should have left resolved, or that recovery cost rose.
