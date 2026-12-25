# 3857. Pi descendants use the lane coordinator's run id

## Status

Accepted — 2026-12-22 ([PR 4315](https://github.com/mfittko/dev-loops/pull/4315))

Amends [ADR 0292](./0292-run-id-from-worktree-run-context-and-join-heartbeat.md): run-id resolution and startup persistence (items 1 and 2).

## Context

A Pi async child has its own session id. Gate writers nested under a lane coordinator synthesized their own run id and lost ownership of the coordinator's runner claim ([issue 3857](https://github.com/mfittko/dev-loops/issues/3857)).

## Decision

1. After env carriers, a native Pi async descendant uses the linked worktree's lane file id if the path is verifiable and not redirected, the file holds a valid `pi-session-` id, and the session header chain reaches the named session within eight headers. Each header read is limited to the first line and 128 KiB. Without proof, the child uses its own synthesized id. Other contexts retain their existing resolution order, including native Codex's verified identity.
2. In a linked worktree, `loop startup --claim` reuses a file that holds the resolved id and mints and writes when no id resolves. It writes a missing file or replaces a different id only for a file-safe env-carrier id or an id the caller synthesizes from its own Pi context. A resolved id that cannot be stored, or was learned only from a file that changed or disappeared before reuse, leaves the file alone and reports `runContext.statePath: null`.

## Consequences

Nested Pi writers use the coordinator's runner claim. A competing Pi session keeps its own id, but its startup can still replace the lane file before its PR claim is refused. No locking or claim ordering changes; the incumbent can run `loop startup --claim` again to restore its id.
