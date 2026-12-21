### Fixed

- Pi children keep the lane id across heartbeats. Carrier-free Pi runner claims and takeovers without `--run-id` reuse or publish the lane file under lock in linked worktrees (#3857)
- Pi PR startup checks the owner before heartbeating for UI review or validated `--input`, including linked issues. `--ux-refine` does not heartbeat (#3857)
- Pi startup and implicit runner acquisition serialize lane publication. Refusals preserve live lane ids and prior claims, and PR previews skip stale-owner heartbeats (#3857)
