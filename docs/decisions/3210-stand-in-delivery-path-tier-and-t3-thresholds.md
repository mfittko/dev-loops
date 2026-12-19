# 3210. Stand-in delivery: a path tier, honored t3 thresholds and three more tripwire fields

## Status

Accepted, 2026-12-07 ([issue 3210](https://github.com/mfittko/dev-loops/issues/3210)).

Amends [ADR 0071](./0071-review-proportionality-non-overridable-floors.md) for the diff-class tier match set and the risk-path floor: a tier may match by path, and a path tier also misses on a risk path. The floors themselves stay unchanged.

Amends [ADR 0154](./0154-pr-create-refuses-oversize-before-creation.md) for the size budget thresholds: the `t3` tier thresholds are honored by the size budget. `pr create` keeps the default-tier `waiverLoc` for its refusal.

Amended by [ADR 3783](./3783-logical-decomposition-size-escalation.md): the stand-in gate plan reads the class of each slice from `Class per slice` alone, and `Size per class` leaves the required list. The same record removes the `pr create` size refusal, so the `waiverLoc` refusal clauses ("`pr create` keeps the default-tier `waiverLoc` for its refusal" and "A disposable slice stays under `default.waiverLoc` at `pr create`") no longer apply.

Amends [ADR 0052](./0052-adr-tripwire-fail-closed.md) for the `devloops-proportionality` field list: three more fields join it. The fail-closed ADR-or-waiver rule stays in force unchanged.

## Context

A consumer repository often holds a refined issue whose dependencies are not built yet. Building it as written pulls deferred work forward, and shrinking it loses the target design. The stand-in delivery mode ships a stand-in behind a contract (Branch by Abstraction) and keeps the full gate for durable and seam work. Only disposable code (UI, leaf screens, glue) takes a light gate and a larger size budget.

dev-loops does no semantic detection of that class. The repository declares the disposable globs in `.devloops`, and existing mechanisms read them.

## Decision

1. A diff-class tier (`gates.<gate>.tiers`) accepts an optional `match.paths` glob list. The tier matches only when every changed file sits inside those globs. A tier without `paths` matches as before.
2. A path tier misses when the diff touches a risk path: the `RISK_PATH_DENYLIST_DEFAULT` floor or a `localImplementation.lightMode.riskPaths` glob, also when light mode is disabled. A diff that edits a dev-loop config source already misses every tier (`config_source_delta`), so the first PR of a stand-in, which adds the globs, runs the full gate. A miss selects the normal angle set. Nothing lowers the gate: the `gate:full` label and the ADR 0071 floors stay in force.
3. `gates.size.tiers.t3` accepts `softLoc` and `waiverLoc`. When every logic LOC of the diff falls in `t3`, a configured value replaces the matching `default` threshold. A diff with any logic LOC outside `t3` uses the `default` thresholds on the whole diff. `absoluteHardLoc` stays unwaivable for every tier. `t1` thresholds and a `t3` `sliceHardLoc` stay unsupported.
4. A change to `gates.size.tiers.t3`, `gates.draft.tiers` or `gates.preApproval.tiers` in `.devloops` trips the ADR tripwire as `devloops-proportionality`. Widening the light path through `.devloops` then needs an ADR or an `adr-tripwire:allow` waiver, and a standing merge authorization alone cannot widen it. The tripwire scans the `.devloops` family only. The same keys set in `.pi/dev-loop/defaults.*` take effect through `loadDevLoopConfig` and sit outside the tripwire.
5. The loop-grill skill refuses `grill-clean` on a stand-in issue whose body lacks a complete `## Gate plan` section.

## Rejected alternatives

- A new gate class resolver with a plan-hash approval record. It duplicates `resolveGateTier`, `config_source_delta` and the tripwire, and adds persisted state.
- A `delivery.standIns` opt-in key. Declaring the globs already opts in.
- A new `spike` size tier. It duplicates `t3` and clashes with spike mode.
- `gates.spike.tiers` on the tripwire list. It accepts `match.paths`, but a spike PR carries a no-merge marker ([ADR 0293](./0293-spike-pr-skips-the-pre-creation-size-refusal.md)), so its tiers never widen a merged light path.
- An `externalChecks` key. The repository CI runs boundary commands and `requireCi` blocks on failure.
- A waiver line instead of this record. `ADR-OVER-WAIVER` asks for the record when a change alters an accepted decision.

## Consequences

A repository that sets neither `match.paths` nor `t3` thresholds sees no change. This repository's `.devloops` sets neither. A repository that opts in pays one ADR or waiver for each change to the disposable globs and keeps the full gate for every path outside them.

`pr create` (`PRE-PR-SIZE-CHECK`), `LOCAL-DEV-SIZE-STOP` and `PLAN-SIZE-BAND` keep the default-tier thresholds. A disposable slice stays under `default.waiverLoc` at `pr create`, and its gate-plan class is its `PLAN-SIZE-BAND` split assessment. The `t3` thresholds apply to the size budget gate only.
