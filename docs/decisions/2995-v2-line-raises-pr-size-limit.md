# 2995. The v2 line raises the pull request size limit that needs approval

## Status

Accepted, 2026-12-27 ([issue 2995](https://github.com/mfittko/dev-loops/issues/2995)).

Amends [3783](./3783-logical-decomposition-size-escalation.md) for this repository's v2 line only: decision 5.

## Context

The operator (mfittko) decided on 2026-12-27: "Go maximum autonomy, if it means we have to raise allowed wLoC without approval, let's do so now."

The v2 refactoring and the TypeScript move produce many coherent slices of 400 to 2,000 weighted lines. 2,000 is also the ceiling of the packed review tier.

## Decision

For pull requests into `integration/v2`, `.devloops` sets `gates.size.tiers.default.softLoc` and `waiverLoc` to 2000. A size of 2,000 weighted lines or less no longer needs the size approval of 3783 decision 5.

Every gate still runs. A pull request above 2,000 still needs the fresh head-pinned approval. Protected paths and stable releases keep their own approvals.

Rejected: keeping the shipped 400 and 1500 values, which stops the loop for an operator approval on many coherent slices.

## Consequences

This setting must be decided again before `integration/v2` merges into `main`. To roll back, delete the `gates.size` block from `.devloops`.
