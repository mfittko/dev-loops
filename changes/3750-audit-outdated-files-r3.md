### Changed

- Removed the test-only `buildGateContext` builder from `scripts/github/write-gate-context.mjs`. Its tests now run the production functions or `main()` (#3750, #3677)
- Removed the unused `collectStaleSurfaceHits` export and five stale test timing entries (#3750)
