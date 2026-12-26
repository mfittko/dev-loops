### Changed

- The operator approves the final hook diff of a PR once, before the merge; lanes commit hook files with their change (#4086)
- `dev-loops loop hook-commit-proposal` is removed; `merge-pr` prints the hook diff question instead (#4086)
- `@dev-loops/core` drops the `./github/ask-hook-commit` subpath export (#4086)
