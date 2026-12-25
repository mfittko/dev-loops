# 4083. A low act the judge kept reaches the fixer in every round

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r13).

Amends [ADR 0339](./0339-low-floors-at-reject-from-draft-round-2.md): an `act` on a cluster holding a `low` is no longer floored to `reject` from draft round 2. Amends [ADR 0188](./0188-low-nit-never-block.md) and [ADR 0196](./0196-pre-approval-gate-low-nit-never-block.md) for the same case: an `act` on a `low` cluster is no longer coerced to `defer` at `pre_approval_gate`.

Amended by [ADR 4532](./4532-low-only-draft-round-exits-with-the-converged-post.md): after a low-only draft round with a delivered fix, no further draft round judges that fix.

## Context

ADR 0339 floored a low-only `act` at `reject` from draft round 2 and at `defer` at `pre_approval_gate`. The fixer emitter refused a low or nit only act list at `pre_approval_gate`. An operator `fix:` decision on a low had no route, so the lane used a prose-briefed worker. The v1.1.0 combined retro of issue 3753 recorded this in L166 (4 real low or nit defects hidden), L236 and L279. Estimate, not measured: the floor saved fixer churn on cosmetic lows, and the judge already rejects a cosmetic low on its merits.

## Decision

1. `applyJudgeDispositions` keeps an `act` on a cluster holding a `low` in every round, the cap round, the rounds past it and `pre_approval_gate` included. `failOpen` still promotes the members to `medium`.
2. A judge `defer` on a cluster holding a `low` still floors at `reject` from draft round 2 (ADR 0339), unless the judge names a `lowException` or sets `failOpen`. At `pre_approval_gate` the `defer` stays.
3. An all-`nit` cluster is unchanged: `act` in draft round 1, `reject` after, and the fixer emitter refuses an all-`nit` act list outside draft round 1.
4. The fixer emitter admits an act list that holds a `low`, so an operator `fix:` decision on a low reaches the fixer.
5. `judge-pass.mjs` and the findings-log writer drop the `low_floor` defer rewrite, because no `low_floor` defer exists any more.

Rejected: a new operator-decision flag for a kept low, because the judge `act` and the existing `fix:` decision already express it.

## Consequences

A low-only round that the judge keeps as `act` composes `findings_present` and reaches the fixer in every round. The judge carries the burden of rejecting a cosmetic low. A lane that wants fewer low rounds uses the `reject` disposition.

Rollback: `git revert` of the slice PR. Trigger: a v1.2.0 combined-retro finding that low-only fix rounds again ran past round 2 with cosmetic fixes.
