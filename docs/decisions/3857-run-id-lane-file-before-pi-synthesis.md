# 3857. Pi lane writers use the run-context file before session synthesis

## Status

Accepted — 2026-12-20 ([issue 3857](https://github.com/mfittko/dev-loops/issues/3857))

Amends [ADR 0292](./0292-run-id-from-worktree-run-context-and-join-heartbeat.md) for decision item 1: lane writers prefer the lane file to Pi session synthesis, but startup claims prefer the claimant's own synthesized id. Item 2's startup persistence follows that exception on Pi.

## Context

In [issue 3857](https://github.com/mfittko/dev-loops/issues/3857), Pi descendants had distinct session ids and resolved those ids ahead of the linked worktree's lane file. They could not heartbeat or assert the coordinator's runner claim.

## Decision

For Pi writers, environment carriers keep precedence, then the run-context file at the linked-worktree root wins over native Pi synthesis. Native Codex and Claude Code resolution stay unchanged.

Startup `--claim` uses the Pi session synthesis ahead of the lane file when no carrier is set. PR startup persists a new synthesized id only after the runner claim succeeds; a refusal leaves the incumbent's lane file and claim unchanged. Repeating startup in the same Pi session reuses the matching file.

## Consequences

Pi descendants can confirm and refresh the coordinator's claim without an injected environment variable. A competing Pi coordinator still receives `active_run_exists` instead of refreshing the incumbent's identity. Runner claim timing and the stale window do not change.
