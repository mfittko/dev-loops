# 4092. The hook commit proposal moves into the Yes description and a --commit flag serves the no-dialog route

## Status

Superseded by [4086](./4086-one-hook-diff-approval-per-pr.md), 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420))

Amended by [4221](./4221-hook-commit-diff-file.md) for the `Yes` description content.

Amends [4002](./4002-ask-dialog-hook-commit.md): the canonical proposal moves from the `Yes` option `preview` into the `Yes` option description, and the proposal command gains `--commit <digest>` as the route without the ask dialog.

## Context

A live run on 2026-12-15 (PR 4057, lane issue-3258) showed that a Claude Code build can refuse an option `preview` in AskUserQuestion before it shows the dialog. The question of ADR 4002 then commits nothing. Pi, Codex and a session without the ask dialog also had only the operator scoped script, which the operator decided on 2026-12-14 to retire.

## Decision

The `Yes` option description is `Commit this hook diff`, a blank line, then the canonical proposal (repository, lane, branch, parent, digest, paths and complete diff). The `No` option keeps the description `Do not commit`. No option carries `preview`. The dialog shows descriptions, so the operator sees the exact proposal. On a `Yes` the hook commits only when the repository, lane, branch, parent and digest recomputed at answer time equal the question and the `Yes` description equals the recomputed text byte for byte. This relaxes the fixed `Yes` description of ADR 4002. The question text, the answers guard and every other limit of ADR 4002 and ADR 0315 stay unchanged.

`loop hook-commit-proposal --lane <kind>-<n> --commit <digest>` recomputes the proposal and commits it through the same function the hook uses (secret scan, parent-pinned ref update, index sync) only when the recomputed digest equals `<digest>`. It prints the commit SHA. The operator reviews the read-only `--lane` output, then runs `--commit <digest>` in a terminal outside the agent's tool calls. Typing the digest of the reviewed proposal is the consent. Every `recovery` of the proposal command names this route as an operator action, except three. The `scanner_missing` refusal names its own operator recovery, because the route runs the same scan: the operator commits the listed paths with a plain `git commit`. The `no_hook_changes` refusal tells the orchestrator to resume the lane. The `index_sync_failed` refusal follows a commit that exists, so its recovery names only the `git reset` step.

The operator scoped script and `MAIN-AGENT-OPERATOR-ROUND-SCRIPT` retire. The hook-file paragraph of the worktree guidance names `HOOK-COMMIT-ASK-APPROVAL` for Claude Code and the `--commit` route for Pi, Codex and a missing dialog.

## Rejected alternatives

- A new consent mechanism for the `preview` dead end. The existing question and hook stay; only the field that carries the proposal changes.
- The proposal in the question text. The template match and the answers-guard match would change too.
- The proposal only in the orchestrator reply. The hook cannot see the reply, so it cannot prove what the operator saw.
- A transcript check. It depends on the transcript format, which has no version.
- A separate commit script. The proposal command already computes the proposal that the commit must equal.

## Consequences

The hook commit question works in a build that refuses `preview`. The `--commit` route has no agent-call deny yet: until [issue 4086](https://github.com/mfittko/dev-loops/issues/4086) lands, only guidance keeps an agent from running it.
