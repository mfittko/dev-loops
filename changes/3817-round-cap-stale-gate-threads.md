### Fixed
- At the Copilot round cap, gate coordination leaves stale gate act threads out of its thread count, so the next `pre_approval_gate` round runs and closes them instead of deadlocking the PR (#3817)
- A gate round reruns a disabled carry-forward angle such as `threat-model` when the prior round holds an open act item of it, so the fixed-act close resolves the thread (#3817)
