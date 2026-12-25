# 3897. The merge wrapper refuses a run without a main-session grant

## Status

Accepted — 2026-12-22 ([issue 3897](https://github.com/mfittko/dev-loops/issues/3897)). Amends [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md) and [ADR 0315](0315-ask-dialog-merge-approval-record.md).

Amended by [ADR 4503](./4503-pi-subagents-091-is-the-supported-version.md): the approval directory guard reads the paths of `subagent` and every `subagent_*` tool.

Amended by [4533](4533-read-refusals-merge-name-check-judge-search-harness-recovery.md): the Bash name check is no longer a first line before the wrapper, and the `claude`/`pi` command denial is now recoverable (skip the command first).

## Context

The merge-owner boundary for `scripts/github/merge-pr.mjs` was a Bash hook that reads command text (ADR 3744). A text check cannot see every way a shell names a file: globs, brace words, variables, command substitution, case variants, symlinks and relative paths after `cd`. A review unit used a glob to reach the file on 2026-12-22 (issue 4283). Pi gates only the read-only roles, so a Pi developer or fixer could run the wrapper under any spelling.

## Decision

The merge wrapper itself refuses a caller that is not the main orchestrator session. The rules are stated in [merge preconditions](../../skills/docs/merge-preconditions.md#sanctioned-merge-wrapper-issue-1939).

- The marker is a one-use grant file in `<approval directory>/merge-owner/`. The pre-execution hooks write it for main-session calls only (Claude Code PreToolUse Bash hook, Pi `tool_call` handler).
- A merge run under `CLAUDECODE=1` or `PI_SESSION_ID` consumes one grant before its first GitHub read. A verified native Codex child without either marker is refused.
- The hooks reuse the name check of ADR 3744 unchanged. No flag or permission rule is added.
- A grant serves a run only when one command of its text runs the script with exactly the run's arguments. The wrapper tokenizes the grant text. The script word must be the command word or the first operand of `node`, `bun` or `dev-loops-run`, and no later word may be one the shell can expand. A substring match would let `--pr 52` serve `--pr 5` and a `--check` command serve a merge.
- A subagent command whose command word is `claude` or `pi` is denied (Bash gate and Pi `tool_call`), because a nested session counts as the main session.
- Pi has no approval guard hook, so the `tool_call` handler keeps a session with a role from writing, editing or naming the approval directory.
- Pi file-writing tools, checked on Pi 1.10.0 with pi-subagents 0.90.0. The handler covers `write` and `edit` (`path`), `bash` and `powershell` (`command`), and `subagent` and `subagent_launch` (`output`, `sessionDir`). `visual_explainer` and `telegram_bind` write into their own directories and are not checked. Other installed or later extensions, and calls nested in `codemode`, are unverified.
- The writer `writeMergeOwnerGrant` joins the names that the approval guard denies.
- The Pi writer and the merge run's consume pass `process.env` itself in production, so the directory override never applies to them. The Claude Code hook passes a copy of `process.env`, so a hook test can isolate the directory with the override variables. A redirected write can only lead to a refusal. Pi tests inject an env object.

## Consequences

The guard refuses a subagent's merge run whatever the spelling of the script path, within the limits listed below. The orchestrator's merge command needs no new flag or operator step.

### Residual risk

No marker is unforgeable. Each harness runs its subagents as the same OS user as the main session. A same-user process that bypasses the hooks can write a grant (a glob or variable path to the directory, or a script that calls the writer) or drop the marker (`env -u CLAUDECODE`). A signature adds nothing, because the key lives in the same directory. The guard stops every subagent run that takes no such deliberate step, whatever the spelling of the script path.

Narrower gaps:

- A subagent merge run with the same arguments as the main command can consume that grant before the main run does. The main run then refuses and its recovery applies.
- A main-session command that only mentions the script leaves a grant for 30 seconds.
- A Codex child started by a main-session command that names the script inherits the marker and can consume that grant.
- A Codex child whose rollout lookup fails counts as no child, and a Codex main thread is never checked.
- A grant written before a later hook, a permission prompt or the operator denies the command stays valid for 30 seconds.
- A native Codex child with `DEVLOOPS_DETACHED=1` is rejected by the context reader, so it counts as no child.
- A nested harness session that the command-word deny does not see (`npx`, `bunx`, a script file, a variable-held name), an agent-team teammate and a Pi child without a role tag that is no native async child count as main sessions.
- The command-word deny also misses other launcher forms (`exec -a`, `stdbuf` with flags, `find -exec`, `script`, `flock` or `caffeinate` that runs the harness directly, a subshell behind a launcher), a heredoc or a pipe that feeds a shell, another interpreter that starts the harness, and the repository launchers `headless-dev-loop.mjs` and `loop claude-launch`.
- The host commands that pi-subagents runs for `gate` and `acceptance` verify are not checked.
- `decidePiToolCall` gates only `bash`, so a read-only role's `powershell` call passes it. This applies to Windows only.
- An unused grant file stays on disk until the next consume deletes it.
- A merge must be one plain command with literal arguments.
- The 30 seconds include the time of a permission prompt and of earlier commands in the same Bash call.
- A host with two copies of the Bash gate hook leaves one extra grant per command, which expires after 30 seconds.
- With the Claude Code sandbox enabled, its read deny on the approval directory makes every consume fail, so every merge under Claude Code refuses (the ADR 0315 deadlock).

## Guidance-first answers (`PURPOSE-GUIDANCE-FIRST`)

Merge refusal:

- Harm: a merge run outside the orchestrator.
- Recovery: the subagent hands back the merge-ready evidence and the orchestrator merges.
- Why guidance plus a later check is not enough: a later check does not undo a merge.

Subagent `claude`/`pi` command deny:

- Harm: a nested session counts as the main session and gets a merge grant.
- Recovery: the subagent hands the step back and the orchestrator runs it.
- Why guidance plus a later check is not enough: a later check does not undo a merge.

Pi approval-directory deny:

- Harm: a session with a role could write or change a merge grant or an approval record.
- Recovery: the session stops and hands back, and the operator approves through the normal path.
- Why guidance plus a later check is not enough: a later check does not undo a merge that a forged file allowed.

## Rejected alternatives

A token injected into the command, a session-id or process-ancestry marker, an operator question per merge, a signed or repo-bound grant, a grant requirement on every host, and a wider Bash name check. Each needs an unverified harness behavior or a new operator step, or does not close the gap (the issue body states each).

## Amendments to earlier records

- ADR 3744: the runtime guard in the merge script is the boundary. The plain name check stays as a first line. The runtime guard tokenizes the grant text to match the run's arguments, which replaces the "no parsing" clause of the ADR 3744 non-goal.
- ADR 0315: the approval directory also holds the `merge-owner/` grant directory, which no record reader reads. The Limits gain the grant bypass.
