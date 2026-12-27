# 3920. The main worktree decides which checkout supplies the toolchain

## Status

Accepted — 2026-12-10 ([issue 3920](https://github.com/mfittko/dev-loops/issues/3920))

Amends [0118](./0118-launcher-resolves-cli-forms.md) for step 1 of the launcher resolution order.

Amends [0117](./0117-self-hosting-gates-run-the-review-root-toolchain.md) for the toolchain that `--repo-root` selects.

Amends [0226](./0226-cli-delegates-gate-loop-pr-to-source-checkout.md) for the delegation target and its trust statement.

Amended by [4257](./4257-absolute-script-path-selects-the-toolchain-root.md): an absolute script path selects its own toolchain root under the same trust rule.

Amended by [4612](./4612-npm-package-holding-the-launcher-is-the-installed-package.md): the npm package that holds the launcher is the installed package and skips the binary-location step.

## Context

The launcher `.claude/bin/dev-loops-run` runs the code of the nearest directory above its working directory whose `package.json` is named `dev-loops` and that has a `scripts/` directory. `--repo-root <dir>` sets that working directory. The gate tooling passes a PR worktree as `--repo-root`. A PR author controls that worktree, so a PR in another repository could imitate a dev-loops checkout and run its own scripts with the reviewer's credentials. The CLI delegation of 0226 has the same gap for `gate`, `loop` and `pr`, because Pi runs commands with the PR worktree as the working directory.

0117 and 0226 accepted on purpose that a dev-loops tree the operator works in runs its own code. They did not consider a PR worktree of another repository.

## Decision

- The launcher (step 1 and step 2 of its resolution order) and `findSkewedCheckout` in `cli/index.mjs` apply one trust rule to each candidate directory of the walk-up.
- A candidate whose `.git` is a directory is a main worktree and is honored.
- A candidate whose `.git` is a regular file is a linked worktree. It is honored only when the main worktree of its repository has a `package.json` named `dev-loops` and a `scripts/` directory. The main worktree is the parent of the common git directory that `<gitdir>/commondir` names. The real path of its `.git` must equal that common directory.
- Every other candidate is skipped: a subdirectory of a worktree, a linked worktree of another repository, a tree outside git and a submodule. A skipped candidate gets one stderr line that names it, and the walk continues upward. The order ends at the installed package as before.
- The rule reads files only. It reads no git configuration and no `GIT_*` variable, and it starts no process. PR content cannot add or change a `.git` entry, so it cannot forge an input.
- The launcher cannot import the core package, so the rule exists in two copies, each with the same test cases.

The operator decided this rule on 2026-12-10. Rejected: anchoring trust to the repository that holds the launcher binary, because a contributor in a dev-loops clone would lose the clone's code and the CLI would have no rule. Rejected: fixing the launcher only, because Pi runs the bare CLI. Rejected: an `origin` remote name check, a `git worktree list` call and an opt-in switch that restores the old behavior.

## Consequences

A PR of another repository cannot select the toolchain through `--repo-root` or through the working directory. A linked worktree of a dev-loops repository still runs its own toolchain (0117), because its main worktree is a checkout. Every main worktree on disk is trusted, including the operator's own clone of a repository whose default branch imitates dev-loops. A dev-loops tree outside git, with a separate git directory, as a worktree of a bare repository or as a submodule runs the next resolved root. The rule is `CLI-CHECKOUT-DELEGATION` in the artifact authority contract.
