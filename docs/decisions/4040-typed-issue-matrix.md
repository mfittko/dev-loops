# 4040. The typed matrix is an accepted issue matrix shape

## Status

Accepted, 2026-12-14 ([issue 4040](https://github.com/mfittko/dev-loops/issues/4040)).

Amends [ADR 0059](./0059-matrix-on-issue-checklist-on-pr-refinement-floor.md) for the accepted matrix shapes. Every other decision of that record stays in force.

## Context

The refiner template writes a coverage matrix with `Item`, `Type (AC/DoD/Non-goal)`, `Status`, `Evidence` and `Notes` columns, and some issues add a leading `Slice` column. The header `Type (AC/DoD/Non-goal)` matches both the criterion and the evidence header family, so column resolution fell back to positions. The reader took `Item` as the criterion and `Type` as the evidence, kept only the `Non-goal` rows, and rendered the non-goals as acceptance criteria in the PR body and in the gate spec.

## Decision

1. `detectAcDodMatrix` recognizes the typed shape under a matrix heading: a table with an `Item` header cell and a header cell that starts with `Type`. It reads the columns by header name.
2. An `AC` row yields `{ criterion: <Item>, evidence: <Evidence> }`, with `evidence: ""` when the cell holds no prose word. A `DoD` row yields `{ criterion: "", evidence: <Item> }`. A `Non-goal` row and any other `Type` value yield no row.
3. The pair shapes, the `Slice` selection of ADR 3785 and the `MALFORMED_MATRIX_SOURCE` behavior stay unchanged.

## Rejected alternatives

- Refuse the typed table as malformed. Every refiner-produced issue would turn invalid until backfilled.
- Carry a `type` field on each row and split it in each consumer. It adds a branch in two consumers for the same result.
- Recognize the typed shape outside a matrix heading. It would change which tables count as the matrix on other bodies.

## Consequences

A typed-matrix issue renders correct PR checklists and a correct gate spec. A gate verdict recorded under the old spec digest of such an issue does not carry over.
