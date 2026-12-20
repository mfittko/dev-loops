### Fixed

- Pi children keep the lane id across heartbeats. Carrier-free Pi runner claims and takeovers without `--run-id` reuse or publish the lane file under lock in linked worktrees (#3857)
- Pi PR startup, including validated input and matching UI review, checks the live owner before updating the local heartbeat. A foreign owner keeps its claim and lane file (#3857)
