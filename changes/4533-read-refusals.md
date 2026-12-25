### Fixed

- Subagents can read, search, stage and test files that name the merge script; only the main session can merge (#4533)
- The judge can run `grep` and `rg` with read-only flags in any order on Claude Code (#4533)
- A refused `claude` or `pi` command no longer stops a subagent run; the denial names the recovery (#4533)
