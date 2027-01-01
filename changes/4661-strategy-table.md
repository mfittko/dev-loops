### Changed

- The envelope check compares a next-action code, not message text; an unknown code is refused until `loop startup` runs again (#4661)
- `resolveWorktreePath` and `WORKTREE_NAMESPACE` moved to the `@dev-loops/core/loop/worktree-path` export (#4661)
- Removed the `STRATEGY_DEFAULT_STOP_RULES` export of `@dev-loops/core/loop/handoff-envelope`; read the `stopRules` field of `DEV_LOOP_STRATEGY_TRAITS` instead (#4661)
