### Changed

- Under Claude Code and Pi, a merge now needs a main-session command; other callers get `merge_owner_required`. Update the dev-loops plugin if a main-session merge refuses. A subagent can no longer run `claude` or `pi` (#3897)
