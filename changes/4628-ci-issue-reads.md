### Changed

- CI and issue reads go through the gh-wire package and start `gh` only for the login (#4628)
- A used-up REST limit on a CI check read ends probe-ci-status, wait-pr-checks, the watch cycle and Copilot loop state detection with `RATE_LIMITED`; before: pending or a missing signal (#4628)
- On that limit, `rerun-failed-ci --check-state-mismatch` ends with `RATE_LIMITED`; before: `no_check_state_mismatch` (#4628)
- On that limit, `verify-fixer-disposition` still refuses `ci_unknown`, now with code `RATE_LIMITED` and reset time (#4628)
- `view-issue.mjs --json` knows a fixed field list; an unknown field is refused with that list (#4628)
