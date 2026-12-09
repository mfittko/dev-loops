# 3909. The gate coordinator replaces a blocked, result-less or receipt-less unit in the same round

## Status

Accepted — 2026-12-09 (https://github.com/mfittko/dev-loops/pull/3909)

Amends [3884](./3884-pi-reviewer-denial-blocked-result.md) for D-C: a receipt-less unit and a blocked or result-less unit are replaced in the same round.

## Context

Slice 1 of [issue 3884](https://github.com/mfittko/dev-loops/issues/3884) stops a round with `units_stalled` when `consolidate-fanin` refuses because a unit reported a `blocked` artifact, has no result or has no matching pull receipt. A person must then start the next step. The operator deferred the recovery to slice 2 under decision D-D of the [slice 1 record](./3884-pi-reviewer-denial-blocked-result.md).

Two gaps keep the stop in place. `emit-fanout-dispatch.mjs --pending` drops a unit whose angles all have a newer terminal artifact, and it reads no pull receipt. `consolidate-fanin.mjs` and `wait-for-gate-units.mjs` both require a matching receipt. A receipt-less unit is therefore dropped by `--pending`, refused by fan-in and cannot be named in `--retry-crashed`. Separately, the Denials clause of `agents/review.agent.md` tells every reviewer to return the `emit-reviewer-blocked.mjs` result, although that script applies only in scoped angle-review mode ([deferral comment](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7534160644)).

The operator decisions are the [denial boundary](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7523926406), the [bounded recovery decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524340728), the [approval decision](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524366818) and the [ownership clarification](https://github.com/mfittko/dev-loops/issues/3884#issuecomment-7524684146). The operator moved receipt-mismatch recovery into slice 2 through the ask tool on 2026-12-08. The operator decision of 2026-12-09 (ask tool, relayed by the orchestrator) adds the optional `--retry-pending` flag on `emit-fanout-dispatch.mjs`, so the replacement pass runs one emission in place of two. The operator rejects brittle parsing: no step reads shell text, denial text or refusal prose to choose an action.

## Decision

- D-F. `emit-fanout-dispatch.mjs --pending` drops a unit only when every angle has a newer terminal artifact and `verifyPullReceipt` and `verifyPulledResult` pass for the unit's entry in the prior keyed plan. A unit with no prior entry, no matching receipt, no post-pull result or whose angles the prior entries do not all cover stays pending, so `--retry-crashed <unit>` accepts a receipt-less unit.
- D-G. `--pending --retry-pending` emits the same stdout `units` as `--pending` and retries every one of them, as if each name were passed to `--retry-crashed`. `--retry-pending` without `--pending` is a usage error. The existing `--retry-crashed` name checks stay unchanged.
- D-H. On the first non-zero fan-in exit of a round after the wave join, the gate coordinator runs one replacement pass in the same round, with no parsing of refusal prose: one `--pending --retry-pending` emission (only after the join has ended every dispatched unit), a dispatch and join of its stdout `units`, and fan-in again with that emission's `count`. A non-zero exit of that emission (for example the all-units-finished refusal, or `retry_pending_no_prior_plan` when no prior keyed-plan entry exists) stops the round with `units_stalled`, the first fan-in refusal and an empty `missing` list. The siblings stay `resumed: true` with unchanged artifacts, receipts and sentinels. The pass runs at most once per round, and a second refusal stops with `units_stalled`. No hand-back, ask, retirement or orchestrator step occurs in the pass. The `GATE-EXEC-HARNESS-JOIN` Blocked unit bullet and the runbook step 10 state this pass.
- D-I. The Denials clause of `agents/review.agent.md` applies the `REVIEW_READ_BOUNDARY` steps (the next pinned read with the native read tool, otherwise the `emit-reviewer-blocked.mjs` result) only in scoped angle-review mode. In full-PR mode the reviewer has no work order and no pinned reads, so it stops and hands back the denial verbatim. Neither mode replays or splits the denied text.

## Consequences

A stranded unit no longer needs a person: the gate coordinator repairs its own round and keeps the round and the dev-loop coordinator keeps its claim. A `--pending` run after a partial pull now keeps more units pending than before, so a round whose reviewers skipped the pull re-emits those units. The fan-in, join and hook sources are unchanged. Orchestrator recovery of a round the gate coordinator cannot finish, and structured asks for `operator:` recoveries, belong to slice 2b.
