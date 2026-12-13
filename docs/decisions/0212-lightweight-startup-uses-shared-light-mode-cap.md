# 0212. Lightweight startup eligibility uses the shared light-mode cap

## Status

Accepted — 2026-10-29 ([issue 2985](https://github.com/mfittko/dev-loops/issues/2985)).

Amends ADR 0211 (light mode scope uses weighted logic LOC and a non-doc file count). It replaces the 0211 consequence that lightweight startup eligibility still reads raw counts. Every other 0211 decision stays in force.

Amended by [ADR 3783](./3783-logical-decomposition-size-escalation.md): the lightweight eligibility test is `outcome !== "pass"`, and a size-unavailable `escalate` keeps startup ineligible.

## Context

ADR 0211 moved the gate dispatch light-mode cap to weighted logic LOC and a non-doc file count. Lightweight startup eligibility kept comparing raw line and file counts, so one change could pass one check and fail the other.

## Decision

- Lightweight startup eligibility calls the shared `lightModeCapState` helper, the same one `resolveGateDispatchMode` calls. Startup measures the base-to-working-tree diff for weighted LOC.
- The `eligibleForLightMode` field of `scripts/loop/detect-change-scope.mjs` is informational and still reads raw counts.
- The floor for a touched dev-loop config source (`config_source_touch`) applies at gate dispatch and at startup, because the head config's `classify` rules feed both cap inputs.
- Renames count both endpoints, because the name list comes from a `--no-renames` diff.
- Startup eligibility fails closed with `size_outcome_unavailable` when the weighted LOC is missing, the size capture fails, the size outcome is `block` (for example substantial unclassified source reads 0 logic LOC), or the changed-file read fails (gate dispatch reports the last case as `changed_files_unavailable`). The gate dispatch CLI reaches the same state for a `--base`-only run, where the three-dot size reader cannot measure the working tree.

## Consequences

- Startup and gate dispatch agree on the over-cap decision, the `config_source_touch` floor and the unmeasurable-size floor for the same diff. The risk-path and the remaining size-outcome floors stay gate-only.
- A failed size capture sends startup to the non-lightweight path instead of guessing from raw counts.
