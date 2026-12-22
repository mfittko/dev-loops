# 4223. A Pi or Codex refusal names the Claude Code session route for an operator grant

## Status

Accepted, 2026-12-22 ([issue 4223](https://github.com/mfittko/dev-loops/issues/4223)).

Amends [ADR 4213](./4213-operator-round-grant-past-the-cap.md) in its point 8 and [ADR 4190](./4190-operator-light-track-grant-lifts-the-light-mode-threshold.md) (as amended by ADR 4213) in its point 11.

Cites [ADR 0315](./0315-ask-dialog-merge-approval-record.md) (as amended by [ADR 3446](./3446-merge-approval-asks-again-on-patch-id-change.md), [ADR 4190](./4190-operator-light-track-grant-lifts-the-light-mode-threshold.md) and [ADR 4213](./4213-operator-round-grant-past-the-cap.md)) for the host-wide record directory and its accepted limit, and [ADR 4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md) (as amended by [ADR 4221](./4221-hook-commit-diff-file.md)) as the terminal route that this decision does not copy.

## Context

Only the Claude Code ask dialog creates the round grant past the cap and the light-track grant. The refusals in a Pi or Codex session named only the exits of a host without the key, so the operator did not learn that a grant is possible on a host that holds it. A grant record is host-wide: the approval directory resolves from the account home, and the readers do not check the session that wrote a record.

## Decision

1. On a host that holds the key, a Pi or Codex refusal names the Claude Code session route: the operator answers the filled question in a Claude Code session with the dev-loops hooks on the same host and account, and the lane then reruns the refused step.
2. Verification stays harness-free. No writer, reader, hook or record kind changes.
3. No terminal command creates a grant. A named terminal command cannot tell the operator from an agent: with the harness marker unset and a PTY from `script`, the line `(sleep 1; printf 'Yes\n'; sleep 1) | env -u CLAUDECODE script -q /dev/null sh -c 'read -r ans </dev/tty; ...'` read a piped `Yes` from `/dev/tty`, and the Bash gate did not block it. A named command would give every agent a documented self-grant route.

Rejected alternatives:

- A terminal grant command modeled on the `--commit` route of ADR 4092, for the reason in point 3.
- A Claude Code guard deny for such a command. Pi and Codex have no tool-call hook.
- A hand-written hook payload piped into the PostToolUse hook. An agent can forge the same payload.
- Creating the key on a keyless host. It moves that host's merge approval to the keyed path, which Pi cannot satisfy by an ask.

## Consequences

A host with no Claude Code session under the same account keeps the keyless exits. The accepted limit of ADR 0315 stays: a same-user process that bypasses the hooks can read the key and sign a record. This decision adds no named route for that.
