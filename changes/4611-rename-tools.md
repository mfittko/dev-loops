### Changed

- Checks, path lists and `dev-loops` commands also read scripts that a source checkout holds as `.mts` files (#4611)
- Shipped instruction text starts a script as `node <dev-loops-package-root>/scripts/<path>.mjs` (#4611)
- The `gate-evidence` workflow runs its scripts through the launcher of the default branch (#4611)
