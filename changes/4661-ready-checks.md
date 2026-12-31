### Changed

- A raw `gh pr ready` now passes only when `ready-for-review` would, so it also refuses a PR that is already ready, has a spike or title marker, or has red CI (#4661)
- Both readiness commands print the same text for a missing or stale draft gate verdict and for open threads; a carried verdict follows `requireCi` in both (#4661)
