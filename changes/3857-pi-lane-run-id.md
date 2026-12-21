### Fixed

- Pi children keep the lane id across heartbeats. Carrier-free Pi runner claims and takeovers without `--run-id` reuse or publish the lane file under lock in linked worktrees (#3857)
- Pi PR startup checks the owner before heartbeating for UI review or validated `--input`, including linked issues. `--ux-refine` does not heartbeat (#3857)
- Pi lane publication refuses on unreadable incumbents and serializes with file-based runner renewal and handoff cleanup. Handoff keeps the file while another live PR uses it (#3857)
- Pi startup previews cannot refresh a different session's lane, and stale-owner recovery for carrier-free linked-worktree Pi claimants publishes the successor's id (#3857)
