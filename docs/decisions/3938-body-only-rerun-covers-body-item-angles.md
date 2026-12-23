# 3938. The scoped body-only retirement also re-runs the angles of PR-body act items

## Status

Accepted — 2026-12-23 ([issue 3938](https://github.com/mfittko/dev-loops/issues/3938)). Amends [0271](./0271-body-only-cap-round-exit.md) for the set of units the scoped body-only retirement re-runs.

## Context

Every reviewer work order binds the round-bound `pr-body` read, so any angle can cite the PR body. The scoped retirement re-ran only the units that hold a `readsPrBody` angle. An angle outside that set can hold an open `remedyKind: "pr_body"` act item. Its unit kept its artifacts, so the stale finding reached the next fan-in and the judge had to reject it.

## Decision

- The scoped body-only retirement also retires and re-runs each dispatch unit that holds an angle of an open `remedyKind: "pr_body"` act item of the superseded findings log. Angles match by base angle name, without case.
- The retirement still requires at least one unit with a `readsPrBody` angle, so `loop gate-coordination` and the emitter keep the same body-only decision.
- We reject a re-run of every unit, because it reverses the cost decision of ADR 0256 and ADR 0257. We reject `readsPrBody: true` on `holistic` and `docs` in the shipped defaults, because a consumer config or another angle keeps the defect.
- We reject a text match on carried findings, because it is not deterministic.

## Consequences

A PR-body fix re-runs one more unit for each angle outside the `readsPrBody` set that held a PR-body act item. A finding that the judge rejected or deferred is no open act item and adds no unit.
