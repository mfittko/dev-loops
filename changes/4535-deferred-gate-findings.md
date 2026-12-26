### Fixed

- `refresh-pr-base.mjs` and `reconcile-draft-gate.mjs` no longer write when they cannot confirm the PR state or read the reviews (#4535)
- A pending operator decision reaches the operator when every other act item is closed (#4535)
- Gate comments keep code spans intact next to Copilot summon tokens (#4535)
- Some refusals now name their next action (#4535)
- Issue startup from an `issue-<n>-<slice>` worktree binds that worktree (#4535)
