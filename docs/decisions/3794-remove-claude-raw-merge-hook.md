# 3794. Remove the Claude raw-merge PostToolUse hook and keep the Pi post-merge hook

## Status

Accepted — 2026-12-14 ([issue 3794](https://github.com/mfittko/dev-loops/issues/3794)).

Amends [ADR 0093](./0093-post-merge-steps-in-merge-wrapper.md): the Claude post-merge hook it describes no longer exists. The Pi `post-merge-update` hook stays.

Amended by [ADR 3033](./3033-pi-raw-merge-guard.md): a raw merge by an agent no longer runs under Pi.

## Context

ADR 0093 moved the main-checkout fast-forward, the worktree cleanup and `postMerge.actions` into `scripts/github/merge-pr.mjs`. The wrapper's command does not match `isMergeCapableCommand`, so the Claude PostToolUse `Bash` hook never ran after a sanctioned merge. In a managed repo the Claude bash gate denies every raw `gh pr merge` before it runs (`RAW-GH-PR-MERGE-BYPASS`).

The hook therefore fired only on a `git merge` with no PR merged, and on a raw `gh pr merge` against a foreign repo. Both ran the three steps for the wrong checkout. Both registrations (`.claude/settings.json` and `.claude/hooks/hooks.json`) fired in this repo with the plugin enabled, so each match ran the steps twice.

## Decision

1. Delete `.claude/hooks/post-tool-use-merge.mjs`, its PostToolUse `Bash` entry in both registration files, its contract test and the vendored `_main-checkout-ff.mjs` (its only importer under `.claude/hooks/`).
2. Keep `packages/core/src/loop/main-checkout-ff.mjs`. `merge-pr.mjs`, `cleanup-worktree.mjs` and `extension/post-merge-update.ts` import it.
3. Keep the Pi `post-merge-update` hook. Pi has no bash-gate consumer yet (issue 3033), so a raw merge under Pi still runs, and the hook also carries the self-update step.

## Consequences

A raw `gh pr merge` outside the bash gate no longer fast-forwards the main checkout automatically. That path is outside the sanctioned loop. Every sanctioned merge still runs the three steps through `merge-pr.mjs`.
