# 2499. A gate round consumes only the angle artifacts of its own reviewer executions

## Status

Accepted — 2026-12-22 (https://github.com/mfittko/dev-loops/issues/2499)

Amends [3909](./3909-same-round-unit-recovery.md): the replacement pass also covers a wrong execution stamp. It also amends 3909 D-H for an artifact whose angle no plan unit lists: after fan-in refuses it, the recovery is a full emission and not the replacement pass.

Amends [4082](./4082-orchestrator-round-recovery.md) D-M: a full emission is the recovery after a digest refusal and after that unlisted-angle refusal.

## Context

A gate round could consume an angle artifact that another execution overwrote or that a superseded execution wrote. A duplicate reviewer passed `verify-fresh-review-context.mjs --same-head-retry` on prefix-hash equality alone and overwrote two artifacts after fan-in and the judge had read them. A late write from a superseded reviewer passed the mtime check. A dead judge unit was re-dispatched with its old envelope, so an earlier verdict file satisfied the wait.

## Decision

- `--same-head-retry` requires `--context-path` and counts only for a unit that the keyed emit plan marks with the `same-head-retry` template key. Every other case refuses. For a unit that was not emitted as a retry, the recovery is to join the existing unit. A missing `--context-path` names a re-run with that flag, and an unreadable emit plan names a `--pending` emission.
- The fan-in ledger records `artifactDigests` (`sha256:<hex>` per consumed angle artifact, carried angles omitted). `write-gate-findings-log.mjs` recomputes them and refuses before it writes the log. The recovery is a full emission that retires the unposted round.
- Each angle artifact carries `executionIdentity`. Fan-in refuses a missing or foreign stamp, and `--pending` keeps that unit pending so the replacement pass can redo it. Carried and `blocked` artifacts are exempt. Fan-in also refuses an artifact whose angle no plan unit lists, and the recovery is a full emission.
- A dead judge unit is replaced by a new `emit-judge-work-order.mjs` emission.

## Guardrail questions (`PURPOSE-GUIDANCE-FIRST`)

1. Harm prevented: a gate verdict built on findings that another execution wrote or overwrote. A real finding can be lost without notice.
2. Recovery: the agent recovers alone. Each refusal names a command: join the unit, the replacement pass, or a full emission.
3. Would guidance and later verification do the same: no. The contract already limited the same-head retry, and a duplicate reviewer still used it. No later step can see an overwrite after fan-in.

## Consequences

A reviewer that omits the stamp costs one replacement pass. An artifact written before this change carries no stamp, so a round that spans the upgrade re-runs its units. A digest refusal costs a full re-fan. Fan-in records `artifactDigests` only with an emit plan; a ledger without the map is not checked.

Known limits:

- A crash resume that re-runs fan-in at the same head writes new digests from the current bytes, so it accepts a change made before that re-run.
- `emit-reviewer-blocked.mjs` does not receive the execution identity, so it treats a finished artifact with a foreign stamp as finished and refuses to overwrite it.
