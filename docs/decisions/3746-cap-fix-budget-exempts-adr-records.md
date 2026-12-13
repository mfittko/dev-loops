# 3746. The cap fix budget does not count an added ADR record

## Status

Superseded by [3793](3793-one-round-ceiling-replaces-the-cap-clear-machinery.md) — 2026-12-12 ([issue 3793](https://github.com/mfittko/dev-loops/issues/3793))

Accepted — 2026-12-02 ([issue 3746](https://github.com/mfittko/dev-loops/issues/3746)). Amends [ADR 0322](0322-cap-brakes-and-the-scoped-final-round.md) as amended by [ADR 0324](0324-draft-cap-two-and-scoped-draft-exit.md), [ADR 0327](0327-delete-the-non-convergence-brake.md), [ADR 0329](0329-direct-focus-file-clears-cap-brake-stops.md) and [ADR 0345](0345-a-question-never-blocks.md).

## Context

`GATE-EXEC-CAP-BRAKES` refuses a fix after the cap round that adds a file (`cap_fix_over_budget`). An ADR that the ADR tripwire or an operator decision requires counted as that added file. PRs 3720 and 3733 each stopped on `cap_fix_over_budget` for an ADR alone and needed an extra operator ask. The issue 3682 fallback cleared such a fix only after an operator focus decision on the earlier cap round.

## Decision

`capFixBudgetFacts` counts an added `docs/decisions/*.md` record as no added file. Every other added path still counts. The logic LOC budget (`gates.capFixMaxLines`) is unchanged and covers the whole PR-own delta. An ADR-only addition within the logic budget runs the scoped final round with no operator stop.

The 3682 fallback `fallbackFixIsAdrOnly` can no longer return true, so it is deleted. After a clean latest round, an over-budget fix offers only the shrink and raised-budget exits.

## Consequences

An ADR no longer costs an operator ask. The reason name `cap_fix_over_budget` and `decideCapRound` are unchanged. No other docs path is exempt.
