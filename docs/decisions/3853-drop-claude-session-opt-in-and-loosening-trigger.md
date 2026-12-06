# 3853. Drop the Claude-Session opt-in and the commit-msg-guard-loosening tripwire trigger

## Status

Accepted, 2026-12-06 ([PR 3860](https://github.com/mfittko/dev-loops/pull/3860), [issue 3853](https://github.com/mfittko/dev-loops/issues/3853)).

Amends [ADR 0052](./0052-adr-tripwire-fail-closed.md) for the trigger set only: the `commit-msg-guard-loosening` trigger type leaves it. The fail-closed ADR-or-waiver rule for the remaining triggers stays in force unchanged.

## Context

The commit-msg guard kept an opt-in check for a `Claude-Session:` trailer (`worktree.commitMsgGuard.requireClaudeSession`, default false). No consumer reads the trailer, and no repo turns the option on. The option still cost guard code, a config schema object, a tripwire trigger type, docs and about 20 tests.

The guard stopped requiring the co-author trailer in [issue 3837](https://github.com/mfittko/dev-loops/issues/3837), so the lane commit template still told every lane to write two trailers that nothing checks.

The tripwire trigger `commit-msg-guard-loosening` fired when that option went from `true` to not `true`. With the option gone, the trigger has no field to watch.

Source: [issue 3853](https://github.com/mfittko/dev-loops/issues/3853).

## Decision

1. The commit-msg guard renders one fixed hook. It checks the bare issue reference, the conventional-commit subject, the merge, revert and autosquash exemptions and the waiver line. It has no session-trailer check and reads no `CLAUDECODE`, `OMPCODE` or `CODEX_THREAD_ID` value.
2. `ensure-worktree.mjs` no longer reads the default branch's `.devloops` for the guard. The `commitMsgGuard` result has no `requireClaudeSession` field.
3. The `worktree.commitMsgGuard` config object is removed from the schema. A `.devloops` that still sets it fails validation with the unknown key `worktree.commitMsgGuard`. The loader adds no strip step. The recovery is to delete the block.
4. `check-adr-tripwire.mjs` drops the `commit-msg-guard-loosening` trigger type. It keeps the whole `.devloops` family load, because the `standingAuthorizations` effective-file comparison reads it too.
5. The lane commit template drops the `Co-Authored-By` and `Claude-Session` lines and the Codex trailer rule.

## Rejected alternatives

- Strip the stale key with a warning in the loader. It adds a compatibility shim for a key no repo sets.
- Keep `commitMsgGuard` as an empty object in the schema. It keeps dead schema and still rejects the old key.
- Keep the option and change only the template. The option's cost stays with no reader.
- Drop the whole `.devloops` family load with the trigger. A shadowing file would then stop tripping the `standingAuthorizations` trigger.
- A waiver line instead of this record. `ADR-OVER-WAIVER` asks for the record when a change removes a decision-shaped trigger.

## Consequences

Every lane commit brief is two lines shorter, and the guard, schema and tripwire each lose one dead path. A repo that set the key sees `config_load_failed` on `loop startup` until it deletes the `worktree.commitMsgGuard` block. The tripwire has five trigger classes.
