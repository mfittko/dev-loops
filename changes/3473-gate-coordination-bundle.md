### Fixed

- Gate coordination waits for pending or missing required CI on an internal-only PR instead of reaching final approval, and an incomplete-matrix reason without a linked issue number no longer reads `#null` (#3473)
- The reviewer loop and the sub-issue list read every page, the requested-reviewers read fails closed on a payload without a `users` array and names its recovery, and the superseded-verdict minimizer touches only reviews the viewer wrote (#3473)
- The decision-record validator fails a record without a `## Status` or `## Context` section (`ADR-TEMPLATE-SECTIONS`), and record 0062 gets both (#3473)

### Changed

- Gate coordination results share one `result(fields)` closure, one `PRE_APPROVAL_BOUNDARIES` constant and one CI hold helper, and the inline final-approval tails are gone because the post-passes already apply both guards (#3473)
