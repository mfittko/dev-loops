### Fixed

- The Bash hook denies `killall` and `pkill` by name or pattern; `pkill -P <pid>` and `kill <pid>` stay allowed (#2631)
- The Bash hook allows a `grep`, `rg` or `git grep` call that quotes a guarded command and keeps its output as text (#2631)
