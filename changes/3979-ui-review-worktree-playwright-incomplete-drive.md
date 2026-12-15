### Fixed

- UI review loads `@playwright/test` from the reviewed worktree and names the worktree when it is missing (#3979)
- A UI review whose drive ran 0 steps posts a `COMMENT` review marked incomplete instead of a clean `APPROVE` (#3979)
