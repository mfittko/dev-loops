### Changed

- `loop startup` writes the assignee last, after every refusal and the PR runner claim. A refused start writes no assignee, and a failed write releases the runner claim (#4625)
- `loop startup` with `--no-reconcile` or the inspection bypass, and no `--claim`, writes no lane heartbeat, runs no board self-heal and runs no git fetch (#4625)
