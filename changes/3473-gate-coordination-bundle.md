### Fixed

- Gate coordination waits for pending or missing required CI on an internal-only PR, and no incomplete-matrix reason reads `#null` (#3473)
- The reviewer loop and the sub-issue list read every page, and the superseded-verdict minimizer touches only the viewer's reviews (#3473)
- The requested-reviewers read fails closed on a payload without a `users` array and names its recovery (#3473)
- The decision-record validator fails a record without a `## Status` or `## Context` section, and record 0062 gets both (#3473)
- Gate coordination results share one `result(fields)` closure, one boundary constant and one CI hold helper (#3473)
