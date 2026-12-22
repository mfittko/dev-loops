### Fixed

- A gate round now refuses an angle result that another reviewer execution wrote or overwrote; reviewers stamp `executionIdentity` on each result (#2499)
- `--same-head-retry` now works only for a unit emitted as a retry, and a dead judge is replaced by a new judge emission (#2499)
