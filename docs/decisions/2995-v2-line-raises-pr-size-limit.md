# 2995. The v2 line raises the pull request size limit that needs approval

## Status

Accepted, 2026-12-27 ([issue 2995](https://github.com/mfittko/dev-loops/issues/2995)).

Amends [3783](./3783-logical-decomposition-size-escalation.md) for this repository's v2 line only: decision 5.

Amended by [4693](4693-size-budget-config-from-base.md): the size limits come from the base branch of the pull request, so the `gate-evidence` workflow applies 2000 to a pull request into `integration/v2`.

## Context

The v2 line belongs to the epic in [issue 2995](https://github.com/mfittko/dev-loops/issues/2995).

The operator (mfittko) decided on 2026-12-27: "Go maximum autonomy, if it means we have to raise allowed wLoC without approval, let's do so now."

The v2 refactoring and the TypeScript move produce many coherent slices of 400 to 2,000 weighted lines. 2,000 is also the ceiling of the packed review tier.

## Decision

For pull requests into `integration/v2`, `.devloops` sets `gates.size.tiers.default.softLoc` and `waiverLoc` to 2000. A size of 2,000 weighted lines or less no longer needs the size approval of 3783 decision 5.

Every gate still runs. A pull request above 2,000 still needs the fresh head-pinned approval. Protected paths and stable releases keep their own approvals.

Rejected: keeping the shipped 400 and 1500 values, which stops the loop for an operator approval on many coherent slices.

## Consequences

For 401 to 2,000 weighted lines the size outcome is now `pass`, unless another size rule fires. Such a merge needs no size approval. If no other escalation applies, a recorded standing authorization can merge it.

A verified operator light-track grant can now resolve such a pull request to inline review at dispatch. A check that loads the `.devloops` of `main` still uses 400 and 1500, so it can refuse that inline verdict. The `gate-evidence` workflow is such a check. If that check refuses the inline verdict, add the `gate:full` label to the pull request and run the full fan-out review again. The limits come from the `.devloops` of the checkout that runs the gate.

This setting must be decided again before `integration/v2` merges into `main`. To roll back, delete the `gates.size` block from `.devloops`.
