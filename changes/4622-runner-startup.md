### Changed

- The startup, worktree, watch-cycle, Copilot hand-off, conflict and base-refresh commands run on the shared command runner (#4622)
- The base refresh, watch cycle and hand-off comment check read GitHub through gh-wire; a failed or unreadable read reports the text of that request (#4622)
