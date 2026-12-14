# 4033. The coordinator runs the base refresh on resolve_merge_conflicts

## Status

Accepted, 2026-12-14 ([issue 4033](https://github.com/mfittko/dev-loops/issues/4033)).

Amends [0274](0274-coordinator-round-boundary-handback.md) for the hand-back packet and its refusals. Amends [0325](0325-coordinator-continues-at-routine-boundaries.md) for the stop cases.

## Context

A coordinator handed back at `resolve_merge_conflicts` without trying the routine base refresh. Most of those stops were clean merges that `resolve-pr-conflicts.mjs --push` finishes in one run.

## Decision

On every `resolve_merge_conflicts`, the coordinator runs `dev-loops-run scripts/loop/resolve-pr-conflicts.mjs --push` from the lane worktree. A successful run waits for CI, re-runs `loop gate-coordination` and continues. A fail-closed run hands back with `resolverResult` and `recovery`. `validateCoordinatorHandback` refuses a hand-back at `resolve_merge_conflicts` below `ROUTINE_BOUNDARY_CAP` unless `resolverResult` is `{ ok: false, error }` with a non-empty `error` and the packet carries a non-empty `recovery` (`base_refresh_not_run`). At the cap, the packet needs neither. The refresh is not a routine boundary. `ROUTINE_NEXT_ACTIONS`, `ROUTINE_BOUNDARY_CAP` and the resolver's conflict rules do not change.

## Rejected alternatives

- Adding `resolve_merge_conflicts` to `ROUTINE_NEXT_ACTIONS` would count a refresh against the cap and hide a real conflict stop.

## Consequences

- A clean refresh no longer ends the run.
- A hand-back at a real conflict or an operational failure carries the resolver output and a recovery.
- No Git command is added. The resolver runs a normal merge and a plain push.
