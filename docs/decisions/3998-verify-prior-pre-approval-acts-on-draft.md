# 3998. Verify prior pre-approval acts while the PR is draft

## Status

Accepted, 2026-12-14 ([issue 3998](https://github.com/mfittko/dev-loops/issues/3998)).

Amends [ADR 3852](./3852-fixed-act-close-accepts-carried-clean-angle.md) for prior pre-approval code-act threads on a draft PR.

## Context

A fix can return a PR to draft with prior pre-approval threads still open. A clean draft review may omit angles such as `pr-checklist`. Ready requires closed gate threads, and another pre-approval round requires a ready PR.

## Decision

After a clean current-head draft verdict, gate coordination routes to `gate verify-pre-approval-acts` when it finds open prior pre-approval code-act feedback. The command seals a plan for the affected threads and angles. The coordinator builds the review context from that plan with suppression inputs excluded. The command accepts the sealed review ledger for the active plan's current emission and checks fresh coverage against its dispatch units.

The fixed-act close needs matching prior pre-approval code-act evidence at another head for each fingerprint and angle pair and settled, fresh review coverage at the draft head with no recurrence. The close rechecks the emission, live draft head and reviewed PR body before writing. Unverified members stay open with their reason and recovery. The normal ready requirements and the subsequent pre-approval gate still apply.

## Consequences

The verification uses the shared review artifacts and fixed-act thread mutation path. It writes thread replies and resolutions only. No lifecycle verdict, approval, or checklist update comes from this verification.
