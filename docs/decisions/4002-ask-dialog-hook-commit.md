# 4002. An ask-dialog answer commits the approved hook diff

## Status

Superseded by [4086](./4086-one-hook-diff-approval-per-pr.md), 2026-12-25 ([operator decision](https://github.com/mfittko/dev-loops/issues/4086#issuecomment-8061067420))

Amended by [4092](./4092-hook-commit-proposal-in-yes-description-and-commit-flag.md): the `Yes` description carries the proposal instead of `preview`, and `--commit <digest>` replaces the scoped script for the no-dialog route.

Amended by [4221](./4221-hook-commit-diff-file.md): `loop hook-commit-proposal --lane` now writes one diff file, so the proposal command is no longer read-only.

Amended by [4305](./4305-hook-commit-proposal-covers-the-merge-wrapper.md): the proposal covers `scripts/github/merge-pr.mjs` next to `.claude/hooks/`.

Builds on [0315](0315-ask-dialog-merge-approval-record.md): the same signed Claude question path carries a second question, and the ADR 0315 limits apply unchanged.

## Context

Only the operator commits changes under `.claude/hooks/`. On #3999 and #4001 the operator pasted shell scripts to check the branch, stage hook files, check the diff and commit, and then reported completion so the loop could resume. Even a one-line generated mirror needed this round.

## Decision

The hook commits, not an agent. A read-only proposal command (`loop hook-commit-proposal --lane <kind>-<n>`) prints the repository, lane, branch, parent, paths, complete diff and the exact AskUserQuestion input. The question is `Approve hook commit for <owner/name> lane <kind>-<n> on branch <branch> at parent <40-hex> with diff sha256:<64-hex>?`. Its options are exactly `Yes` (description `Commit this hook diff`, with the complete proposal in `preview`) and `No` (description `Do not commit`), single select.

The existing PostToolUse ask hook recomputes the proposal on a `Yes`. It commits only when the origin slug, lane worktree, branch, parent, digest and preview equal the recomputed proposal. It builds the commit from a temporary index that holds the parent tree plus the worktree content of the hook paths, runs the default-branch check and the staged secret scan over that diff, creates the commit with the fixed subject `chore(hooks): commit operator-approved hook diff` and updates the branch with the approved parent as the expected old value. It then resets the real index entries of the approved paths to the new HEAD. Staged changes in other paths stay staged and stay out of the commit. The hook never pushes.

The existing answers guard also denies a pre-filled `answers` map next to this question, so no agent answers for the operator.

The commit is the durable outcome. A restarted loop finds no remaining hook diff (`no_hook_changes`) and resumes. A second `Yes` to an old question refuses as stale. The core module is `packages/core/src/github/ask-hook-commit.mjs`, vendored into the hook bundle by the asset generator. The rule is `HOOK-COMMIT-ASK-APPROVAL`.

## Rejected alternatives

- An agent-run commit script that verifies a signed record. It needs a record reader and exposes an agent `git commit` of hook paths to the auto-mode classifier. The hook already runs outside agent tool calls, and `_main-checkout-ff.mjs` is the precedent for a git mutation in a hook.
- A new hook script. The guard name scan of ADR 0315 covers the existing ask hook only. A new file needs a new scan entry and a new `hooks.json` entry.
- Binding only a digest in the question text. The operator would approve a hash, and the hook could not prove that the displayed diff equals the committed diff.
- Writing an HMAC record per commit. No later reader needs it, because the absence of a remaining hook diff already shows the commit happened.

## Consequences

The operator reviews one diff and answers once. The loop resumes without a shell script or a follow-up message. Approval grants no authority to change settings, bypass protections, force-push, approve a merge or publish a release. The existing operator-only commit rule stays in force until the route replacement slice is approved. Pi, Codex and a session without the ask dialog keep the operator scoped script.
