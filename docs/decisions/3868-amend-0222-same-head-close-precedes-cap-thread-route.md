# 3868. Amend ADR 0222 so the same-head close route precedes the Copilot cap thread route

## Status

Accepted, 2026-12-07 ([PR 3875](https://github.com/mfittko/dev-loops/pull/3875), [issue 3868](https://github.com/mfittko/dev-loops/issues/3868)).

Amends [ADR 0222](./0222-copilot-cap-thread-route-and-orphaned-baseline-restart.md) for decision point 2 only. All other points of ADR 0222 stay in force.

## Context

ADR 0222 point 2 says that unresolved threads at the Copilot round cap return the thread route, which allows `address_review_feedback` and `reply_resolve_review_threads`.

A ready PR can hold a clean current-head `pre_approval_gate` marker and only gate-authored threads. These are judge defer, reject, evidence-only and pr_body threads. Their remedies need no commit. The close that the clean verdict post runs (`closeGateThreadsOfCleanPost`) can fail in part, or a pr_body edit can land after the post. The threads then stay open. At the cap, point 2 routes them to `address_review_feedback`, a fixer route with no act item to fix. The lane has no exit and the operator resolves the threads by hand.

Source: [issue 3868](https://github.com/mfittko/dev-loops/issues/3868).

## Decision

1. A ready PR with a clean current-head `pre_approval_gate` marker and only gate-authored open threads takes the same-head close route first. The route returns `reply_resolve_review_threads` with `report_blocked` also allowed, forbids `run_pre_approval_gate` and names the same-head clean verdict repost as `agentRemedy`.
2. This route precedes the cap thread route of ADR 0222 point 2. It applies at the Copilot round cap too. A PR with any other open thread keeps the ADR 0222 route.
3. The verdict poster treats the clean `pre_approval_gate` repost as a `noop` where gate entry is forbidden. It requires `--verdict clean`, a current-head clean marker and a findings ledger that matches the gate and head. Any other request keeps the gate-entry refusal.
4. The close keeps one owner, `closeGateThreadsOfCleanPost`. For the defer, reject, evidence-only and pr_body remedies at a clean current-head marker, the lane reposts the clean verdict instead of running `close-gate-findings.mjs` by hand. The `closeError` and Phase 5 recovery of `GATE-EXEC-THREAD-DISPOSITION` stays unchanged.

Rule `GATE-EXEC-ROUND-CAP-THREAD-ROUTE` in [`skills/docs/gate-review-sub-loop-contract.md`](../../skills/docs/gate-review-sub-loop-contract.md) states the precedence.

## Rejected alternatives

- A new close-only action in gate coordination backed by a new CLI that calls `closeGateFindings`. It adds a second caller of the close and a new command surface.
- A gate-thread count in the verdict poster's own coordination input. The draft repost that works today would then be refused, and every poster refusal path would change.
- A full post path for the pre-approval repost. It meets the stale-base refusal and other checks that a repost of a recorded verdict does not need.

## Consequences

A ready PR at the cap with only gate-authored threads has a runnable next action. A repost that closes no thread still ends in `report_blocked` for an operator decision. No cap value or merge precondition changes.
