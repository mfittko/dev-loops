# 4654. Delete the dormant queue driver; `queue run` has no effect

## Status

Accepted, 2026-12-27 ([issue 4619](https://github.com/mfittko/dev-loops/issues/4619)).

Supersedes [ADR 0040](./0040-queue-driver-dormant-nextup-live.md).

Amends [0069](./0069-claude-harness-fanout-concurrency-clamp.md): `planDispatchRetry` is deleted.

Amends [0083](./0083-raise-claude-fanout-concurrency-cap-to-4.md): the retry helper that it names is deleted.

Amends [0095](./0095-single-wave-gate-fanout.md): if 429s rise, start fewer runners at the same time, because no command reads `queue.maxParallel`.

## Context

ADR 0040 kept the autonomous queue driver unwired. No caller passed an orchestrator, so `queue run` always ended without an effect, while the driver code and its tests still had to be read, tested and typed. On 2026-12-27 the operator answered "Smaller queue run (Recommended)": `queue run` and the tracker layer lose the parts that nobody calls, and the commands stay. ADR 0069 added `planDispatchRetry` so that the retry schedule did not depend on prose, but no command offered the function, so agents still followed the prose.

## Decision

1. The queue driver, the local queue state, the board membership reconcile and the queue Next Up resolver are deleted, with their package exports.
2. `queue run` stays. It checks its options and prints a constant no-op result (`reason: "no-orchestrator"`). It exits 0, or 1 for a wrong option. It reads no board and writes no file.
3. The GitHub Projects `Next Up` column stays the live, fail-closed pickup source, resolved by `scripts/projects/resolve-active-board-item.mjs`. Backlog is never pulled automatically.
4. `planDispatchRetry` is deleted. The three repeat delays of `GATE-EXEC-DISPATCH-RETRY-BACKOFF` are contract prose.

## Consequences

`.pi/dev-loop-queue.json` has no reader. The queue-mode SPEC is a historical record. An autonomous queue driver is a new feature and needs a new record.
