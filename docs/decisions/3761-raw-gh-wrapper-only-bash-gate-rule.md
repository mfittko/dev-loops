# 3761. The Bash gate denies a raw gh form that has a sanctioned wrapper

## Status

Accepted — 2026-12-03 ([issue 3761](https://github.com/mfittko/dev-loops/issues/3761)).

## Context

`skills/docs/main-agent-contract.md` allows issue reads, edits, creation and closes only through the wrappers in the Sanctioned tooling index. On 2026-12-02 and 2026-12-03 the orchestrator broke that rule with raw `gh issue edit`, `gh issue close`, `gh issue create`, `gh issue view` and `gh pr view`. The policy hooks denied raw comment writes (`OPERATOR-OWNED-LINE`) but no other raw `gh issue` call, so only a retro caught the breach.

## Decision

Rule `RAW-GH-WRAPPER-ONLY` runs in `decideBashGateDeny` for every actor, including the orchestrator, in a managed context. It denies a shell segment that starts with `gh issue create|edit|close|reopen|view|list` or `gh pr view`, unless the form is `--help` or `-h`. The deny ends with a `policy-hook:` marker that names the wrapper and its flags.

The rows live in one table, `RAW_GH_WRAPPERS`, in the harness-neutral module `packages/core/src/loop/bash-gate-decisions.mjs`. `SANCTIONED_COMMANDS.rawGh` exposes the same rows, so the Sanctioned tooling index and the hook read one table. A new wrapper adds one row.

`gh pr list` and `gh search issues` have no wrapper and stay allowed. Intake dedup search moves to `gh search issues`.

## Consequences

The rule lives in the shared module, so the Pi Bash-gate consumer of issue 3033 gets it unchanged. A raw form behind a process wrapper such as `xargs gh issue view` is not detected. The other raw forms in `SANCTIONED_COMMANDS.forbidden` stay out of scope and each needs a later one-row addition.
