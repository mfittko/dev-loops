# 4760. The repository owns the browser test policy in `.devloops`

## Status

Accepted, 2027-01-02 ([issue 4760](https://github.com/mfittko/dev-loops/issues/4760)).

## Context

The published core held page names and CI job names of the dev-loops repository. Another repository with a page below `docs/articles` or `docs/presentations` could not meet the browser test requirement.

## Decision

1. The `uiE2e` key of `.devloops` holds the policy: `pages` (repo-relative patterns) and `checks` (CI check names). The base branch of the pull request owns both lists. Without a base branch name, the settings of the checkout apply.
2. A repository without the key has no browser test requirement. The designer review keeps its fixed paths (ADR 0041) and stays required.
3. The core registers no page. In dev-loops, `test/contracts/ui-e2e-pages-contract.test.mjs` checks on the pull request head that each page of `uiE2e.pages` has a browser suite in a job of `uiE2e.checks` and that a change of the page turns that job on.
4. For an open pull request with changed files, `detect-pr-gate-coordination-state` refuses with `config_load_failed` when the base settings cannot be read or do not load. This also applies in a repository without the key, because the detector cannot know that the key is absent.

## Consequences

A pull request cannot change its own requirement. A new policy applies after its merge. One pull request can add a page and its suite. A repository that keeps the requirement sets `uiE2e`.
