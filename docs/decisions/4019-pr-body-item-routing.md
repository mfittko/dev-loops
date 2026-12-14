# 4019. Route PR body findings by remedy

## Status

Accepted, 2026-12-14 ([issue 3785](https://github.com/mfittko/dev-loops/issues/3785)).

Amends [ADR 3785](./3785-pr-checklists-from-the-issue-matrix.md) and [ADR 3850](./3850-coordinator-owns-pr-body-act-items.md) for PR body findings and the classification used by the body-only exits of [ADR 0271](./0271-body-only-cap-round-exit.md) and [ADR 0332](./0332-body-only-exit-at-any-draft-round.md).

## Context

A code finding can lack a file. Treating every such finding as a PR body edit lets a draft gate declare convergence while code work remains.

## Decision

Only items with `remedyKind: "pr_body"` qualify for the PR body route. Review threads and operator focus items stay with the fixer. On both draft gate and CI failure routes, the coordinator applies the printed `prBodyItems` through `edit-pr.mjs`. When an operator focus decision other than `defer` or `reject:` binds a PR body item's fingerprint, the coordinator follows that decision in place of its `authorizedRemediation`.

## Rejected alternatives

- Inferring the remedy from a missing file would lose code findings.
- Leaving all CI failure work to the fixer would skip coordinator-owned edits.

## Consequences

Fileless findings outside the PR body route reach the fixer and prevent a body-only verdict.
