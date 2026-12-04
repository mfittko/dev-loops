### Fixed

- The Bash gate denies a `gh api` merge call and the GraphQL merge mutations under `RAW-GH-PR-MERGE-BYPASS` (#3791)
- A subagent `git push` that forces, deletes, skips hooks or overrides main is denied by `WORKTREE-SUBAGENT-PUSH-GUARD` (#3791)
- `git stash list` and `git stash show` pass the `WORKTREE-NO-STASH` gate (#3791)
