# 3033. Pi blocks a raw merge and leaves the other Bash-gate rules to Claude Code

## Status

Accepted — 2026-12-26 ([issue 3033](https://github.com/mfittko/dev-loops/issues/3033)).

Amends [ADR 0244](./0244-any-loop-that-sleeps-is-a-banned-wait.md): Pi does not inherit the sleep-loop deny.

Amends [ADR 3761](./3761-raw-gh-wrapper-only-bash-gate-rule.md): `RAW-GH-WRAPPER-ONLY` stays Claude-only.

Amends [ADR 3794](./3794-remove-claude-raw-merge-hook.md): a raw merge by an agent no longer runs under Pi.

## Context

On Pi an agent can merge a pull request with a raw `gh pr merge` or a `gh api` merge call. The call skips the merge wrapper, and with it the approval, the gate evidence and the merge preconditions. A replay of 11,055 recorded Pi `bash` calls from 2026-12-01 to 2026-12-25 shows no raw merge. The guard is a safeguard for an action that cannot be undone, and it answers no observed incident.

## Decision

The Pi `tool_call` handler blocks a raw merge in a managed checkout for every session without a read-only role. It uses the two shared merge classifiers, also on the `loop wait-until` probe, and the `RAW-GH-PR-MERGE-BYPASS` marker. A checkout is managed when the nearest directory with a `.git` entry, after link resolution of the session directory, holds a `.devloops` configuration file. The handler starts no process and reads no repository fact.

Every other Bash-gate rule that Pi does not enforce stays Claude-only. The [cross-harness regression contract](../../skills/docs/cross-harness-regression-contract.md#bash-gate-deny-rules) holds the state and the reason per rule. [ADR 4174](./4174-bounded-for-loops-that-sleep-are-allowed.md) and [ADR 4267](./4267-zsh-short-loop-sleep-deny-ceiling.md) stay in force for Claude Code.

### Ceiling

The guard covers the literal forms that the two merge classifiers see in a `bash` or `powershell` call of an agent or in its `loop wait-until` probe, judged by the session directory. The read-only roles stay under their own gate. Every other form is guidance plus later review (`PURPOSE-DETERMINISTIC-FIT`), and a bypass outside the ceiling is no finding. A command that the operator types in the Pi prompt is the operator's own action and is not checked.

A raw merge that names another repository is blocked as well, because the handler does not resolve repository names. The recovery is the merge wrapper in a session in a checkout of that repository. A raw merge stays blocked there too when that checkout is managed.

### Guardrail questions

| Question of `PURPOSE-GUIDANCE-FIRST` | Answer |
|---|---|
| What concrete harm does it prevent? | A merge without approval and gate evidence. |
| Can the agent recover alone? | Partly. The main session runs the merge wrapper. A worker stops, hands back the denial text and the merge-ready evidence, and the main session decides. The stop is intended, because a merge is an authority boundary. |
| Would guidance and later verification achieve the same result? | No. A later check does not undo a merge. |

### Rejected alternatives

- The full rule set on Pi. It would have denied 182 of the 11,055 calls, 144 of them for inline interpreters and none for a raw merge.
- Documentation only. A written rule cannot undo a merge.
- A git call to find the checkout. A timeout, extra output and a failed call each need a decision.
- A call of `decideBashGateDeny` after the match. It returns the first matching rule, which can be a rule that stays Claude-only.
- An exemption for a foreign repository, or a read of `autonomy.humanMergeOnly`. Each needs a fact that can fail, and neither changes the result for a managed repository.

## Consequences

A raw merge by an agent in a managed Pi checkout stops with a `stop: escalate` line. The Pi post-merge hook stays for the self-update, a `git merge` and a merge that the operator types. Claude Code is unchanged.
