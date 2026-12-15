# 2332. Carry-aware fan-out groups

## Status

Accepted, 2026-12-15 ([issue 2332](https://github.com/mfittko/dev-loops/issues/2332)).

Builds on [ADR 0336](./0336-findings-log-is-the-posted-verdict-marker.md) and [ADR 3972](./3972-ship-the-size-tier-and-move-dry-and-yagni-to-draft.md) without amending either. Their decisions stay in force.

## Context

Carry-forward keeps a base unit whole. A unit carries only when every angle in it carries. The shipped `process` group held `scope` with the always-run and mandatory angles `pr-description`, `gate-evidence` and `pr-checklist`. On a docs-only head bump those angles re-run, so `scope` re-ran with them. `coverage` was an auto-chunked leftover and shared a unit with arbitrary angles, which made its carry depend on the chunking.

ADR 3972 records that the 24-angle draft pool fills the single-wave capacity of 5 units of 5 angles exactly when no size tier applies. A regroup must keep that fit.

## Decision

1. `process` becomes `[pr-description, gate-evidence, pr-checklist]`. It holds only always-run and mandatory angles.
2. `correctness-input` becomes `[correctness, input-validation, scope, threat-model, coverage]`. It holds only code angles.
3. `determinism-state` and every other shipped group stay as they are.
4. Rule: a shipped base unit never holds both a code angle and an always-run or mandatory angle.
5. The full 24-angle draft round (gate:full, no size evidence) packs into one wave of at most 5 units with no `GATE-EXEC-FANOUT-CAPACITY` refusal, for the shipped catalog and for this repository. The tests in `test/github/fanout-single-wave.test.mjs` run the unfiltered pool.

## Consequences

- A docs-only delta carries the code angles whole and re-runs the doc and always-run angles. `test/github/resolve-angle-carry-forward.test.mjs` asserts that no code angle re-runs with the reason `base_unit_rerun`.
- `coverage` now carries or re-runs together with `correctness`, `input-validation`, `scope` and `threat-model`.
- The shipped catalog and this repository's pool still pack into one wave with `coverage` excluded through `excludeAngles`. A pool that grows `docs-surface` to 4 angles (for example by adding `docs`) and then disables a `correctness-input` or leftover angle leaves units of 5, 5, 4, 4, 2, 2, 2 and refuses with `GATE-EXEC-FANOUT-CAPACITY`. Disabling an angle of `docs-surface`, `process`, `determinism-state` or `design-simplicity`, or raising `gates.fanout.maxConcurrent`, restores the fit (the remedy of ADR 3972).
- Rollback: restore the earlier group lists in `packages/core/src/config/extension-defaults.yaml`.
