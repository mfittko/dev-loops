# 4025. The fixer delivery wait has one 540 s budget

## Status

Accepted, 2026-12-22 ([issue 4025](https://github.com/mfittko/dev-loops/issues/4025)).

Amends [ADR 0277](./0277-fixer-delivery-wait-cap.md) for one clause: on an exit 2 with any other outcome than `pending`, the fixer ran the original step 3 wait command once more. The rest of ADR 0277 stays in force.

Amended by [ADR 4326](./4326-pending-handoff-and-coordinator-ci-wait.md): the coordinator's `--timeout 0` read becomes one `--timeout 1800` wait.

## Context

The `reissue` chain of one 540 s wait ends with `status: "timeout"` and no `reissue`. The retry then started a second 540 s wait, which automatic approval review rejected as an unauthorized extension. The fixer could not deliver its handoff.

## Decision

One 540 s authorization covers the fixer's whole step 3 wait. The `reissue` commands continue it, and nothing restarts it. A `timeout` with no `reissue` hands back `ci_pending`. To read settled CI evidence later, the coordinator runs the same wait command with `--timeout 0`, which checks once. A `--timeout 0` read that is still pending or returns `changed` ends with a `ci_pending` hand-back, and the coordinator runs no further wait in this run.

ADR 0277 keeps one exception: when the harness moved a call to the background and it printed no `reissue`, the fixer runs the original command.

Rejected alternatives:

- Persist the remaining budget in a state file. The `reissue` command already carries it.
- Keep the retry and pass it the remaining budget. That budget is 0.
- A policy hook that denies a second wait. `PURPOSE-GUIDANCE-FIRST` prefers the template rule.

## Consequences

A fixer whose CI runs longer than 540 s hands back `ci_pending` and starts no new wait.
