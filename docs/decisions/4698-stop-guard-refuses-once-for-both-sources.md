# 4698. The uncommitted-work guard refuses once for both sources

## Status

Accepted, 2026-12-27 ([issue 4698](https://github.com/mfittko/dev-loops/issues/4698)); operator decision of 2026-12-27.

Amends [0058](./0058-editing-subagent-self-commit-no-split.md): the guard refuses once per stop sequence.

## Context

The `SubagentStop` guard has two dirt sources: the paths that the subagent edited, and any change in the worktree of the start folder. Edited paths refused one stop (issue 3801). The start folder refused every stop, kept by operator decision of 2026-12-04. When the start folder is a lane worktree, changes of another actor there refused every stop of every editing subagent. The subagent may not commit work that it did not create, so it had no exit.

## Decision

Both sources refuse the first stop of a sequence. The second stop (`stop_hook_active`) is allowed with an advisory that lists the uncommitted paths. This replaces the operator decision of 2026-12-04. Editing subagents still commit their own work.

## Alternatives rejected

- Refuse every stop only for edited paths. The transcript does not show files that a shell command wrote, and a subagent with a denied commit would still have no exit.
- A marker file for foreign changes. Another subagent can read this state by mistake.
- Remove the check of the start folder. The first refusal still catches forgotten commits.

## Consequences

A subagent can stop with uncommitted work after one refusal, including edits that it makes after the refusal. The advisory goes to the error output of the hook, and nothing guarantees that the coordinator reads it. Cleanup after a merge skips a dirty worktree, but `cleanup-worktree.mjs` with `--issue`, `--pr` or `--path` still deletes it.
