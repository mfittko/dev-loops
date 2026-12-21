### Fixed

- Pi children keep the lane id across heartbeats. Carrier-free Pi runner claims and takeovers without `--run-id` reuse or publish the lane file under lock in linked worktrees (#3857)
- Pi PR startup checks the owner before heartbeating for UI review or validated `--input`, including linked issues. `--ux-refine` does not heartbeat (#3857)
- File-based Pi claims, takeovers and watches recheck the lane id under lock. Publication and handoff keep the file if the scan finds another live owner or is inconclusive (#3857)
- Pi startup previews cannot refresh a different session's lane, and stale-owner recovery for carrier-free linked-worktree Pi claimants publishes the successor's id (#3857)
