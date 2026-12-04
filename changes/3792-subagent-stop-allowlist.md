### Fixed

- The SubagentStop guard blocks only editing roles and registers once, so refiner and Explore no longer loop on a dirty worktree (#3792)
- Removed the export `isReadOnlySubagentRole` of `@dev-loops/core/claude/hook-decisions`; a consumer that imports it fails at module load (#3792)
