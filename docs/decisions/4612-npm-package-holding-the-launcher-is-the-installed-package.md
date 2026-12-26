# 4612. The npm package that holds the launcher is the installed package

## Status

Accepted, 2026-12-26 ([issue 4612](https://github.com/mfittko/dev-loops/issues/4612)).

Amends [0118](./0118-launcher-resolves-cli-forms.md), [3920](./3920-main-worktree-decides-the-toolchain.md) and [4257](./4257-absolute-script-path-selects-the-toolchain-root.md): the installed package of the launcher can be the npm package that holds it.

## Context

Dispatch pointers and role templates name `dev-loops-run`. A Pi install from npm put no such command on `PATH`. The launcher, run from the npm package, looked only for a source checkout and for the plugin's `node_modules/dev-loops`, and exited 3.

## Decision

1. When the package that holds the launcher is named `dev-loops`, has `scripts/` and lies directly in a `node_modules` folder, it is the installed package. The binary-location walk-up is then skipped. An absolute script path inside this package is accepted as for the plugin's installed package.
2. A checkout above the working directory still wins under the trust rule of 3920.
3. The Pi extension puts the package's `.claude/bin` first on `PATH` once at load. Codex users do the same by hand (see the README).

A launcher file which a caller starts inside a foreign package runs that package. No trust is gained, because the caller already runs that file.

## Rejected alternatives

- A `dev-loops-run` bin entry: a global install would come before the launcher of the Claude plugin on `PATH`.
- A `node <package>/scripts/...` command form for Pi: the templates and the role gates would change.
