# 4627. `resume` and the grant of a merge permission need a terminal

## Status

Accepted, 2027-01-01 ([operator decision](https://github.com/mfittko/dev-loops/issues/4627#issuecomment-8279325428)).

Amends [ADR 2996](./2996-v2-runtime-architecture.md) for sections 2 and 3: inside a harness session, `resume` and the grant of a merge permission refuse, as `run` does.

## Context

[Issue 4627](https://github.com/mfittko/dev-loops/issues/4627) adds the commands of the v2 controller. Record 2996 refuses only the start of the controller inside a harness session. With `resume` the operator confirms that no command of the earlier run still works. An agent in a harness session could give that confirmation, or grant a merge permission.

## Decision

`run`, `resume` and the grant of a merge permission refuse inside a harness session, before any write. Each refusal names a terminal as the recovery. `start`, `stop`, the withdrawal of a permission and `status` also work inside a harness session.

## Consequences

The operator needs a terminal to resume a run and to grant a merge permission.
