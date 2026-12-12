### Changed

- `pr create` and `edit-pr --sync-checklists` render the Acceptance criteria and Definition of done sections and the Merge conditions line of a PR from the issue matrix, and a `Slice` matrix column selects the rows of a slice PR; the pre-PR scan no longer compares those sections and `loop spec-lint` no longer reports `merge_condition_row` (#3785)
