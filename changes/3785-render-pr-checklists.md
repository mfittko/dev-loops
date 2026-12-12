### Changed

- `pr create` and `edit-pr --sync-checklists` render the PR's Acceptance criteria and Definition of done from the issue matrix; a `Slice` column selects a slice PR's rows (#3785)
- The pre-PR scan no longer compares the Acceptance criteria and Definition of done sections, and `loop spec-lint` no longer reports `merge_condition_row` (#3785)
