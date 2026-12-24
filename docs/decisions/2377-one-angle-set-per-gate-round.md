# 2377. Keep one angle set per gate round

## Status

Accepted, 2026-12-24 ([issue 2377](https://github.com/mfittko/dev-loops/issues/2377)).

Amends [ADR 3784](./3784-delete-judge-track-recurrence-escalation-and-copilot-strict-mode.md) for the clause that keeps `angles` and `groups` in the dispatch output. All other decisions of that record stay in force.

## Context

`resolve-gate-dispatch.mjs` printed a second angle set. It saw file kinds only, so it differed from the `resolvedAngles` that `write-gate-context.mjs` persists. No script or agent template read it, and reviews that used it ran too few angles. The script also measured the two-dot `base..head` diff, so a base that moved changed the dispatch mode.

Source: [issue 2377](https://github.com/mfittko/dev-loops/issues/2377).

## Decision

1. `resolve-gate-dispatch.mjs` and `resolveReviewProportionality` return no `angles` and no `groups`. The round's angle set and grouping are `resolvedAngles` and `fanout.groups` of the gate context.
2. With `--base` and `--head`, `detectScope` and the dispatch script measure `base...head`. Refs without a merge base give `scope_detection_failed`.
3. The `rawFilesChanged` and `rawLinesChanged` counts are deleted.

ADR 0071 and its amendments stay in force: `resolveReviewProportionality` keeps mode and floor ownership.

Rejected: printing the persisted set from the dispatch script (it lacks the inputs, and nothing reads it), keeping both sets with documentation (the wrong set stayed in use), and adding a check that compares them (one set needs no comparison).

## Consequences

A gate round has one angle set and one diff range. A caller that needs the angle set before a gate context exists has no preview from the dispatch script.
