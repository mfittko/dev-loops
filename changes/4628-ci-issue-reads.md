### Changed

- The shared CI and issue view and list reads of `@dev-loops/core` go through gh-wire and start `gh` only for the login; scripts with direct `gh` calls are unchanged (#4628)
- A used-up REST limit on a CI check read ends wait-pr-checks with `RATE_LIMITED`; before: pending or a missing signal (#4628)
- It ends probe-ci-status, the watch cycle and Copilot loop state with `GitHub rate limit exceeded` and the reset time (#4628)
- On that limit, `rerun-failed-ci --check-state-mismatch` ends with the error `GitHub rate limit exceeded` and its reset time; before: `no_check_state_mismatch` (#4628)
- On that limit, `verify-fixer-disposition` still refuses `ci_unknown`, now with the reset time (#4628)
- `view-issue.mjs --json` knows a fixed field list; an unknown field is refused with that list (#4628)
