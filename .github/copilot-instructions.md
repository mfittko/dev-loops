# Copilot instructions — dev-loops

Before drafting or revising GitHub prose, read and apply the [GitHub prose contract](../skills/docs/github-prose.md). When delegating authorship, give the author the contract's resolved path in the assignment.

Single entrypoint: `dev-loop`. Prefer GitHub-first path. KISS, SRP, YAGNI.
Work test-first. Run targeted checks by default; request local full validation only through `dev-loops-run --repo-root <checkout> cli/index.mjs gate resolve-validation`. Use the repository-pinned Bun 1.4.1 for contributor installs, scripts, and unit tests; preserve Node `>=24` consumer execution and npm registry/publication commands.

## PR body rules

- Use the PR template at `.github/pull_request_template.md`.
- Render acceptance criteria, definition-of-done items, and task lists as real GitHub markdown checkboxes (`- [ ]` / `- [x]`).
- Never wrap checkbox markers like `[x]` in backticks.

## Canonical rule docs (single owner per rule)

Confirmation → `../skills/docs/confirmation-rules.md`
Stop conditions → `../skills/docs/stop-conditions.md`
Anti-patterns → `../skills/docs/anti-patterns.md`
Validation → `../skills/docs/validation-policy.md`
Merge preconditions → `../skills/docs/merge-preconditions.md`
Structural quality → `../skills/docs/structural-quality.md`

## Per-strategy entrypoint briefings

`../skills/docs/entrypoint-strategies.md` — load the per-strategy section for the routed strategy.

## Key helpers

Startup: `dev-loops-run scripts/loop/resolve-dev-loop-startup.mjs`
Create PR (always draft, self-assigned by default): `dev-loops-run scripts/github/create-pr.mjs ...` (`--assignee @me` is the default)
Gate: `dev-loops-run scripts/github/upsert-checkpoint-verdict.mjs`
Branch guard: `dev-loops-run scripts/loop/pre-commit-branch-guard.mjs`

## Contracts

[Public Dev Loop Contract](../skills/docs/public-dev-loop-contract.md)
[Worktree Guidance](../skills/docs/worktree-guidance.md)
