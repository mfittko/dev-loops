# 4530. A timed-out single-child join repeats within a bound

## Status

Accepted, 2026-12-25 ([issue 4530](https://github.com/mfittko/dev-loops/issues/4530)).

Amends [0223](0223-single-child-join-final-on-write-and-notification-fallback.md) item 3 and the notification paragraph of [0277](0277-fixer-delivery-wait-cap.md). Accepted records remain unchanged. [0274](0274-coordinator-round-boundary-handback.md) and [3318](3318-handback-questions-operator-scope.md) stay in force.

## Context

ADR 0223 item 3 ends the coordinator's turn after one `timeout` of the fixer join. In the v1.3.0 window 35 coordinator runs ended while their worker still ran, and they never woke. In 25 of them the last tool result was such a timeout. A replacement coordinator then sometimes worked beside the worker that was still alive.

## Decision

Claude Code only. Pi and Codex are unchanged.

1. After a `timeout` the coordinator keeps its turn open and repeats the original `--artifact` join, reading the queued notifications after each call. The final completion notification ends the repeat with one `--timeout 0` run (`--timeout 30` for the `ui_review` vision reviewer).
2. After three consecutive `timeout` outcomes of the original command the coordinator pauses in plain text. This is the only turn end during the join.
3. Before the orchestrator dispatches a replacement coordinator, it checks with `ListAgents` that no worker of the lane still runs. A hung worker is found by the agent-level stall probe and stopped.

`COORDINATOR-SINGLE-CHILD-JOIN-NOTIFICATION-FALLBACK` and `COORDINATOR-HANDBACK-ONE-REPORT` hold the rules.

## Consequences

A join of up to 27 minutes at the default 540 seconds keeps the coordinator alive. A longer fixer run still ends in a pause, and its notification reaches the main session.

Rejected: a repeat without a bound (a dead fixer would hold the coordinator forever), a `units_stalled` hand-back at the bound (the validator refuses a packet with a running worker) and a background wait (it ends the turn).
