### Added

- `dev-loops loop implementation-brief` lists the tracked source and `.github/workflows` files that name a touched module by repo-relative path under `importers` (#3407)

### Changed

- `emit-fixer-work-order.mjs` drops `--allowed-path`; every fixer work order carries `allowedPaths: ["."]` (#3407)
