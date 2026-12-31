### Changed

- A raw `gh pr ready` now passes only when `ready-for-review` would: it also refuses a ready PR, a spike or title marker, and CI that is not green where CI is required (#4661)
- `gh pr ready --undo` on a ready PR is now refused too; `dev-loops pr convert-to-draft` replaces it (#4661)
- Both readiness commands print the same text for a missing or stale draft gate verdict and for open threads; a carried verdict follows `requireCi` in both (#4661)
