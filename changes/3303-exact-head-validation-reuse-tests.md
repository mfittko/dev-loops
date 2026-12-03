### Added

- Tests pin exact-head validation reuse: one local full run for both lifecycle gates at one head, zero local runs on green current-head CI, and no reuse across a head or toolchain change (#3303)
- `gate resolve-validation --profile auto` selects the profile and gate suites from the changed paths and the base `validation.paths`, and gate runbook step 2 runs that one fixed command (#3303)
- `gate resolve-validation --profile auto` falls back to full-repository validation when the diff cannot be resolved, and a rename selects full-repository validation (#3303)
