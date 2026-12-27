### Changed

- `loop startup` returns `needs_reconcile` for a given current state that is not valid, also with an issue shorthand (#4619)
- The routing module no longer exports `evaluatePublicDevLoopRouting`; use `resolveAuthoritativeStartupResumeBundle` (#4619)
- The routing inputs `target` and `watch` and the trace field `watchRequested` are removed (#4619)
