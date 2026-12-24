# 4173. Simplest-first applies from the Recommendation on in a stretch spike

## Status

Accepted, 2026-12-24 ([issue 4173](https://github.com/mfittko/dev-loops/issues/4173)).

Amends [ADR 3212](./3212-simplicity-first-every-role.md) for the scope of `DESIGN-SIMPLEST-FIRST` in a spike with a stretch target.

## Context

The operator can give a spike a stretch target on request, so that the spike looks for a large gain. ADR 3212 binds `DESIGN-SIMPLEST-FIRST` to every role and names no exception for a spike.

## Decision

In a spike with a stretch target, `DESIGN-SIMPLEST-FIRST` applies from the Recommendation on. A graduated plan follows the rule unchanged. The rule paragraph in [Structural quality](../../skills/docs/structural-quality.md) states this scope. Every other decision of ADR 3212 stays in force.

## Consequences

The change is prose only. No rule ID, registry entry, config key or script changes. A spike without a stretch target works as before.
