# 4639. A `Slice` cell names several slices

## Status

Accepted, 2026-12-27 ([PR 4639](https://github.com/mfittko/dev-loops/pull/4639)).

Amends [ADR 3785](./3785-pr-checklists-from-the-issue-matrix.md) decision 2 for the `Slice` cell. Every other decision of that record stays in force.

## Context

ADR 3785 compares the whole `Slice` cell with the slice id of the PR. A row shared by two slices therefore renders in neither slice PR.

## Decision

1. The `Slice` cell is a comma-separated list of slice ids. Spaces around an id are allowed.
2. A row belongs to a PR when one id of the cell equals the slice id of the PR.
3. A row with an empty cell stays a whole-issue row.
4. `SLICE_UNRESOLVED` still refuses a slice id that no cell names.
5. An id that contains a comma cannot be named.

## Consequences

`pr create` and `edit-pr` render a shared row in each slice PR that the cell names.
