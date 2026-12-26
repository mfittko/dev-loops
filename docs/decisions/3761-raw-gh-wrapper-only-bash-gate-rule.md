# 3761. The Bash gate denies a raw gh form that has a sanctioned wrapper

## Status

Accepted — 2026-12-03 ([issue 3761](https://github.com/mfittko/dev-loops/issues/3761)).

Amended by [3796](3796-label-allowlist.md): the RAW_GH_WRAPPERS table also holds gh label create.

Amended by [3826](3826-gh-run-rerun-wrapper-and-named-job-rerun.md): `gh run rerun` is a subagent-only row.

Amended by [4109](4109-raw-gh-read-allowed-comment-read-denied.md): a raw `gh issue view`, `gh issue list` and `gh pr view` passes unless it prints comment or review text.

Amended by [ADR 3033](3033-pi-raw-merge-guard.md): `RAW-GH-WRAPPER-ONLY` stays Claude-only.

## Context

`skills/docs/main-agent-contract.md` allows issue reads, edits, creation and closes only through the wrappers in the Sanctioned tooling index. On 2026-12-02 and 2026-12-03 the orchestrator broke that rule with raw `gh issue edit`, `gh issue close`, `gh issue create`, `gh issue view` and `gh pr view`. The policy hooks denied raw comment writes (`OPERATOR-OWNED-LINE`) but no other raw `gh issue` call, so only a retro caught the breach.

## Decision

Rule `RAW-GH-WRAPPER-ONLY` runs in `decideBashGateDeny` for every actor, including the orchestrator, in a managed context. It denies a shell segment that starts with `gh issue create|edit|close|reopen|view|list` (and gh's aliases `new` and `ls`) or `gh pr view`, unless the form is `--help` or `-h`. The deny ends with a `policy-hook:` marker that names the wrapper and its flags.

The rows live in one table, `RAW_GH_WRAPPERS`, in the harness-neutral module `packages/core/src/loop/bash-gate-decisions.mjs`. `SANCTIONED_COMMANDS.rawGh` exposes the same rows, so the Sanctioned tooling index and the hook read one table. A new wrapper adds one row.

`gh pr list` and `gh search issues` have no wrapper and stay allowed. Intake dedup search moves to `gh search issues`.

## Consequences

The rule lives in the shared module, so the Pi Bash-gate consumer of issue 3033 gets it unchanged. A raw form behind a process wrapper such as `xargs gh issue view` is not detected. The rule reuses the `OPS-DRAFT-FIRST-PR` segment matcher, so these forms also pass and are accepted gaps: a flag between the subcommand and the verb (`gh issue -R o/r view 5`, `gh issue --repo o/r close 5`), a command substitution or subshell (`$(gh issue view 5)`, `(gh issue view 5)`), a quoted `gh` (`"gh" issue view`) and `sudo gh issue view`. The matcher also splits quoted text and heredoc bodies on newline and semicolon, so a commit message or heredoc line that starts with a row form (`gh issue view 5`) is denied as a false positive, and a loop body such as `for n in 1 2; do gh issue view $n; done` passes because its segment starts with `do` (a `then` body passes the same way). Changing the shared matcher would change `OPS-DRAFT-FIRST-PR`, which is out of scope.

A subagent's raw `gh issue edit` now gets the recoverable `RAW-GH-WRAPPER-ONLY` marker instead of the terminal `SUBAGENT_EXTERNAL_WRITE` stop. A subagent's raw `gh issue create` keeps the terminal stop for every `--repo` value, foreign repos included, because the subagent external-write deny checks it before `RAW-GH-WRAPPER-ONLY` and issue creation is orchestrator-owned; the orchestrator (role null) gets the `create-issue.mjs` marker. The role contracts still bind. In a compound command such as `gh issue view 5 && gh pr merge 5`, the first denial is the recoverable marker, and the merge stays denied on retry. The other raw forms in `SANCTIONED_COMMANDS.forbidden` stay out of scope and each needs a later one-row addition.
