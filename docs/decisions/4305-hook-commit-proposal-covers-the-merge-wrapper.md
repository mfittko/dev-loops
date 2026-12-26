# 4305. The hook commit proposal covers the merge wrapper

## Status

Superseded by [4086](./4086-one-hook-diff-approval-per-pr.md), 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420))

Amends [4002](./4002-ask-dialog-hook-commit.md) for the path set of the proposal only. Every other decision of ADR 4002, and every decision of [4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md) and [4221](./4221-hook-commit-diff-file.md), stays in force.

## Context

Only the operator commits an edit of the merge wrapper `scripts/github/merge-pr.mjs`. The operator had to type that commit in a terminal, which `PURPOSE-OPERATOR-ANSWERS-ONLY` counts as a defect. The terminal commit also had no digest binding between the reviewed diff and the committed diff.

## Decision

The proposal covers two pathspecs: `.claude/hooks` and `scripts/github/merge-pr.mjs`. One proposal holds both, so one question makes one commit. Each pathspec is staged with its own `git add`, so a repository without the merge wrapper keeps the hook flow. The command, the question, the options, the commit subject, the refusal codes and the `--commit <digest>` route are unchanged. Who may edit or run the merge wrapper is unchanged.

This change adds no terminal route. It widens the path set of the existing `--commit <digest>` route, which gives an agent no path to a merge wrapper commit that a plain `git commit` does not already give it.

## Rejected alternatives

- A separate merge wrapper command and question template. It duplicates the module and needs a new hook branch and answers guard entry.
- A configurable path list. No second consumer needs it.
- One `git add -A` with both pathspecs. It stages nothing when the merge wrapper does not exist, and the hook diff would drop out.

## Consequences

The operator answers one question for a merge wrapper edit. The question keeps the words "hook commit", and the `Yes` description lists the merge wrapper path.
