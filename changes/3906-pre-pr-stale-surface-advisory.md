### Changed

- Breaking: `loop pre-pr-review` records a review with unaddressed stale-surface hits and no longer takes `--skips-file` (strict parsing now rejects the flag); three exports left the `@dev-loops/core` stale-surface-hits subpath: `unaddressedStaleSurfaceHits`, `staleSurfaceTruncatedHit` and `STALE_SURFACE_TRUNCATED_SITE` (#4077)
