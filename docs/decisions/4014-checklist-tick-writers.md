# 4014. Only verified checklist writers can add ticks

## Status

Accepted, 2026-12-13 ([issue 3785](https://github.com/mfittko/dev-loops/issues/3785)).

Amends [ADR 3785](./3785-pr-checklists-from-the-issue-matrix.md) for who can tick checklist rows.

Amended by [ADR 3948](./3948-inline-ledger-verified-items-tick.md): the poster also ticks the `verifiedItems` of an admissible inline ledger.

## Context

An ordinary PR body edit could mark a row complete without verifying it.

## Decision

`edit-pr` refuses new Acceptance criteria and Definition of done ticks. `applyTick` authorizes writes made by the `pre_approval_gate` verdict poster and the manual tick command through a runtime-only argument. The verdict poster keeps the write order of [ADR 0230](./0230-poster-ticks-after-refusal-checks.md). Reviewers and judges prescribe the missing work for an unsatisfied checked row, and gate steps leave existing ticks in place.

## Rejected alternatives

- Documenting the one tick rule without enforcing it. Other body writers could still tick rows.
- Removing the manual tick command. Lightweight PRs and inline review rounds need it.

## Consequences

Body editors must leave new rows unchecked and use the verification path to mark them complete.
