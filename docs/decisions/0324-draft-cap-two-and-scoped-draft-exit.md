# 0324. Draft cap 2 and the scoped draft exit

## Status

Accepted — 2026-11-25 ([issue 3464](https://github.com/mfittko/dev-loops/issues/3464), slice 2 of the cap brakes). Amends ADR 0322, ADR 0320 and ADR 0208.

Amended by [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md): the single scoped round becomes two scoped rounds (N+1 and N+2), and a round past N+2 is refused.

Slice 1 of [issue 3461](https://github.com/mfittko/dev-loops/issues/3461): deletes the readers that item 3 keeps until issue 3524 (the ready-PR fold in coordination, the merge-time `githubCapFixed` path and the readers of the chain walkers), and deletes the two cap-round post modes (the `--post-sealed-cap-round` post and the cap-round catch-up post, with `GATE-EXEC-ROUND-CAP-CATCH-UP-POST`) alongside, which are not item 3, without the issue 3524 repair. Draft-gate satisfaction is clean `draft_gate` evidence alone on every reader. The records of the chain stay in force until slice 2 deletes the last chain code and flips them to `Superseded by ADR 0324 (issue 3461)`: ADR 0218, ADR 0224, ADR 0225, ADR 0250, ADR 0254, ADR 0255, ADR 0287 and ADR 0317 in full, and the chain and reviewer-only clauses of ADR 0261, ADR 0265 and ADR 0313.

Slice 2 of [issue 3461](https://github.com/mfittko/dev-loops/issues/3461): deletes `gate extend-cap-round-chain` (`scripts/loop/extend-cap-round-chain.mjs`), `resolveCapRoundFixed` with its coverage helpers, the `reviewerOnly` option of `startDeltaSequence` and `deriveDeltaOutcome`, the cover records, the chain walkers, the later cap-round fixer pass (`laterPass`) and the rules `GATE-EXEC-ROUND-CAP-CHAIN-EXTEND` and `PRE-PUSH-DELTA-INPUT-CAP-CHAIN`. No decision record is added. Supersedes [ADR 0224](./0224-cap-round-proof-for-adr-waiver-and-docs-tests-chain-extension.md), [ADR 0225](./0225-delta-input-authenticates-cap-round-log-across-fixer-chain.md), [ADR 0250](./0250-clean-cap-round-chain-extension.md), [ADR 0254](./0254-cap-chain-delta-extension.md), [ADR 0287](./0287-later-cap-round-fixer-pass-at-a-chain-reached-head.md) and [ADR 0317](./0317-cap-round-coverage-is-the-chain-union.md) in full, and the chain and reviewer-only clauses of [ADR 0218](./0218-slice-a-cap-round-chain-and-single-child-join.md) (decisions 1 to 3; decision 4, the single-child join, stays in force), [ADR 0255](./0255-code-range-delta-without-fixer-plan.md) (everything except the operator typing of `cap_round_unresolved` and the remedy row that ADR 0271 amends), [ADR 0261](./0261-sealed-delta-record-never-deleted.md), [ADR 0265](./0265-cap-round-counts-live-current-head-ledger.md) and [ADR 0313](./0313-post-cap-refusals-carry-resolving-recovery.md). The in-force amenders keep every clause that is not about the chain.

## Context

The v1.0.12 retro on issue 3512 found 1 high in 34 `draft_gate` rounds at round 3 or 4. The `draft_gate` cap of 4 ran rounds that bought almost nothing. The draft cap exit of ADR 0320 still accepted a delta-record chain as the proof to go ready, which the 2026-11-22 decision withdrew. A fix loop on PR 3447 also grew from +96 to +2641 lines against a 120 line forecast, and nothing enforced the growth stop.

## Decision

1. `gates.draft.maxReviewRounds` defaults to 2, the same as `pre_approval_gate`. `0` disables the cap. `GATE-EXEC-LOW-FIX-UNTIL-CAP` is unchanged.
2. `draft_gate` uses the scoped final round of ADR 0322. After cap round 2, a fix within the fix budget is followed by one scoped final round at the exact head, and its clean verdict is the draft exit to `mark_ready_for_review`. A later round, or a fix over the budget, goes to the operator, with the same once-per-set operator clear as `pre_approval_gate`: an operator focus decision on every open act item of the latest closed round clears `round_cap_reached` and `cap_fix_over_budget`, and the over-budget refusal names those fingerprints. A round forced by a base merge counts on neither gate.
3. The draft cap exit of ADR 0320 is deleted: `capExitHolds`, `resolveCapExitRound`, the draft `capFixedReady` route, `capRoundShape`, the `cap:<fingerprint>` seeding of cap-round act items, and the cap-round proof of `pr waive-adr-tripwire`. `GATE-EXEC-ROUND-CAP-EXIT` and `GATE-EXEC-ROUND-CAP-WAIVER-PROOF` are deleted. A draft PR goes ready only on clean current-head `draft_gate` evidence. The ready-PR fold, the merge-time `githubCapFixed` path and the chain walkers stay until issue 3524.
4. The growth brake of ADR 0322 reads `forecastWloc` from the linked issue (`forecastWlocs` in `@dev-loops/core/loop/size-forecast`, `loadRefinementArtifact`) and `wholeLogicLoc` of the head, at a judged round with an open act item. No linked issue or forecast line gives a `capBrakesWarning` and no stop. With a forecast and a failed growth read (the `origin/<base>` fetch or the size read) the lane stops with `growth_unread` (`report_blocked`, `operator_decision`); a rerun after a successful read or an operator focus decision clears it.
5. `composeBlockedBy` also derives `size_budget` and `ci`. The `blocked_without_findings` refusal of the fixer emitter runs on both gates.

## Consequences

A draft PR runs at most 2 full rounds and one scoped round before the operator decides. No new persisted state, local record or `.devloops` setting is added. A PR that went ready before this change keeps the ready-PR fold until issue 3524.
