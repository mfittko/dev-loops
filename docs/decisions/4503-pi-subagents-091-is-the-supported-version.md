# 4503. pi-subagents 0.91.0 and later is the supported version

## Status

Accepted, 2026-12-24 ([issue 4503](https://github.com/mfittko/dev-loops/issues/4503)). Amends [ADR 0056](./0056-bounded-parallel-gate-dispatch.md), [ADR 0218](./0218-slice-a-cap-round-chain-and-single-child-join.md) and [ADR 3897](./3897-merge-owner-grant-in-the-merge-wrapper.md).

## Context

pi-subagents 0.91.0 removed the tools `subagent_supervisor` and `bg_wait` and split the `subagent` tool into nine tools. `npm:pi-subagents` installs that version, so the dev-loops preflight refused the first coordinator dispatch. A 0.90.0 coordinator answers and waits with the removed tools, and a 0.91.0 coordinator with `subagent_reply` and `subagent_wait`.

The operator decided on 2026-12-24 that dev-loops v1.3.0 ships with pi-subagents 0.90.0 and that v1.4.0 supports 0.91.0 and later only.

## Decision

- dev-loops supports pi-subagents 0.91.0 and later. A rendered coordinator lists `subagent_reply`, so the preflight of a dev-loops checkout refuses an older version and names the install command.
- A Pi coordinator waits with one blocking `subagent_wait` call where ADR 0056 and decision 4 of ADR 0218 name `bg_wait`. It sends a review wave as one `subagent_workflow` call.
- The approval directory guard of ADR 3897 reads the output and session paths of `subagent` and every `subagent_*` tool.

Rejected: support for both versions. It needs a render for each installed version and two texts for wait, reply, status and workflow in the templates, and a coordinator could follow the wrong text.

## Consequences

A user of pi-subagents 0.90.0 stays on dev-loops v1.3.0. In a repository without the preflight, pi-subagents itself stops the child with "requested unavailable child tools: subagent_reply". The workflow children that a child session starts, and the children of scheduled runs, are offered to no guard, so their output paths are not checked.
