# 3788. The pre-PR record stores a rationale and refuses an issue-branch bypass

## Status

Accepted — 2026-12-04 ([issue 3788](https://github.com/mfittko/dev-loops/issues/3788)).

Extends: 0139 ([record](./0139-pr-create-pre-pr-review-record-guard.md)), 0159 ([record](./0159-pre-pr-review-runs-stale-surface-sweep.md)) and 0304 ([record](./0304-developer-pre-pr-self-check.md)). The records stay unedited.

## Context

The pre-PR review record let a lane skip what it exists to prove. The disposition `rationale_recorded` took no rationale text, so a declined finding had no stored reason. The flag `--no-linked-issue` was accepted on a branch whose slug names an issue, and that flag bypasses the stale-surface sweep because the sweep compares the PR body with the issue only when `--body-file` is given. Two merged PRs were recorded that way. The 200-character changelog rule was also checked only at `pr create`, and two lanes lost a dispatch to it.

The edited contract doc `skills/docs/pre-pr-review-contract.md` and `packages/core/src/config/extension-defaults.yaml` are ADR tripwire surfaces.

## Decision

The record command gains `--rationale-file <path>`. With `--disposition rationale_recorded` in record mode, a missing flag, an unreadable file or a blank file refuses before the scan. The trimmed text is stored as `rationale`. The `integrity` digest stays over head, verdict and disposition, so `rationale` is not integrity-bound, the same as `selfCheck` (ADR 0304). `pr create` validation is unchanged, so every earlier record stays valid.

In record mode and in `--scan` mode, `--no-linked-issue` refuses when the checked-out branch matches `extractIssueFromBranchSlug`, the parser `pr create` uses for its closing-reference guard. The command reads the branch with `git symbolic-ref --short HEAD`. A detached HEAD or a slug without an issue number keeps the flag. Each refusal carries a `recovery`.

Checklist line P2 gains the clause `; run validate-changelog-completeness.mjs`. P2 keeps its id and the 200-character bound. No code path runs the validator.

## Consequences

A declined finding has a stored reason, and the sweep cannot be bypassed on an issue branch. A record written before this change stays valid. The `rationale` text is self-reported and not bound to the digest. The command does not check that `--issue` equals the slug's issue number.
