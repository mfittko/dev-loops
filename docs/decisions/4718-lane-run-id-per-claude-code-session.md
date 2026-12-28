# 4718. The lane run id names the Claude Code session that minted it

## Status

Accepted, 2026-12-28 ([issue 4718](https://github.com/mfittko/dev-loops/issues/4718)).

Amends [ADR 0292](./0292-run-id-from-worktree-run-context-and-join-heartbeat.md), item 1. [ADR 3857](./3857-pi-descendant-resolves-lane-run-id.md) stays in force.

## Context

The lane file identifies a worktree. Two Claude Code sessions in one linked worktree resolved the same run id, so the runner claim accepted both as the owner and two coordinators worked on one PR.

## Decision

1. An id minted under Claude Code with `CLAUDE_CODE_SESSION_ID` set is `devloops-<uuid>.<session key>`. The session key is the first 12 hex characters of the SHA-256 of the session id. The lane file gets no new field.
2. A Claude Code session with another key resolves the file's id with its own key and never writes the file. The existing run-id comparison then refuses it.
3. The refusal names one recovery with existing commands. `RUNNER-HANDOFF-TEARDOWN` owns the contract text.

The claim record keeps its schema. A session identity in that record, or a new field in the lane file, would need a second comparison in every claim command or be dropped by an older writer.

## Consequences

- A lane whose session id changes while it runs is refused once and recovers with `release` and `loop startup --claim`.
- A lane file or a session of an older version keeps the earlier behavior until the next handoff.
