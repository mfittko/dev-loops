### Fixed

- `loop startup --pr <n> --claim` takes the PR runner claim for the lane run id, also after a handoff, reports it as `runnerClaim` and refuses with `active_run_exists` when another run holds it (#3848)
