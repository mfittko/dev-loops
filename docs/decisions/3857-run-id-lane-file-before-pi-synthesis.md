# 3857. Pi lane writers use the run-context file before session synthesis

## Status

Accepted — 2026-12-20 ([issue 3857](https://github.com/mfittko/dev-loops/issues/3857))

Amends [ADR 0292](./0292-run-id-from-worktree-run-context-and-join-heartbeat.md) for decision item 1: Pi lane writers prefer the lane file to session synthesis, but claimants prefer their own session identity to the lane file. Item 2's startup persistence follows that exception on Pi.

## Context

In [issue 3857](https://github.com/mfittko/dev-loops/issues/3857), Pi descendants had distinct session ids and resolved those ids ahead of the linked worktree's lane file. They could not heartbeat or assert the coordinator's runner claim.

## Decision

For Pi writers, environment carriers keep precedence, then the run-context file at the linked-worktree root wins over native Pi synthesis. Native Codex and Claude Code resolution stay unchanged.

With no carrier, startup `--claim` and runner-coordination `claim` or `takeover` without `--run-id` use the Pi claimant's own session identity ahead of the lane file. This applies to foreground sessions admitted by startup and does not change async eligibility. The runner-coordination commands do not publish a file. PR startup confirms the acquired claim under the PR lock and holds the lock while it publishes and heartbeats the prepared lane file. Linked-issue startup checks for a foreign owner under the same lock without taking or refreshing the PR claim. A foreign-owner refusal leaves both records unchanged. Repeating startup in the same Pi session reuses the matching file.

## Consequences

Pi descendants can confirm and refresh the coordinator's claim without an injected environment variable. A competing Pi coordinator still receives `active_run_exists` instead of refreshing the incumbent's identity. Runner claim timing and the stale window do not change.
