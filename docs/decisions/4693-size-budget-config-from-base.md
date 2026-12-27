# 4693. The size budget reads its limits from the base branch

## Status

Accepted, 2026-12-27 ([issue 4693](https://github.com/mfittko/dev-loops/issues/4693)).

Amends [4127](4127-detector-policy-config-from-base.md) and [4312](4312-merge-policy-defaults-from-base.md): the size budget exception.

## Context

ADR 4127 and ADR 4312 read the merge-check policy from the PR base. The size budget was their documented exception: it read `gates.size` and `classify` from the invoking checkout, so a dirty, stale or other-branch checkout could change the size outcome of a PR.

## Decision

`evaluatePrSizeBudget` loads `.devloops` and `.pi/dev-loop/defaults` from the base commit of its diff. It uses the same anchored ref as the diff, so a stale local branch cannot supply the limits. Only the extension defaults come from the running toolchain. Every command that computes the size budget of a PR goes through this function, so the exception is removed.

A file that the base commit does not hold adds no layer. A base commit that does not resolve keeps the error of the diff step, and each caller keeps its handling of that error. A base file that cannot be read or does not load gives the outcome `block`. The diff is still measured, and there is no fallback to the disk. The recovery is to fix the file on the base branch and to fetch it.

Rejected alternatives: an option for the config source (every caller needs the same source); the outcome `block` for an unresolvable base commit (three callers depend on the error); refusing a difference between head and base limits (blocks a legitimate change of the limits).

## Consequences

A change of `gates.size` or `classify` takes effect after it reaches the base branch. The PR that adds or changes `gates.size.tiers.t3` is measured with the old limits, and it still trips the decision record check.

`evaluateWorkingTreeSizeBudget`, which measures local work before a PR exists, still reads the checkout. The config sources of the light mode limits, the angle pool and the fan-out groups do not change.
