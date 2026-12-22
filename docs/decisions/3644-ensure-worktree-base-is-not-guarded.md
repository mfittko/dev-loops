# 3644. Keep `ensure-worktree --base` out of the default-branch guard

## Status

Accepted, 2026-12-22 ([issue 3644](https://github.com/mfittko/dev-loops/issues/3644)). Amends [0044](./0044-default-branch-guard-hooks.md): an explicit `--base` is no longer a guarded branch.

## Context

ADR 0044 guards the repo's own default branch and also an explicit `--base` that differs from it. The hooks are shared by every worktree of the repository. A lane that passed `--base origin/<lane-branch>` to create a review worktree for its own PR then had pushes to that lane branch refused ([issue 3644](https://github.com/mfittko/dev-loops/issues/3644)).

## Decision

We guard the repo's own default branch only (`origin/HEAD`). `--base` selects the start point of a new worktree and does not change which branches the hooks guard.

- A stacked non-default base is no longer guarded.
- No caller fills the explicit slot of the installer. The next install clears a branch that an earlier `--base` call wrote there.
- A guarded `.devloops` `workflow.baseBranch` that differs from `origin/HEAD` is dropped by the next install.
- An unset `origin/HEAD` leaves the default branch unguarded, unless an earlier install recorded it. `git remote set-head origin --auto` and a new `ensure-worktree` call restore the guard.

Rejected: loading `.devloops` in `ensure-worktree` to guard a configured `workflow.baseBranch`, because the script is config-agnostic and a later base-free call already dropped that guard. Rejected: guarding `--base` unless a worktree has that branch checked out, because pushes to a lane branch come from any worktree.

## Consequences

Pushes and commits to a stacked or lane branch are not refused. A repository whose working base differs from `origin/HEAD` has no local hook on that base. The unused explicit slot stays in the installer.
