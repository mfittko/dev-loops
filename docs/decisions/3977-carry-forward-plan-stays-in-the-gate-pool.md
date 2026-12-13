# 3977. The carry-forward plan stays in the gate's contract pool

## Status

Accepted, 2026-12-12 ([issue 3977](https://github.com/mfittko/dev-loops/issues/3977)).

Amends [ADR 0135](./0135-config-source-carry-forward-unreduced-delta.md): a config-source change forces every prior angle that is still in the gate's contract pool to re-run, and no longer every prior angle. All other decisions of ADR 0135 stay in force.

## Context

PR 3972 moved `dry` and `yagni` from the pre_approval pool to the draft pool. PR 3974 ran its prior pre_approval round before that change. At the next head the delta touched `packages/core/src/config/extension-defaults.yaml`, a config source, so the plan put all 9 prior angles into `mustRerun`. `unionMustRerunAngles` added `dry` and `yagni` from the draft pool, the emitter packed 9 angles, and `write-findings-log` refused the round: `--provenance.perAngle names angle(s) outside the configured pool for pre_approval_gate: dry, yagni`. A clean prior angle outside the pool carries the same way when the delta has no config-source path, as a consumer repo gets after a package upgrade.

## Decision

1. `resolve-angle-carry-forward.mjs` `main()` bounds the plan to `resolveGateAngleContract(config, catalogKey).pool`, tested with `checkFanoutAngleCoverage` from `@dev-loops/core/loop/gate-fanin`, the predicate the writer uses. The prior angles that feed the unit derivation, and the plan's `carried` and `mustRerun`, drop every angle outside the pool.
2. A null or empty pool keeps today's behavior. `pr-checklist` stays, because the predicate unions the synthetic fan-in angles.
3. `buildCarryForwardPlan`, `unionMustRerunAngles`, the emitter and the writer do not change. `gates.rejectForeignAngles` stays fail-closed.

Rejected: bounding the union in `unionMustRerunAngles` (it leaves a carried foreign angle and breaks the spike-pool union tests); bounding both the planner and the union; a pool input on the pure `buildCarryForwardPlan`; dropping foreign rows from the prior log (an all-foreign log hits the integrity refusal and leaves no plan); making the writer tolerate a foreign angle; a refusal in the emitter.

## Consequences

- A prior angle outside the pool neither carries nor re-runs, and an open act item of such an angle does not reopen it.
- A held lane recovers by merging main: the plan is keyed by head, and the next head gets a plan from the fixed planner.
- A consumer that names `dry` or `yagni` in its own preApproval config keeps the angle in its pool and in the plan.
