# 4126. `edit-pr --body` and `--body-file` render the PR checklists

## Status

Accepted, 2026-12-16 ([issue 4126](https://github.com/mfittko/dev-loops/issues/4126)).

Amends [ADR 3785](./3785-pr-checklists-from-the-issue-matrix.md) decision 1 for the writers of the projection. Every other decision of that record stays in force.

## Context

`pr create` renders the Acceptance criteria and Definition of done sections from the issue matrix, but only into the body it sends to GitHub. The local body file keeps the placeholder sections that the PR-body template asks for. A later `edit-pr --body-file` from that file replaced the rendered rows with the placeholder, and the untick guard stayed silent because the rendered rows were unticked. PR 4114 and PR 4128 each lost a gate round to this.

## Decision

1. `edit-pr --body` and `edit-pr --body-file` join `pr create` and `edit-pr --sync-checklists` as writers of the projection. A body with a closing reference or a `Refs #N [slice: <id>]` line is rendered from the linked issue matrix before the body guards and the write, so the untick guard and the closing reference guard check the rendered body.
2. A slice id that no `Slice` cell names is refused before the write, with the `edit-pr` recovery. A body with no linked issue, and a body whose issue has no valid matrix, are written as given.
3. The render stays on the CLI path. The programmatic `editPr` callers, the gate and tick writers, keep writing the body they compose from the live body.

## Rejected alternatives

- A placeholder refusal or warning. The placeholder wording varies, so detection would guess.
- `pr create` rewriting the `--body-file`. It mutates caller input and misses a body passed with `--body`.
- Rendering on every `editPr` call. It adds an issue read to every gate tick write and changes tick behavior.

## Consequences

A lane that edits a tracker-backed PR body from a placeholder file keeps the matrix rows. The render keeps only the ticks the given body holds, and the add-tick guard still refuses new ticks, so the tick writers of ADR 4014 are unchanged. An unreadable linked issue refuses the edit, as in `pr create`.
