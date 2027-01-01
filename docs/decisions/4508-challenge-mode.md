# 4508. Challenge mode: the grill has a second model attack the design

## Status

Accepted, 2026-12-26 ([issue 4508](https://github.com/mfittko/dev-loops/issues/4508)).

Amends [ADR 4450](./4450-second-refiner-call.md) for the start conditions, the interactive mode and the one repeat.

## Context

ADR 4450 calls the second model only when a technical question of an `--auto` grill stays open. A complex design without an open question gets no second opinion, and an operator cannot ask for one.

## Decision

The call is named challenge mode. `GRILL-SECOND-REFINER` holds the instructions. The operator decided:

- `--challenge` asks the second model to attack the main design decisions of an issue, also in interactive mode and when no question is open.
- `--auto` starts challenge mode for a complex issue: at least two of more than one slice, new stored state, a new hard rule, a public contract. An open technical question still starts it.
- The grill repeats a failed call once, only after `nonzero_exit`.
- `--challenge` on a `grill_clean` issue authorizes one more pass.
- There is no new setting. `refinement.secondModel` remains the switch.

Rejected: a second rule beside the existing one (one run could make two calls), a detector script for complexity (the four properties need a reading of the spec), a repeat inside the wrapper (two calls do not fit into one tool call) and a refusal of `--challenge` when the call cannot run (the rest of the grill is still useful).

## Consequences

A repository with `refinement.secondModel` set now also sends the design decisions of complex issues to the model provider of `pi` under `--auto`, including quotes of the synthesized body. An `--auto` run of a complex issue takes up to 9 minutes longer, or 18 with a repeat. To stop all calls, remove the key.
