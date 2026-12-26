# 4086. The operator approves the final hook diff of a PR once

## Status

Accepted, 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420)).

Supersedes [ADR 4002](./4002-ask-dialog-hook-commit.md), [ADR 4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md), [ADR 4221](./4221-hook-commit-diff-file.md), [ADR 4305](./4305-hook-commit-proposal-covers-the-merge-wrapper.md) and [ADR 4474](./4474-default-branch-commits-pass-operator-path-check.md).

Amends [0315](./0315-ask-dialog-merge-approval-record.md): the approval directory holds one more record kind, the approval of one PR's hook diff.

Amends [3744](./3744-merge-owner-literal-allowlist-and-redirect-tokens.md): lanes commit merge wrapper edits with their change.

## Context

The operator approved every commit of a hook diff. In v1.3.0 that took 66 questions for 26 lanes, and each question held its lane until the answer.

## Decision

The operator approves the complete final hook diff of a PR once, before the merge. The hook diff is the net diff of `.claude/hooks/` and `scripts/github/merge-pr.mjs` between the PR base and head. A later change to these files needs a new approval. A lane commits these files like any other file.

The question names the repository, the PR and a diff file whose name is the sha256 of the diff bytes. An exact `Yes` writes a signed record of [ADR 0315](./0315-ask-dialog-merge-approval-record.md) with no head and no patch-id. The merge precondition `operator_path_commit` passes on a record with the digest of the current diff. A host without the hook key accepts a fresh operator approval of the merge; a standing authorization never counts. [`HOOK-DIFF-ASK-APPROVAL`](../../skills/docs/merge-preconditions.md) and item 18 of the merge preconditions hold the rules.

The default-branch skip is dropped: a synchronization PR with hook changes asks one question like every other PR.

Rejected alternatives:

- A deny of agent commits next to one approval per PR. CI and the reviewers would not see the files until the end.
- The merge approval question as the approval. It names neither the hook diff nor a file.
- Signed records only, on every host. A host without Claude Code could not merge such a PR.
- A new command that prints the proposal or creates the record. The refusal has the facts, and [ADR 4223](./4223-claude-session-grant-route.md) rejects a command that creates a record.
- A second `--commit <digest>` route. Two approval routes need two readers.

## Consequences

One question replaces the questions per commit. The hook commit question, `loop hook-commit-proposal` and the module `ask-hook-commit` are deleted.

Limits: the digest binds the bytes of the file at the time of the answer and proves nothing about what the operator read ([ADR 4221](./4221-hook-commit-diff-file.md)). The limits of [ADR 0315](./0315-ask-dialog-merge-approval-record.md) apply unchanged. An open PR that already holds operator hook commits needs one answer to the new question.
