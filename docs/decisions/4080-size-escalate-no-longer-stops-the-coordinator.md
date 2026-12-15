# 4080. A size-budget escalate no longer stops the dev-loop coordinator

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r27).

Amends [ADR 0123](./0123-adr-tripwire-early-surface.md): after the ready flip a size-budget `escalate` is advisory, as it already is in a draft round.

## Context

`DEV-LOOP-RUNNER-STOP-CONDITIONS` stopped the coordinator on a size-budget `escalate` or `block` after the ready flip. The stop added a hand-back for an outcome that `merge-pr` already enforces. A size `escalate` or `block` makes the merge class `escalated`, and `size_budget_human_approval` refuses the merge without a fresh head-pinned human approval (the approve-merge marker or a current-head APPROVED review).

Observed in the v1.1.0 combined retro of issue 3753: L392 (PR 3989 collected three size approvals against a target of one) and L185. Estimate, not measured: most escalate stops asked the operator for the same approval that the merge step asks for again.

## Decision

1. The coordinator reports a size-budget `escalate` in its hand-back and continues, in a draft round and after the ready flip.
2. A size-budget `block` still stops the coordinator at the ready boundary.
3. `merge-pr` still refuses an escalated merge without the head-pinned size approval. No merge code changes.

Protections that remain: the merge-time `size_budget_human_approval` precondition, the `block` stop, the verdict `size_budget` blocked-by cause and the review-dispatch size floors.

## Rejected alternatives

- Add an advisory field for the escalate hand-back. `merge-pr` already enforces the approval and the `sizeBudget` line already reports the outcome.

## Consequences

An escalated PR reaches the merge step without an earlier operator stop. The operator approval happens once, at merge.

Rollback: `git revert` of the slice PR. Trigger: a v1.2.0 combined-retro finding that an oversized PR merged without approval or that recovery cost rose.
