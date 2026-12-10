### Fixed

- The worktree dependency install now runs `bun install --frozen-lockfile --ignore-scripts`, so this install runs no lifecycle script of PR content on the operator's machine (#3922)
