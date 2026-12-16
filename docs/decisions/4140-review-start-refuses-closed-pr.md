# 4140. Review startup on a closed or merged PR refuses with pr_not_open

## Status

Accepted, 2026-12-16 ([issue 4140](https://github.com/mfittko/dev-loops/issues/4140)).

Amends [ADR 3181](./3181-loop-target-model-edge-cases.md) for decision item 4. Every other decision of that record stays in force.

## Context

ADR 3181 item 4 left the stateless review routes unchanged on a closed or merged PR. Such a PR routes to no strategy, so an unassigned one reached the ownership gate. The gate refused with a hint to run `loop startup --pr <n> --review`, the command that had just failed, and carried no `recovery`. A coordinator could not recover. The operator confirmed on 2026-12-16 that a review start on a closed PR fails closed.

## Decision

1. `loop startup --pr <n>` with `--review` or `--ui-review` on a closed or merged PR refuses with `pr_not_open`, `detail.state` `closed` or `merged` and recovery `operator`, before any ownership read. The message states that there is nothing to review.
2. An open PR, assigned or not, keeps its review route. The behavior when the PR state cannot be read stays unchanged.

## Rejected alternatives

- Skipping the ownership gate for every review selector. The run would continue into a `needs_reconcile` result with no strategy.
- Reviewing a merged PR. No consumer asked for it, and the review gate posts on an open PR.
- A new refusal reason. `pr_not_open` already exists.

## Consequences

A review start on a closed or merged PR stops with a typed reason and no self-referential hint.
