### Fixed

- The Bash hook denies `killall` and `pkill` by name or pattern; `pkill -P <pid>` and `kill <pid>` stay allowed (#2631)
- The Bash hook no longer refuses a `grep`, `rg` or `git grep` call whose quoted pattern looks like a guarded command (#2631)
