# 3906. Spec-lint lists a forecast path match as advisory

## Status

Accepted, 2026-12-15 ([issue 3906](https://github.com/mfittko/dev-loops/issues/3906), slice r42).

## Context

`loop spec-lint` reported an `adr_required_read` finding for an accepted record that names a forecast `files=` path or a registered, matrix-cited rule ID. The grill owed one disposition per finding in its results comment. A path match is a weak signal: the record names the file as prose, and the grill and the refiner read the governing records anyway.

Observed in the v1.1.0 combined retro of issue 3753: L226 (19 to 24 dispositions per issue) and L325 (45 dispositions for a one-key `.devloops` change). The cost of a disposition line per hit outweighed the signal. Estimate, not measured: most path hits needed the same "does not apply" line.

[ADR 3782](./3782-tripwire-drops-contract-doc-trigger-and-standing-waiver.md) decision 3 already removed the L325 cost by excluding config sources such as `.devloops` from matching. The `.devloops` replay test in `test/loop/spec-lint.test.mjs` confirms that case stays empty. The code-path advisory test with `src/hit.mjs` is the regression test for this change.

## Decision

1. `loop spec-lint` reports a path match as an entry of a separate top-level `advisories` list, with kind `adr_path_match` and the same `id` and `detail` as `adr_required_read`. The list carries no disposition duty and never blocks `grill-clean`.
2. A registered rule ID cited in a valid matrix row keeps the `adr_required_read` finding and its disposition duty. A record that matches both a path and a rule ID is an `adr_required_read` finding, and its path names stay in the detail.
3. The combined-retro spec-lint step of `RELEASE-COMBINED-RETRO` is removed. It existed only to list path matches for a forecast `files=` draft.
4. Config-source paths stay excluded from matching, as [ADR 3782](./3782-tripwire-drops-contract-doc-trigger-and-standing-waiver.md) decided.

Protections that remain: rule-ID matches, the unknown, unaccepted, superseded and amended ADR citation findings, the forecast, simplest-design and recovery-row findings, and the grill and spec-authority judge reading of governing records.

## Rejected alternatives

- Delete `adr_required_read`. Rule-ID matches carry the signal.
- Drop path matches silently. An advisory keeps the record visible to the grill and the refiner.

## Consequences

A grill disposes only rule-ID hits. A governing record that names only a path reaches the grill as advisory input, so a miss would show up as a spec-authority finding, not a lint refusal.

Rollback: `git revert` of the slice PR. Trigger: a v1.2.0 combined-retro finding that a path-only governing record was missed and caused rework.
