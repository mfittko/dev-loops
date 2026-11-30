### Added

- `resolve-pr-conflicts.mjs` resolves a root lockfile conflict by checking out the base lockfile and regenerating it with one fixed install command per lockfile name; a failed regenerate aborts the merge (#3602)
