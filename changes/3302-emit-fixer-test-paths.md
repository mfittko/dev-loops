### Fixed
- The emit-fixer-work-order test file finds its scripts and contracts from its own location, so a run from another directory no longer fails 81 tests, and its cases get a 30 s per-test ceiling so CI load no longer times one out (#3302)
