# 3857. Pi descendants use the lane coordinator's run id

## Status

Proposed

Amends [ADR 0292](./0292-run-id-from-worktree-run-context-and-join-heartbeat.md): run-id resolution and startup persistence (items 1 and 2).

## Context

A Pi async child has its own session id. Gate writers nested under a lane coordinator synthesized their own run id and lost ownership of the coordinator's runner claim ([issue 3857](https://github.com/mfittko/dev-loops/issues/3857)).

## Decision

1. After env carriers, a native Pi async descendant uses the linked worktree's lane file id if it is a valid `pi-session-` id and its session header chain reaches the named session within eight headers. Each read is limited to the first line and 128 KiB. Without proof, the child uses its own synthesized id. Other contexts retain their existing resolution order, including native Codex's verified identity.
2. In a linked worktree, `loop startup --claim` persists a synthesized Pi id as it does an env-carrier id. It reuses a file that holds the resolved id, replaces one that holds a different id, and mints and writes when no id resolves.

## Consequences

Nested Pi writers use the coordinator's runner claim. A competing Pi session keeps its own id, but its startup can still replace the lane file before its PR claim is refused. No locking or claim ordering changes; the incumbent can run `loop startup --claim` again to restore its id.
