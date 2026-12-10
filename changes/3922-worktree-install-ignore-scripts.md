### Fixed

- The worktree dependency install now runs `bun install --frozen-lockfile --ignore-scripts`, so lifecycle scripts of PR content never run on the operator's machine (#3922)
