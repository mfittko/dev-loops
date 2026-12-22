# 4127. The evidence detector reads its policy config from the base branch

## Status

Accepted, 2026-12-22 ([issue 4127](https://github.com/mfittko/dev-loops/issues/4127)). Amends [4113](4113-mandatory-angle-floor-from-base.md).

## Context

The gate-evidence detector loaded its policy config from the `.devloops` file on the disk of its working directory. `merge-pr` starts the detector in the caller's directory. From a PR worktree that file is the PR head's, so a PR could turn off fan-out evidence, enable light mode or drop a gate for its own merge.

## Decision

With `--base-ref-name`, the detector reads the `.devloops` layer from `origin/<baseRefName>` and uses it for every policy key, including gate activation, the `sizeTiers` switch, the reviewer floor and the mandatory-angle floor. This replaces the ADR 4113 statement that activation, the `sizeTiers` switch and the reviewer floor come from the invoking checkout. A base ref that cannot be read, or a base `.devloops` that does not load, is `config_load_failed` with no fallback. A base commit without `.devloops` loads the defaults layers.

Without a base ref name, the config comes from the invoking checkout. The extension defaults come from the running toolchain and `.pi/dev-loop/defaults` from the invoking checkout's disk. The angle pool and `gates.fanout.groups` stay on the PR head, and head-declared keys do not apply to the base read.

Rejected alternatives: running the detector from the main checkout (a stale checkout still reads an old file); a new `--config-ref` flag; reading single keys from the base; a disk fallback for an unreadable base (in a PR worktree that is the PR head).

## Consequences

A PR cannot relax the policy that judges its own merge. A `.devloops` policy change takes effect after it reaches the base branch. The `gate-evidence` workflow and `reconcile-gate-evidence-status.mjs` pass `--base-ref-name`, so they read the base file too. The toolchain that runs the detector must be a trusted checkout.
