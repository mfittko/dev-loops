# 4579. The orchestrator raises the size forecast once per PR under a rule

## Status

Accepted, 2026-12-26 ([issue 4579](https://github.com/mfittko/dev-loops/issues/4579)); operator decision by the question dialog on 2026-12-26.

Amends [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md) (as amended by [ADR 4211](./4211-closure-round-at-an-unchanged-head-is-a-full-round.md), [ADR 4213](./4213-operator-round-grant-past-the-cap.md) and [ADR 4202](./4202-a-posted-clean-verdict-makes-a-closed-round-clean.md)) in its point 6.

## Context

The growth brake stops a lane above twice the forecast wloc. Under ADR 3793 point 6 only the operator could accept the growth. In one consumer repo on one day, four lanes stopped this way. Each time the growth was tests or fixes that a review had asked for, the size budget passed, and the operator raised the forecast without discussion.

## Decision

The orchestrator raises the forecast line itself, once per PR, when the conditions of the forecast raise rule in `GATE-EXEC-CAP-BRAKES` ([Gate Review Sub-Loop Contract](../../skills/docs/gate-review-sub-loop-contract.md)) hold. Every other growth stop goes to the operator. The lane still stops and hands back. The next gate round's `holistic` reviewer checks the recorded reason.

A rule was chosen over a classifier. A script cannot decide whether an acceptance criterion needs a file, so a growth split would still rest on the orchestrator's judgment and would add a schema, a validator and tests.

Condition 4 compares act item counts of two full rounds. This does not bring back the brake that [ADR 0327](./0327-delete-the-non-convergence-brake.md) deleted. That brake stopped lanes on act item counts. Here the count stops no lane. It can only send an already stopped lane to the operator, which is what happened before this record.

Rejected alternatives: a brake that counts code only (test growth would have no limit and every remaining stop would still go to the operator); a higher growth factor (it also hides growth without a reason); a raise record in an issue comment (the reviewer's evidence file holds the issue body and no comments); a new review step or angle (`holistic` already reads the issue and the diff).

## Consequences

No script checks the conditions, and the brake, the factor, the size budget limits and the persisted state stay as they are. A repository that overrides or disables the `holistic` angle gets no check of the raise. The brake reads the largest forecast line of the issue, so a raise for one slice also raises the limit for later slices. Revert: revert the PR. A raised forecast line stays valid.
