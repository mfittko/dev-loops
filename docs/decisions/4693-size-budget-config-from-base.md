# 4693. The size budget reads its limits from the base branch

## Status

Accepted, 2026-12-27 ([issue 4693](https://github.com/mfittko/dev-loops/issues/4693)).

Amends [4127](4127-detector-policy-config-from-base.md) and [4312](4312-merge-policy-defaults-from-base.md): the size budget exception.

## Context

ADR 4127 and ADR 4312 read the merge-check policy from the PR base. The size budget was their documented exception: it read `gates.size` and `classify` from the invoking checkout, so a dirty, stale or other-branch checkout could change the size outcome of a PR.

## Decision

`evaluatePrSizeBudget` loads `.devloops` and `.pi/dev-loop/defaults` at the tip of the anchored base ref that its diff uses, not at the merge base. A stale local branch cannot supply the limits. Only the extension defaults come from the running toolchain. Every command that computes the size budget of a PR goes through this function, so the exception is removed.

A file that the base commit does not hold adds no layer. A base commit that does not resolve keeps the error of the diff step, and each caller keeps its handling of that error. A base file that cannot be read or does not load gives the outcome `block`. The diff is still measured, and there is no fallback to the disk. The recovery is to fix the file on the base branch. A PR that repairs a base config file that does not load is refused too, so the operator puts the repair on the base branch directly (an operator commit or merge outside this path). For unknown keys only, the recovery is to integrate the base into the PR head or update dev-loops when a key is new, and to delete a removed key on the base branch. An error of the extension defaults keeps its own message. A caller that passes a branch name then fetches it. `upsert-checkpoint-verdict.mjs` and `detect-checkpoint-evidence.mjs` pass `origin/<baseRefName>` when they know the base branch name. A caller without it passes the base commit id that the PR records, so for it the fix applies only after the PR head has integrated the fixed base.

Rejected alternatives: an option for the config source (every caller needs the same source); the outcome `block` for an unresolvable base commit (three callers depend on the error); refusing a difference between head and base limits (blocks a legitimate change of the limits).

## Consequences

A change of `gates.size` or `classify` takes effect after it reaches the base branch. The PR that adds or changes `gates.size.tiers.t3` is measured with the old limits, and it still trips the decision record check.

A PR that removes a config key from the schema is judged against the base file that still has the key, and it gets `block`. The order that works is a first PR that drops the key from `.devloops`, then the PR that drops it from the schema.

The base config files must be regular files with no symlinked parent directory, as ADR 4312 states for the merge checks.

`evaluateWorkingTreeSizeBudget`, which measures local work before a PR exists, still reads the checkout. The config sources of the light mode limits, the angle pool and the fan-out groups do not change.
