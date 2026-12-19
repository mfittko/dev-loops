### Fixed

- The fixer disposition verifier refuses a check-less head as `ci_pending` when `ci.headsNeverCheckless` is true (#4198)
- `edit-comment` keeps the loop comment marker of a comment that opens with it (#4198)
- A matrix row that holds a merge-condition phrase in any clause renders as outcome prose, not a checkbox (#4198)
- `loop spec-lint` matches a forecast path as a whole path token in an ADR record (#4198)
- `loop validation-record` selects full-repository validation for a deleted path, as `resolve-validation` does (#4198)
- The `--sync-checklists` usage text and the `simplest_design_missing` gloss match the code (#4198)
