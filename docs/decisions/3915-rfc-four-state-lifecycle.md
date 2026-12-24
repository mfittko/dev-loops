# 3915. An RFC issue moves through four labeled states

## Status

Accepted — 2026-12-24 ([issue 3915](https://github.com/mfittko/dev-loops/issues/3915)).

Amends [3796](./3796-label-allowlist.md) for the default label allowlist.

## Context

An RFC body that is rewritten after reviewers read it loses the baseline they commented on. A grill on an RFC issue rewrote the proposal into an implementation spec. The source is [issue 3915](https://github.com/mfittko/dev-loops/issues/3915).

## Decision

An RFC issue has the states `draft`, `proposed`, `submitted` and `approved`, held by one `rfc:*` label. `ADR-RFC-LIFECYCLE` in the [Decision record contract](../../skills/docs/decision-record-contract.md#rfc-lifecycle) owns the editing policy and the transition authority. The loop-grill skill never rewrites the body of an RFC issue. The default `workflow.labelAllowlist` holds `rfc:draft`, `rfc:proposed`, `rfc:submitted` and `rfc:approved`.

We rejected a shared state interpreter with a write refusal, because guidance plus later review has not been shown to fail (`PURPOSE-GUIDANCE-FIRST`). We rejected a `--rfc` flag, because the title and the labels already identify an RFC issue. We rejected configuring the labels only in this repository, because a configured list replaces the default and consumers would get no RFC labels.

## Consequences

One RFC can deliver several decision records. Nothing enforces the state rules in code: review and the operator catch a slip. A repository that configures `workflow.labelAllowlist` adds the four labels itself.
