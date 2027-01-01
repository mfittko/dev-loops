# 4819. The body-only rerun reads the operator decisions

## Status

Accepted, 2026-12-31 ([issue 4819](https://github.com/mfittko/dev-loops/issues/4819)).

Amends the body-only rerun of [ADR 0271](./0271-body-only-cap-round-exit.md). The unit choice of [ADR 3938](./3938-body-only-rerun-covers-body-item-angles.md) stays.

## Context

The rerun decision read the findings ledger only. One code act item that the operator deferred or rejected made the list mixed, so the rerun did not start. The verdict poster and gate coordination read the decision and left the PR-body item open. A pull request at its `pre_approval_gate` cap had no exit. After a body-only rerun, gate coordination, the poster and the fixer order emitter also counted different rounds.

## Decision

1. The context builder, the fan-out emitter and gate coordination pass the deferred and rejected fingerprints of the operator focus file to the rerun condition. From a mixed list the condition leaves out those items. Every remaining item must be a PR-body item, at least one must remain and the PR body must have changed.
2. An item with `pendingHumanDecision` stays in the list and stops the rerun of a mixed list. A left-out item that is fail-open, `high` or of unknown severity stops the rerun, because the cap blockers would block it after the rerun.
3. The emitter stamps `bodyOnlyRerun: true` into the emit plan, and the ledger writer copies it into the findings log. A stamped log with an earlier log of its head is no cap round. A log without the stamp keeps the ledger-only rule. The count never reads the focus file, so a later decision cannot change the count of a round that already ran.

## Consequences

The pull request reaches its rerun without a waived item that is already fixed. An older reader ignores the stamp. An unstamped rerun of a mixed round counts as a round, which is the stricter result.
