### Changed

- CI and issue reads go through the gh-wire package and start `gh` only for the login (#4628)
- A rate limit on a CI check read ends `probe-ci-status.mjs` with `RATE_LIMITED`; it no longer polls on as pending (#4628)
- `view-issue.mjs --json` knows a fixed field list; an unknown field is refused with that list (#4628)
