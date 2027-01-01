# 3717. A thread-mode judge pointer is exempt from the gate-coordinator rule

## Status

Accepted, 2026-12-24 ([PR 4444](https://github.com/mfittko/dev-loops/pull/4444)).

Amends [ADR 0267](./0267-short-dispatch-pointer-and-launcher-fixer-agent-type.md).

Amended by [4871](./4871-triage-before-work.md): a judge pointer whose ref names `issue_triage` is exempt from `GATE_COORDINATOR_REQUIRED` too.

## Context

[Issue 3717](https://github.com/mfittko/dev-loops/issues/3717) added a judge pass over external review threads before the fixer (`EXTERNAL-REVIEW-JUDGE-BEFORE-FIX`). The dev-loop coordinator dispatches that judge outside any gate round. ADR 0267 exempts only a judge pointer whose ref names gate `review` from `GATE_COORDINATOR_REQUIRED`.

## Decision

A judge pointer whose work-order ref names `external_threads` is exempt from `GATE_COORDINATOR_REQUIRED`, as one that names `review` is. Every other decision of ADR 0267 stays in force.

## Consequences

The agent guard allows a `judge` dispatch from the dev-loop coordinator only for an emitted pointer whose ref names `review` or `external_threads`. Lifecycle-gate judges stay with the gate coordinator (ADR 0116).
