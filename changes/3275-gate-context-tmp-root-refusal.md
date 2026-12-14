### Changed

- `write-gate-context.mjs` refuses an explicit `--tmp-root` that resolves outside the review worktree, before any read or write, and names the expected `<worktree>/tmp` root and a recovery (#3275)
