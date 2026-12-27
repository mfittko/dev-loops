# 4659. The cache-telemetry option is retired

## Status

Accepted, 2026-12-27 ([issue 4619](https://github.com/mfittko/dev-loops/issues/4619)).

Amends [ADR 0095](./0095-single-wave-gate-fanout.md) for the recorded cache telemetry. Every other decision of that record stays in force.

## Context

ADR 0095 keeps recorded cache telemetry as an optional measurement input under `GATE-EXEC-CACHE-TELEMETRY`. No command produces the artifact. The one production reader of the request plan uses the angles of its request groups.

## Decision

1. The option `consolidate-fanin --cache-telemetry`, the export `@dev-loops/core/loop/cache-telemetry-evidence` and the rule `GATE-EXEC-CACHE-TELEMETRY` are removed.
2. The request plan keeps gate, head, harness, prefix path, prefix hash and the request groups with model and angles.
3. Cache priming stays optional and non-semantic, as ADR 0095 states.

## Consequences

`consolidate-fanin` refuses `--cache-telemetry` as an unknown argument. A stored request plan of the old form is still read, because the reader ignores the extra fields.
