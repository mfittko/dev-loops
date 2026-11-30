### Fixed

- A plan-mode gate wait that times out now carries a dead-unit remedy: re-dispatch a unit once when its final completion notification arrived and a `--timeout 0` run still lists it as missing, then stop with units_stalled on a second dead result (#3091)
