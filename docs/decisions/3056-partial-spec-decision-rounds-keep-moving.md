# 3056. A round with decidable act clusters keeps moving while a human spec decision is open

## Status

Accepted, 2026-12-24 ([issue 3056](https://github.com/mfittko/dev-loops/issues/3056)).

Amends [ADR 0060](./0060-immutable-spec-authority.md) decision 3 and [ADR 4171](./4171-open-human-decision-record.md) decision 2.

Amended by [4832](./4832-pending-decision-ends-when-no-spec-source-holds-it.md): decision 6 releases an operator route only when neither spec source yields the round's `specDigest`.

## Context

One `spec_cannot_decide` cluster stopped the whole judged round. `judge-pass.mjs` wrote no act list and no ledger, `write-gate-findings-log.mjs` refused the write, and the decidable act clusters waited for the human answer.

## Decision

1. A `spec_cannot_decide` finding stays an open act item with `pendingHumanDecision: true`. It never reaches the fixer, and the round is never clean while it is open.
2. The pass stops at the human-spec-decision state (exit 1, `humanDecisionRequired: true`) only when no decidable open act cluster remains. Otherwise it exits 0 and the act list holds the decidable clusters.
3. `judge-pass.mjs` writes the human-decision record on both paths.
4. While a record pins the round's `specDigest`, `write-gate-findings-log.mjs` writes the log only for a judged round that holds an open act item without `pendingHumanDecision`. Every other `draft_gate` or `pre_approval_gate` write that carries `--spec-authority` refuses.
5. While a record pins the round's `specDigest`, `upsert-checkpoint-verdict.mjs` refuses a clean `draft_gate` or `pre_approval_gate` post, the body-only converged post included. A clean post with no known `specDigest` refuses while the PR has any record.
6. A pending item also stays out of the other fixer routes. A draft list whose decidable items are all PR-body items routes to the operator, a `--threads-file` source drops the pending finding's thread, and an operator focus item that names a pending finding refuses. These routes hold only while the spec is unchanged: a newer round log at another `specDigest` releases the fixer sources, and a spec source that no longer yields the round's `specDigest` releases the draft operator route.

## Consequences

A later round lists an escalated cluster only when its reviewers raise it again. The record still blocks a clean post at the same spec digest.

A fix made before the answer is reviewed again, because the answer changes the spec digest and that stales every prior approval.
