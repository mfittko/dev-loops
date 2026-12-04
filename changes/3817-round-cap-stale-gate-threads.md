### Fixed
- At the Copilot round cap, gate coordination leaves open stale gate act threads out of its thread count, so the next `pre_approval_gate` round runs and closes them instead of deadlocking the PR (#3817)
