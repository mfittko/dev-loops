### Changed

- Removed `worktree.commitMsgGuard.requireClaudeSession`; a `.devloops` that still sets `worktree.commitMsgGuard` must delete that block, or `loop startup` stops with `config_load_failed` (#3853)
