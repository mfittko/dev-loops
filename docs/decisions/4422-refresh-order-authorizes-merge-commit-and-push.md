# 4422. The orchestrator's base-refresh order authorizes one merge commit and push

## Status

Accepted, 2026-12-23 ([issue 4422](https://github.com/mfittko/dev-loops/issues/4422)).

Amends [ADR 4045](./4045-worker-instruction-and-coordinator-focus.md): decision items 1 and 3, the author of the instruction file and the authority an instruction widens, for the base-refresh order only.

## Context

A one-line PR whose branch fell behind `main` cost a full coordinator run at merge time, although the base refresh was clean. On 2026-12-23 the operator decided that the main agent stays read-only for git, so a short developer worker runs the refresh. ADR 4045 names the coordinator as the author of the instruction file and states that an instruction widens no path, role or validation authority. A developer order has no push of its own.

## Decision

1. The orchestrator authors the instruction file of the base-refresh order. Its text is fixed by `MAIN-AGENT-BASE-REFRESH-WORKER`.
2. That instruction authorizes the merge commit and the push of `scripts/loop/refresh-pr-base.mjs`, and nothing else. The developer template states the limit.

Rejected: the orchestrator runs the script itself, because the main agent stays read-only for git. A new fixer source or a new refresh role, because each changes much more surface for one command.

## Consequences

A clean base refresh needs no coordinator. The limit is guidance in the developer template and the contract, with no new check. Every other instruction keeps the limits of ADR 4045.
