# 4177. One wrapper launches a bounded second-model review

## Status

Accepted — 2026-12-23 ([issue 4177](https://github.com/mfittko/dev-loops/issues/4177)). Amends [ADR 0081](./0081-harness-mediated-agent-io-context-contained.md) and [ADR 0302](./0302-judge-skip-on-zero-finding-gate-rounds.md).

Amended by [4450](./4450-second-refiner-call.md): a second model process, one call of the auto grill, is authorized.

## Context

A model of the other harness finds defects that the lane's own models miss. A native subagent cannot use such a model. ADR 0081 defers every model process that dev-loops launches itself (`process_owned`) to the runtime work.

## Decision

`scripts/loop/run-second-model-review.mjs` is one bounded `process_owned` model call:

- It runs `pi -p` on a Claude Code lane and `claude -p` on a Pi lane. A Codex lane does not run it.
- The reviewer gets no tools, no repository access, no stored session, no project instructions, hooks, extensions or MCP servers, and an empty temporary working directory.
- All inputs are inline: the review diff, the pinned spec, the PR body and the operator focus file.
- A fixed timeout of 540 seconds and a fixed output bound apply. A failure never blocks a gate.
- It runs only while the PR carries `gate:adversarial`, once per PR.

Its output is untrusted input to the judge. The judge sets the severity and the disposition of each finding. A second-model disposition needs a `severity`, and judge-pass fails closed without one. A second-model finding names its location in its text and opens no inline thread.

This record authorizes no other model process. Native workers still pull their work orders. The second-model process is no worker and pulls nothing.

## Consequences

The CLI version floors are the first versions whose isolation flags are documented and also remove every tool. The `claude` floor is 2.1.295, the release that applied `--tools` to built-in tools that register after launch. A new flag or a new CLI needs a new floor in the wrapper.

Known limits:

- Once per PR is a check of the stored results. Two concurrent runs can both send.
- A run that did not complete re-reads the stored result before it writes. A concurrent run that completes between that read and the rename loses its result.
- A global Pi `SYSTEM.md` still loads into the `pi` reviewer.
- When the wrapper cannot read the PR, it writes no result, so the verdict has no second-model line.
- A completed result stays in the judge input of its commit after the label is removed. The verdict line follows the live label.
