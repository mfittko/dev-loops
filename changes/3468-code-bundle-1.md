### Changed

- Deleted dead code and duplicate helpers: one `FULL_HEAD_SHA_RE`, `shellQuote`, `assertPlausibleRef`, `assertGhSuccess`, `gitEnvNoDirOverrides`, `deepFreeze`, `isNonEmptyString` and `escapeRegExp`; `runChild` takes `cwd` and `runCommand` is gone (#3468)

### Fixed

- `analyzeT0` skips a malformed name-status line, `diffHasSecuritySeam` reads `+++ ` and `--- ` as file headers only outside a hunk, the queue driver failure move keeps `lastSyncedColumn` current, and `standing-authorization` resolves a default branch name that contains a slash (#3468)
