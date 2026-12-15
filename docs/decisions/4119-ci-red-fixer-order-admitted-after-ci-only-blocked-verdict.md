# 4119. A --ci-file fixer order is admitted after a verdict blocked only by ci

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice x1).

Amends [3057](3057-blocked-by-next-steps-and-unmet-row-findings.md) (the record is numbered by its PR, because issue 3906 already owns a record): the `blocked_without_findings` refusal no longer applies to a `--ci-file` order whose posted verdict is blocked by `ci` alone.

## Context

[ADR 3057](3057-blocked-by-next-steps-and-unmet-row-findings.md) made `emit-fixer-work-order.mjs` refuse a fix round with `blocked_without_findings` when the posted verdict's `blockedBy` holds no `findings` cause. The `ci` step of `BLOCKED_BY_OPERATOR_STEPS` already names the `ci_red` fixer route (`fix_ci_failure`) for failing CI.

A `--ci-file` order that also carries `--act-list-file` sets `guardFile`, so the guard ran on it. After a verdict blocked only by `ci` with failed CI, that order was the route the `ci` step names, and the guard refused it. A `--ci-file` order alone has no `guardFile` (`admitFixerSources`), so it never reached the guard and had no dead end.

Observed: the dead end exists by reading the code path only. The retro records hold no count of this refusal. Estimate, not measured: the case is rare.

## Decision

1. `decideFixerRoundAuthority` skips the `blocked_without_findings` refusal when the source is a `--ci-file` order and `blockedBy` is exactly `["ci"]`.
2. `ci` mixed with another no-findings cause, and every other no-findings cause, still refuse for every source.
3. The `ci` step text is unchanged: it already names `fix_ci_failure`.

## Rejected alternatives

- Skip the refusal for any `blockedBy` that holds `ci`. A mixed `size_budget` or `unticked_checkboxes` cause still has no fixer step.
- Ship only a test that concludes no dead end. The combined order does reach the guard.

## Consequences

The round caps and the `verdict_not_posted` read check still run on the admitted order.

The admitted act list holds only items the poster counted closed (deferred or declined), so the fixer fixes the CI failure. The `ci` cause most likely comes from CI pending at post time. The mixed-cause refusal stays. This departs from the spec wording "holds `ci`" by using exactly `["ci"]`, because a mixed cause has no fixer step.

Rollback: `git revert` of the slice PR. Trigger: a retro finding that a `--ci-file` order after a ci-only blocked verdict looped without CI progress.
