# 4211. A closure round at an unchanged head is a full round

## Status

Accepted, 2026-12-19 ([issue 4211](https://github.com/mfittko/dev-loops/issues/4211)).

Amends [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md) for the scoped round past the ceiling: the scoped round needs a fix delta, so at an unchanged head it runs as a full round.

## Context

Two readers of the round-ledger directory disagreed about the current head. `resolveScopedFinalRound` counts same-head ledgers toward the cap, so round N+1 is a scoped round. `resolveClosureRound` skipped every ledger at the current head, found no closed round at another head and threw. Pull requests 4207 and 4209 reached clean gates and had no path to merge. A scoped round bounds its review to the PR-own delta since the previous round head. At an unchanged head that delta is empty, and building the round stops with `closure_delta_no_pr_own_change`.

An inline `pre_approval_gate` round also left test-evidenced checklist rows unverified. Step 2b of the gate coordinator template did not carry the rules that the fan-out reviewer template already carries: verify by reading, never rerun a suite, and report an unverified row as a finding.

## Decision

1. When every closed round of the gate ran at the current head, round N+1 or N+2 runs as a full round. `resolveClosureRound` returns `null` for this case, and the caller builds a round with no `scope.closureRound`. The test is no readable closed round at another head and at least one at the current head.
2. The `closureFromHeadOf` refusal that remains (no readable closed round of the gate at another head) carries a `recovery`: `report_blocked` with `blockedOn: operator_decision`, raising `gates.<draft|preApproval>.maxReviewRounds` (`0` disables the ceiling), or retiring the PR route.
3. Step 2b of the gate coordinator template tells an inline `pre_approval_gate` round to verify each acceptance criteria and definition of done row by reading the diff, the PR body and the validation record, to run no suite, and to report each unverified row as a finding with `defectKey` set to the row label. This is guidance under `PURPOSE-GUIDANCE-FIRST`. It adds no writer check.

How same-head rounds count toward the cap does not change.

Rejected alternatives:

- Reading the current head in `resolveClosureRound` so `fromHead` is the current head. The empty delta then stops the build with `closure_delta_no_pr_own_change`.
- A verify-only round kind at an unchanged head. It adds a round shape, judge input and verdict path for one case.
- Excluding same-head clean rounds from the cap count. It changes `completedRoundState`, which also feeds the draft cap and the completed-round count, against [ADR 0265](./0265-cap-round-counts-live-current-head-ledger.md) as amended by ADR 0324.
- A refusal in the inline ledger writer for a clean ledger with an unverified row. The completeness block already stops a clean verdict with an unticked row, and the gap was guidance.
- Changing the `COORDINATOR-VERIFY-BOUNDARY` hook. A coordinator suite run is the behavior the hook exists to stop.

## Consequences

A round on an unchanged head past the cap costs one more full review, at most twice before the round ceiling. Round N+3 still goes to the operator with the existing `round_cap_reached` recovery. A test-evidenced row that the PR body Validation section does not record becomes a finding, and its remedy is a worker run and a Validation section edit.
