### Changed

- The option `--cache-telemetry` of `gate consolidate-fanin` is removed (#4619)
- `@dev-loops/core` no longer exports `./loop/cache-telemetry-evidence` or `HARNESS_DEFAULT_CAPABILITIES`, `normalizeHarnessCapabilities`, `cacheReuseVeracity`, `fingerprintRequestPrefix`, `TTL_INTENT_VALUES`, `CACHE_BOUNDARY_VALUES` and `CACHE_BOUNDARY_AFTER_SHARED_PREFIX` from `./loop/review-dispatch-plan` (#4619)
- The gate request plan no longer records `planHash`, `capabilities`, or the fingerprint, cache boundary and TTL fields of its groups (#4619)
