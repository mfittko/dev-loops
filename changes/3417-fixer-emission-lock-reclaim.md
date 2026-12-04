### Fixed

- The fixer emitter writes an owner record into its emission lock, reclaims a dead same-host emitter's lock, and adds --reclaim-stale-lock for empty, unparseable and unheld locks (#3417)
