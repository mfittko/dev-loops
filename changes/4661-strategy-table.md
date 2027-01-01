### Changed

- The envelope check compares a next-action code, not message text; an unknown code is refused until `loop startup` runs again (#4661)
- `resolveWorktreePath` and `WORKTREE_NAMESPACE` moved to the `@dev-loops/core/loop/worktree-path` export (#4661)
