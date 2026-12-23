# 4113. The mandatory-angle floor comes from the base branch

## Status

Accepted, 2026-12-22 ([issue 4113](https://github.com/mfittko/dev-loops/issues/4113)).

Amended by [4127](4127-detector-policy-config-from-base.md): with a base ref name, gate activation, the `sizeTiers` switch and the other policy keys come from the base branch.

Amended by [4312](4312-merge-policy-defaults-from-base.md): with a base ref name, the base set takes `.pi/dev-loop/defaults` from `origin/<baseRefName>`, so an entry disabled in the disk file no longer removes a base mandatory angle.

Amended by [4302](4302-fanout-unit-floor-from-base.md): the base `gates.fanout` settings set a floor on the dispatch-unit count, so head `gates.fanout` settings can no longer lower it.

Amended by [4301](4301-mandatory-angle-strength-from-base.md): the persona, prompt, scope, model and tier of a base mandatory angle must resolve to the base values, so the PR head can no longer weaken them.

## Context

The gate-evidence detector took the angle contract of a PR from the PR head (issue 1972). A PR head could disable a mandatory angle, or drop its `mandatory: true` flag, and still pass the merge wrapper's gate-evidence check. A rename of a mandatory angle and its removal are the same config change at the head.

## Decision

The detector reads the config of a gate from three sources, one per key.

- Mandatory angles: the union of the base set (`origin/<baseRefName>:.devloops`) and the PR head set. A base read or load failure is `config_load_failed`, with no fallback. Without a base ref name, the base set is the invoking checkout's config.
- Angle pool and `gates.fanout.groups`: the PR head.
- Gate activation, the `sizeTiers` switch and the reviewer floor: the invoking checkout.

This reverses one statement of issue 1972: a rename of a mandatory angle no longer validates from a base that predates the rename. Renames and regroups of non-mandatory angles still validate against the head.

Rejected alternatives: the floor from the invoking checkout's disk (a PR worktree reads the head config); base mandatory angles only (loses head-added ones); the whole angle layer from the base (breaks pool renames); accepting the head contract and recording the risk.

## Consequences

A PR that renames or removes a base mandatory angle needs two PRs, as described in [merge preconditions](../../skills/docs/merge-preconditions.md). CI does not enforce angle coverage. The `gate-evidence` CI workflow and `reconcile-gate-evidence-status.mjs` also pass `--base-ref-name`, so a base `.devloops` that does not load fails them with `config_load_failed`. Head-declared keys do not apply to the base read.

Four residual risks stay open. [Issue 4113](https://github.com/mfittko/dev-loops/issues/4113) records the first three: the head can weaken a mandatory angle's prompt, persona, scope, model or tier; head `gates.fanout.mode`, `groups` and `maxAnglesPerGroup` can lower the reviewer count; and the reviewer tier bound comes from a head-written artifact. The fourth: the extension defaults and `.pi/dev-loop/defaults` layers come from the invoking checkout's disk, so an entry disabled there still removes a base mandatory angle.
