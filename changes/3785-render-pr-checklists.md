### Changed

- `pr create` and `edit-pr --sync-checklists` render the PR's Acceptance criteria and Definition of done from the issue matrix; a `Slice` column selects a slice PR's rows (#3785)
- `pr create` refuses a tracker-backed create without `--repo`, also for a `Refs` slice PR; rerun with `--repo <owner/name>` (#3785)
- The pre-PR scan no longer compares the Acceptance criteria and Definition of done sections, and `loop spec-lint` no longer reports `merge_condition_row` (#3785)
