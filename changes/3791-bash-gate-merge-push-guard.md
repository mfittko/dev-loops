### Fixed

- The Bash gate denies a `gh api` merge, the REST `merges` endpoint and the GraphQL merge and enqueue mutations under `RAW-GH-PR-MERGE-BYPASS`, with gh's slug placeholders (#3791)
- A subagent `git push` that forces, deletes, skips hooks (`--no-verify`, a unique prefix, `-c core.hooksPath`) or overrides main is denied by `WORKTREE-SUBAGENT-PUSH-GUARD` (#3791)
- `git stash list` and `git stash show` pass the `WORKTREE-NO-STASH` gate (#3791)
