### Fixed
- The emit-fixer-work-order test file resolves the emitter, pull script, hooks and agent contract from its own location instead of the process cwd, so a targeted run from another directory no longer fails 80 tests on missing paths (#3302)
