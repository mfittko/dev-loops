# 4127. The evidence detector reads its policy config from the base branch

## Status

Accepted, 2026-12-22 ([issue 4127](https://github.com/mfittko/dev-loops/issues/4127)). Amends [4113](4113-mandatory-angle-floor-from-base.md).

Amended by [4312](4312-merge-policy-defaults-from-base.md): with a base ref name, `.pi/dev-loop/defaults` comes from the base branch too.

Amended by [4693](4693-size-budget-config-from-base.md): the size budget reads `gates.size` and `classify` from the base commit.

## Context

The gate-evidence detector loaded its policy config from the `.devloops` file on the disk of its working directory. `merge-pr` starts the detector in the caller's directory. From a PR worktree that file is the PR head's, so a PR could turn off fan-out evidence, enable light mode or drop a gate for its own merge.

## Decision

With `--base-ref-name`, the detector reads the `.devloops` layer from `origin/<baseRefName>` and uses it for every key of its policy config, including gate activation, the `sizeTiers` switch, the reviewer floor and the mandatory-angle floor. This replaces the ADR 4113 statement that activation, the `sizeTiers` switch and the reviewer floor come from the invoking checkout. A base ref that cannot be read, or a base `.devloops` that does not load, is `config_load_failed` with no fallback. A base commit without `.devloops` loads the defaults layers.

Without a base ref name, the config comes from the invoking checkout. The extension defaults come from the running toolchain and `.pi/dev-loop/defaults` from the invoking checkout's disk. The angle pool and `gates.fanout.groups` stay on the PR head, and head-declared keys do not apply to the base read.

Rejected alternatives: running the detector from the main checkout (a stale checkout still reads an old file); a new `--config-ref` flag; reading single keys from the base; a disk fallback for an unreadable base (in a PR worktree that is the PR head).

## Consequences

A PR's committed `.devloops` cannot relax the policy config that judges its own merge. Two disk reads remain:

- The size budget (`evaluatePrSizeBudget` in `scripts/loop/check-size-budget.mjs`, called by the detector) still loads `gates.size` and `classify` from the invoking checkout's `.devloops`, and its outcome feeds the inline-verdict scope decision. A committed `.devloops` change trips `config_source_touch`, so the exposure is a dirty, stale or other-branch checkout.
- `.pi/dev-loop/defaults` is read from disk and is not git-ignored. A PR that commits that file can change keys that the base `.devloops` omits, when the PR is merged from its own worktree.

A `.devloops` policy change takes effect after it reaches the base branch. The `gate-evidence` workflow and `reconcile-gate-evidence-status.mjs` pass `--base-ref-name`, so they read the base file too. The toolchain that runs the detector must be a trusted checkout.
