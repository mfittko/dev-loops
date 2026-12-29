# 4754. An unjudged minor finding of an inline round never blocks

## Status

Accepted, 2026-12-29 ([issue 4754](https://github.com/mfittko/dev-loops/issues/4754)).

Amends [ADR 0251](./0251-soft-round-cap.md), decision 2, as amended by [ADR 0288](./0288-open-act-list-routes-to-the-fixer.md), [ADR 0345](./0345-a-question-never-blocks.md) and [ADR 3793](./3793-one-round-ceiling-replaces-the-cap-clear-machinery.md): for an `inline_single_agent` round.

## Context

An `inline_single_agent` round runs no judge. From the cap round on, `pastCapBlockers` read each of its findings as a closed finding without a disposition, so a `nit` composed `blocked` while the same finding posted `clean` below the cap. The lane then needed a new commit for a finding that nobody had to fix.

## Decision

1. The verdict poster leaves a finding out of the cap blocker input when the finding comes from a findings ledger with `executionMode: inline_single_agent`, has no judge disposition, has the severity `medium`, `low`, `nit` or `question`, and is not `failOpen: true`.
2. A `high` and a fail-open finding of an inline round still block. A security angle gets no separate rule, because decision 3 of ADR 0251 binds security blocks to the severity `high`.
3. A finding from `--findings-json`, a fan-out ledger and a ledger without `executionMode` keep the earlier behavior.

## Consequences

An inline round posts the same verdict at and past the cap as below it for minor findings. The round count, the ceiling and `pastCapBlockers` do not change.
