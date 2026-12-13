# 3785. PR checklists are rendered from the issue matrix

## Status

Accepted, 2026-12-12 ([issue 3785](https://github.com/mfittko/dev-loops/issues/3785)).

Amends [ADR 0059](./0059-matrix-on-issue-checklist-on-pr-refinement-floor.md) for the writer of the PR projection and [ADR 0159](./0159-pre-pr-review-runs-stale-surface-sweep.md) for the Acceptance criteria and Definition of done comparison. Every other decision of both records stays in force.

Amended by [ADR 4014](./4014-checklist-tick-writers.md) for who can tick checklist rows.

The body-items decision amends [ADR 3850](./3850-coordinator-owns-pr-body-act-items.md) and the classification used by the body-only exits of [ADR 0271](./0271-body-only-cap-round-exit.md) and [ADR 0332](./0332-body-only-exit-at-any-draft-round.md).

## Context

ADR 0059 defines the PR checklists as a projection of the issue matrix (`derivePrChecklistsFromIssueMatrix`), but no writer applied it. Lanes hand-wrote the Acceptance criteria and Definition of done sections, and `pr create` only validated them. The pre-PR scan of ADR 0159 then required the hand-written sections to equal the matrix evidence column verbatim, and it had no slice input. The result was one finding per round on most tracker-backed PRs, 14 to 58 skip entries on a slice PR of a multi-slice issue, a closing PR that omitted a whole-issue row, and merge-condition rows that no reviewer could verify inside a gate round.

Source: [issue 3785](https://github.com/mfittko/dev-loops/issues/3785).

## Decision

1. `pr create` and `edit-pr --sync-checklists` write the projection. They read the issue, replace or insert the `## Acceptance criteria` and `## Definition of done` sections and the issue's `Merge conditions, outside the checklist:` line, and keep every ticked label that the render still holds. `validateTrackerBackedPrBodySpec` stays and runs after the render.
2. A multi-slice matrix carries an optional `Slice` column. A PR with a `[slice: <id>]` line renders the rows whose cell equals the id, a closing slice PR also renders the rows with an empty cell, and a PR without a slice line renders every row. A `Refs` slice PR on a matrix with no `Slice` column, and any slice PR (closing or `Refs`) whose id no `Slice` cell names, is refused before any GitHub write, with the recovery named in the refusal. A `pr-<N>` slice id, the deferral release's id, renders every row. An issue with no valid matrix leaves the body as written, and the pre-PR scan reports the `issue-body/issue-matrix` hit.
3. A row moves to the outcome prose whole when either cell is an outcome. `isGateOutcomeItem` also matches the two phrases of the former `merge_condition_row` lint, "operator's size approval" and "gate evidence at the final head". `lintMergeConditionRows` and the `merge_condition_row` finding are deleted.
4. The pre-PR scan compares only the In scope and Non-goals sections with the issue, because a rendered section equals the matrix by construction. It still reports the `issue-body/issue-matrix` hit for an invalid matrix.
5. The grill puts a condition that gate coordination enforces, such as a designer review record, or a condition evidenced only by a PR comment, on the Merge conditions line and never in a row.
6. Only items with `remedyKind: "pr_body"` qualify for the PR-body route. Review-thread and operator-focus items stay with the fixer. A finding without a file still reaches the fixer unless it qualifies for the PR-body route, which keeps fileless code findings out of the body-only converged verdict. On the CI failure route, the coordinator applies the printed `prBodyItems` entries through `edit-pr.mjs`, as on the draft gate route. When an operator focus decision other than `defer` or `reject:` binds the fingerprint of a PR-body item, the coordinator applies that decision in place of its `authorizedRemediation`.

## Rejected alternatives

- A slice prefix grammar in the criterion text. Five different prefix forms are in use, so a parser would guess.
- Keeping the comparison with a slice filter. It is more code for a check that the render makes redundant.
- A separate render CLI. It would give the PR body two producers.
- An explicit outcome marker column. It is new matrix grammar, and the phrase list stays the upgrade path.
- Keeping the lint. It runs only at grill time, so an operator amendment after the grill escaped it.

## Consequences

Lanes write no checklist by hand, and the pre-PR reviewer and the `pr-description` angle report the wording of the rendered items against the issue. A closing PR renders every row of its slice and every whole-issue row. The untick guard of `edit-pr` applies unchanged to `--sync-checklists`. A matrix amended after a PR opened reaches the PR through `edit-pr --sync-checklists`.
