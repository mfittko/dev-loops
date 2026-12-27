### Changed

- The option `--cache-telemetry` of `gate consolidate-fanin` is removed (#4619)
- `@dev-loops/core` no longer exports `./loop/cache-telemetry-evidence` (#4619)
- `./loop/review-dispatch-plan` no longer exports `HARNESS_DEFAULT_CAPABILITIES`, `normalizeHarnessCapabilities`, `cacheReuseVeracity` or `fingerprintRequestPrefix` (#4619)
- `./loop/review-dispatch-plan` no longer exports `TTL_INTENT_VALUES`, `CACHE_BOUNDARY_VALUES` or `CACHE_BOUNDARY_AFTER_SHARED_PREFIX` (#4619)
- The gate request plan no longer records `planHash`, `capabilities`, or the fingerprint, cache boundary and TTL fields of its groups (#4619)
