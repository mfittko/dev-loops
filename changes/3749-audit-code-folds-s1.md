### Changed

- Gate and release scripts share one cap-round ledger read, login lookup and deferred-thread check; `create-issue` and `reply-resolve-review-thread` refuse a `null` body (#3316, #3392, #3445)
