### Added

- `loop wait-until --timeout <seconds> -- <command>` waits in the foreground for a local condition, and the wait-tool denial names it. The Bash gate classifies the probe command after `--` like any other command, so a merge, inline interpreter or push bypass passed as the probe stays denied (#3258)
