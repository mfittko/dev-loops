# 4533. The hooks stop refusing harmless reads: no merge wrapper name check, a wider judge search form and a recoverable harness denial

## Status

Accepted — 2026-12-25 ([issue 4533](https://github.com/mfittko/dev-loops/issues/4533)). Amends [ADR 3897](3897-merge-owner-grant-in-the-merge-wrapper.md), [ADR 3744](3744-merge-owner-literal-allowlist-and-redirect-tokens.md) and [ADR 0269](0269-judge-read-only-search-path.md). Supersedes [ADR 0297](0297-subagent-may-run-merge-test-files.md), [ADR 0331](0331-merge-owner-deny-matches-run-position.md), [ADR 3727](3727-merge-owner-deny-matches-shell-words.md), [ADR 3786](3786-merge-owner-deny-reads-sed-and-data-heredocs.md) and [ADR 3812](3812-merge-owner-deny-names-read-tool.md).

## Context

Source: the v1.3.0 retrospective. Three hook rules refused harmless commands. The name check for the merge wrapper refused 447 agent commands, and none was a merge. The judge search form refused about 270 calls on flags alone. The `claude`/`pi` command denial stopped the run on a `--version` query. The wrapper itself now refuses a run without a main-session grant (ADR 3897).

## Decision

- The Bash gate denies no command for naming the merge wrapper. The operator accepted the deletion on 2026-12-25. The hooks keep the name check to decide when a main-session call gets the grant.
- In ADR 3897 the name check is no longer a first line before the wrapper, and the `claude`/`pi` command denial is now recoverable (skip the command first). In ADR 3744, decisions 1, 2 and 6 end. The residual risks of ADR 3897 stay as that record states them.
- The Claude Code judge runs `grep` and `rg` with any flag in any position, except the denied long flags. The denied list is `--output`, `--ext-diff`, `--textconv`, `--pre`, `--hostname-bin`, `--filter` and `--save-config`. The last two belong to the installed `grep` (ugrep): `--filter` runs a command and `--save-config` writes a file. The list stops mistakes and is no security boundary.
- `SUBAGENT_HARNESS_CLI` is a policy-hook denial. Its recovery is to skip the command, read a version or flag fact in the public documentation, and hand back only a step that needs a session. The denied commands do not change.

## Consequences

A subagent can read, search, stage and test a file that names the merge wrapper. A subagent can run `--check`, which needs no grant and merges nothing; the contract forbids it. A lane can stage an edit of the wrapper by name, and the merge then refuses until the operator commits it (`operator_path_commit`).
