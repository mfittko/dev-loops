# 0226. The CLI delegates gate, loop and pr to the source checkout

## Status

Accepted — 2026-11-02 ([issue 2662](https://github.com/mfittko/dev-loops/issues/2662))

Amends nothing. It extends the intent of [0118](./0118-launcher-resolves-cli-forms.md) from the launcher to the bare `dev-loops` binary.

Amended by [3920](./3920-main-worktree-decides-the-toolchain.md): the delegation target and its trust statement follow the main-worktree trust rule.

## Context

A bare `dev-loops` binary on PATH can be older than the dev-loops checkout it runs in. The older CLI does not know a newer `.devloops` key, so it drops the `.devloops` layer and fails closed with a config load error (`CONFIG-LOAD-FAIL-CLOSED`) that the flow could not tell apart from a real config defect. The installed CLI also rejects flags it does not know.

## Decision

- For the `gate`, `loop` and `pr` categories, `cli/index.mjs` finds the nearest `dev-loops` checkout above the working directory. When that checkout is not the running CLI's root, the CLI spawns the checkout's `cli/index.mjs` with the same argv and working directory, and returns its exit status.
- The child runs with `DEVLOOPS_CHECKOUT_DELEGATED=1`. A non-empty variable disables delegation, so the checkout CLI never delegates again.
- The CLI writes a stderr notice only when the installed and checkout versions differ. When the checkout CLI does not start, the CLI exits 1 with a `cli_version_skew` line that names the `dev-loops-run --repo-root` rerun command. The `cli_version_skew` token names a start failure of the checkout CLI. It also appears when the installed and checkout versions are equal and only the roots differ.
- Other categories (`doctor`, `--version`, top-level help) run in the installed CLI.

Rejected: refusing to run on a version skew. The checkout code is the intended code, so running it gives the operator the right behavior without a manual rerun.

## Consequences

An installed CLI behind a checkout gives the checkout's gate and loop behavior. A run outside any checkout is unchanged. The rule is `CLI-CHECKOUT-DELEGATION` in the artifact authority contract.

Running a `gate`, `loop` or `pr` command inside a tree whose `package.json` declares the name `dev-loops` executes that tree's `cli/index.mjs` with the caller's environment, credentials included. The operator treats such a tree as trusted code, the same trust `dev-loops-run` already applies. `DEVLOOPS_CHECKOUT_DELEGATED=1` disables delegation. An opt-in gate would break AC2, which requires delegation without one.
