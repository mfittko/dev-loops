### Changed

- `merge-pr` detects a stable release PR itself: a consumer PR that bumps its root version to a stable one now needs a fresh operator approval (#4534)
- `merge-pr --check` reports a PR that is only behind its base as `base_not_integrated` alone (#4534)
