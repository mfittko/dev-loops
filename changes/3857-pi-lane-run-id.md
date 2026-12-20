### Fixed

- Pi children keep the lane id across heartbeats. Carrier-free Pi runner claims and takeovers without `--run-id` reuse or publish the lane file under lock in linked worktrees (#3857)
- Pi PR startup checks the owner before heartbeating for UI review or validated `--input`, including linked issues. `--ux-refine` does not heartbeat (#3857)
- Pi startup for a PR and implicit runner acquisition preserve a lane file still used by a live owner of another PR (#3857)
