# 3796. Agent label writes go through one allowlist

## Status

Accepted — 2026-12-04 ([issue 3796](https://github.com/mfittko/dev-loops/issues/3796)).

Amends [3761](3761-raw-gh-wrapper-only-bash-gate-rule.md): its decision lists only the `gh issue` verbs and `gh pr view`.

Amended by [4450](./4450-second-refiner-call.md): the default list also holds `refine:discuss`.

Amended by [3915](3915-rfc-four-state-lifecycle.md): the default label allowlist also holds four `rfc:*` labels.

Amended by [4871](4871-triage-before-work.md): `issue create` has no `--label` option and checks the level label of each draft against the allowlist, and the debt tool writes drafts and no longer calls `createIssue`.

## Context

No sanctioned wrapper could add or remove a label on an existing issue, so the operator ran raw `gh issue edit --add-label` and `--remove-label` four times on 2026-12-03 and 2026-12-04. The wrappers that do write labels accepted any value: `create-issue.mjs --label` passed any string to `gh issue create`, and `create-label.mjs` created any label in the repository. An agent could therefore add or create arbitrary labels.

## Decision

The `.devloops` key `workflow.labelAllowlist` holds the label names that agent-run wrappers may write. The default lives in `BUILT_IN_DEFAULTS` (`packages/core/src/config/config.mjs`) and in `packages/core/src/config/extension-defaults.yaml`: `prio:0`, `prio:1`, `prio:2`, `prio:3`, `gate:full`, `bug`, `enhancement`, `documentation`, `workflow`, `v2-input`, `deslag:superseded` and `deslag:rescope`. A configured value replaces the default list.

`assertLabelsAllowed(labels, allowlist)` in `config.mjs` is the one check. It refuses a label outside the list before any `gh` call. The error names the refused label, the allowed labels and the `workflow.labelAllowlist` key, and carries a `recovery` text.

Three wrappers call the check: `edit-issue.mjs --add-label` (new, repeatable, with `--remove-label`), `create-issue.mjs --label` and `create-label.mjs --name`. `--remove-label` is not checked. A config key keeps consumer repositories able to list their own labels without a code change.

This change adds `gh label create` to `RAW_GH_WRAPPERS`, so the Bash gate denies the raw form for every actor and names `create-label.mjs --name`. The `RAW_GH_WRAPPERS` table that ADR 3761 introduced now also holds `gh label create`.

## Consequences

PR label edits (`gh pr edit --add-label`) and `upsert-checkpoint-verdict.mjs` keep their own paths. `gh label edit`, `gh label clone` and the `gh api` label endpoints stay allowed. The wrapper reads the allowlist from the checkout it runs in. Labels that already exist in a repository are not cleaned up. Core `createIssue` does not check code-constant labels, because its only non-script caller passes `workflow`, which is in the default.
