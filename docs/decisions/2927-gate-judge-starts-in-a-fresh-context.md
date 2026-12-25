# 2927. The gate judge starts in a fresh context

## Status

Accepted, 2026-12-25 ([issue 2927](https://github.com/mfittko/dev-loops/issues/2927)). Cites [ADR 0081](./0081-harness-mediated-agent-io-context-contained.md) and [ADR 4138](./4138-judge-emitter-derives-prior-verdicts-from-ledgers.md) and amends neither.

## Context

The judge already started fresh on Claude Code. On Codex the shared dispatch payload sets `fork_turns: "none"`, the judge emitter prints no payload, and no Codex judge run was measured. On Pi, `agents/judge.agent.md` declared a fork, so the judge got the system prompt and the conversation of the coordinator, reasoning included. The median first prompt of the judge was 47,754 tokens on Pi in 27 runs and 10,773 on Claude Code in 430 runs.

## Decision

- The judge starts in a fresh context by default on every harness.
- The memory of the judge is the round history in its work order: `emit-judge-work-order.mjs` pins the prior-round verdicts (ADR 4138). ADR 0081 keeps the freshness of the coordinator capsule separate from the inputs of the judge.
- The reason is independence first and token cost second. A judge must not decide about a round with the framing of the actor that ran the round.
- Rejected: delete the `defaultContext` line (the test would have nothing to read), or name `context: "fresh"` in the dispatch (one more instruction that no check enforces).

## Consequences

The error of a failed `judge-pass` stays in the conversation of the coordinator. The judge on Claude Code lacks it too, and a second failure stops the round.

A Pi user who sets `defaultSubagentContext: "fork"` overrides the agent file.
