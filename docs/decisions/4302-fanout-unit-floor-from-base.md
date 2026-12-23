# 4302. The base fanout settings set a floor on the dispatch-unit count

## Status

Accepted, 2026-12-23 ([issue 4302](https://github.com/mfittko/dev-loops/issues/4302)). Amends [4113](4113-mandatory-angle-floor-from-base.md).

## Context

ADR 4113 takes the mandatory angle floor from the base branch. `gates.fanout.mode`, `groups` and `maxAnglesPerGroup` still came from the PR head. A head could switch a base `per-angle` mode to `grouped`, or merge groups, and so lower the reviewer count that judged its own merge.

## Decision

With a base ref name and `gates.requireFanoutProvenance: true` in the base config, the merge check of the evidence detector resolves the ledger's angles with both the head and the base `gates.fanout` settings. It cap-splits each unit at 5 angles and counts the units that hold a fresh angle. A lower head count fails the gate. With a base `per-angle` mode, the check also refuses one reviewer for two fresh angles, whatever dispatch units the ledger records.

Rejected alternatives:

- Resolve the pairing groups from the base settings alone. A finer head regroup would then be refused although it has more reviewers.
- Refuse any difference between head and base `gates.fanout`. It refuses a head that adds reviewers.
- Put a floor on the distinct reviewer count. Single-wave packing lowers the honest count to the effective concurrency, which the merge check cannot reproduce.
- Read `gates.fanout` from the base on the dispatch side too. It needs base config reads in four scripts.

## Consequences

A change that lowers the unit count cannot merge through its own PR. This includes a new angle in an existing group and a deliberate group merge.

A `grouped` base keeps its packing allowance: a recorded unit that unions whole base units up to the unit bound still shares one reviewer.

A finer head regroup whose recorded units pack head units across base unit boundaries: the reviewer count can fall to ceil(fresh angles / 5) under a `grouped` base. Closing it needs a bin-packing floor; it is recorded as a residual risk in ADR 4302.

The base-side count takes the angle names and order from the head pool, so a head rename or reorder can change how base groups match. A `per-angle` base, and a base `maxAnglesPerGroup` of 1 with no configured group of two or more angles, are not affected.
