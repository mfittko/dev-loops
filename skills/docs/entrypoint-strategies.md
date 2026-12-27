# Entrypoint strategies

State vocabulary, first actions and required reads by strategy.

## Copilot PR follow-up

State vocabulary: `waiting_for_initial_copilot_implementation`, `waiting_for_copilot_review`, `linked_pr_ready_for_followup`, `blocked_needs_user_decision`

Next-action sentence: "Load PR state from `detect-copilot-loop-state.mjs`, resolve gate coordination, then execute the appropriate follow-up action (fix, review, wait, or escalate)."

Helpers to run first:
1. `node <dev-loops-package-root>/cli/index.mjs loop loop-state --repo <owner/name> --pr <N>` — resolve loop state
2. `node <dev-loops-package-root>/cli/index.mjs loop gate-coordination --repo <owner/name> --pr <N>` — resolve gate state
3. `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict` — post/update gate comments

Required reading:
- [Public Dev Loop Contract](public-dev-loop-contract.md)
- [Copilot Loop Operations](copilot-loop-operations.md)
- [Confirmation rules](confirmation-rules.md)
- [Stop conditions](stop-conditions.md)
- [Validation policy](validation-policy.md)

## External PR follow-up

State vocabulary: Same as Copilot PR follow-up but with external-human ownership.

Next-action sentence: "Load PR state, check for external review cycles, then route to reviewer/fixer or maintenance workflow."

Helpers to run first: Same as [Copilot PR follow-up](#copilot-pr-follow-up).

Required reading: Same as [Copilot PR follow-up](#copilot-pr-follow-up).

## Final approval

State vocabulary: `approval_ready`, `merge_ready`, `waiting_for_merge_authorization`

Next-action sentence: "Verify pre_approval_gate evidence, confirm the CI precondition in [item 2 of Merge Preconditions](merge-preconditions.md#required-before-merge) + resolved threads, then request explicit merge authorization."

Helpers to run first:
1. `node <dev-loops-package-root>/cli/index.mjs gate detect-evidence --repo <owner/name> --pr <N>` — verify gate evidence
2. `node <dev-loops-package-root>/cli/index.mjs gate upsert-verdict` — post pre_approval_gate

Required reading:
- [Public Dev Loop Contract](public-dev-loop-contract.md)
- [Final Approval SKILL](../final-approval/SKILL.md)
- [Merge preconditions](merge-preconditions.md)
- [Confirmation rules](confirmation-rules.md)

## Issue intake

State vocabulary: `waiting_for_initial_copilot_implementation`, `needs_refinement`, `ready_needs_assignment_confirmation`, `ready_assign_now`, `assigned_to_copilot`

Next-action sentence: "Resolve issue readiness, handle assignment seam, then bootstrap PR creation or wait for Copilot implementation."

Helpers to run first:
1. `node <dev-loops-package-root>/cli/index.mjs loop linked-issue-pr --repo <owner/name> --issue <N>` — resolve issue↔PR linkage
2. `node <dev-loops-package-root>/cli/index.mjs loop startup` — resolve routing

Required reading:
- [Public Dev Loop Contract](public-dev-loop-contract.md)
- [Issue Intake Procedure](issue-intake-procedure.md)
- [Confirmation rules](confirmation-rules.md)
- [Stop conditions](stop-conditions.md)

## Local implementation

State vocabulary: `local_branch`, `local_phase`, `in_progress`, `review`, `merge_ready`

Next-action sentence: "Fan-out refinement (unless light-mode), implement phase, validate, then create PR or continue to next phase."

Helpers to run first:
1. `node <dev-loops-package-root>/cli/index.mjs loop startup` — resolve routing
2. `node <dev-loops-package-root>/scripts/loop/pre-commit-branch-guard.mjs --expected-branch <name> [--require-worktree] [--block-main-checkout]` — verify isolation (no CLI route; use script path)

Required reading:
- [Public Dev Loop Contract](public-dev-loop-contract.md)
- [Local Implementation SKILL](../local-implementation/SKILL.md)
- [Anti-patterns](anti-patterns.md)
- [Structural quality](structural-quality.md)
- [Validation policy](validation-policy.md)

## Tracker-first

**Decision: won't-do.** There is no `tracker_first` route in `resolve-dev-loop-startup.mjs`, and none is planned. Tracker-backed work is an **input-source** of `local_implementation`; see [Tracker-backed local implementation input-source contract](public-dev-loop-contract.md#tracker-backed-local-implementation-input-source-contract) and the [Local Implementation SKILL](../local-implementation/SKILL.md#tracker-backed-local-implementation).

**Standalone tooling (not routed by `dev-loop`):** the detectors of [Tracker-First Loop State](tracker-first-loop-state.md) (`detect-tracker-first-loop-state.mjs`, `detect-tracker-pr-state.mjs`) are directly-invoked tools. `resolve-dev-loop-startup.mjs` never dispatches to them, and `loop loop-state` maps to the Copilot loop detector.

## Wait / watch

State vocabulary: `waiting`, `waiting_for_initial_copilot_implementation`, `waiting_for_copilot_review`

Next-action sentence: "Enter healthy-watch mode with configured timeout; escalate only on genuine blocked/authorization/reconcile states."

Helpers to run first:
1. `node <dev-loops-package-root>/cli/index.mjs loop watch-initial --repo <owner/name> --issue <N>` — bootstrap watcher
2. `node <dev-loops-package-root>/cli/index.mjs loop watch-cycle --repo <owner/name> --pr <N>` — cycle watcher

Required reading:
- [Public Dev Loop Contract](public-dev-loop-contract.md)
- [Wait / Watch Procedure](wait-watch-procedure.md)
