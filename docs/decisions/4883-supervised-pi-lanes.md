# 4883. Claude Code supervises a lane that it hands to Pi

## Status

Accepted, 2027-01-02 ([issue 4883](https://github.com/mfittko/dev-loops/issues/4883)).

Amends [0325](0325-coordinator-continues-at-routine-boundaries.md): the source of the routine-boundary cap.

Amends [4880](4880-loop-board-records.md): point 3, the readers of `board-handback.json`.

## Context

A Claude Code orchestrator can hand a lane to a Pi session (`MAIN-AGENT-PI-LANE-HANDOFF`) and had no control over the next steps of that lane. On 2027-01-01 a Pi session created its own coordinator orders, ran three draft rounds in one evening and asked the operator directly. The operator decided on 2027-01-02 that a handed lane has stricter rules and that every question of Pi goes to the orchestrator.

## Decision

1. An order that the emitter creates inside Claude Code for the harness `pi` is supervised. It holds `supervised.routineBoundaryCap`, and the order digest covers it. The cap is 1 when the newest order of the unit is supervised, else 3. The hand-back check takes the cap from the verified order, and 3 for an order without the field. While no order is verified, a `routine_boundary` refusal names the cap as `supervised.routineBoundaryCap` of the work order, else 3. Without `--execution`, a routine packet with a count below 3 refuses as `routine_boundary`, and only a packet that passes the default cap refuses as `execution_required`. With `--execution` and failed receipts, a count of 1 or 2 refuses with the receipt refusal.
2. Outside Claude Code the emitter refuses every order for a unit whose newest order is supervised (`supervised_lane`), before it writes anything.
3. The check reads local files only. Besides the loop board, the emitter is the one reader of `board-handback.json`. It reads only the `pr`, and a missing record only removes the join of an issue and its pull request.
4. `MAIN-AGENT-PI-LANE-HANDOFF` in the [main-agent contract](../../skills/docs/main-agent-contract.md) owns the rules of the Pi session: no own orders, no operator questions, and an accepted hand-back ends the run.

## Consequences

- A slice that follows in the same unit starts with the cap 1.
- An order that Claude Code creates for another harness ends the supervision.
- The step count stays self-attested, and the checks prevent mistakes. They are no authentication.
- The orders are local to one host and account.
