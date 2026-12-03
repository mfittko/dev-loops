### Fixed

- The draft-gate coordination test restores `process.exitCode` to 0 instead of `undefined`, so Bun no longer exits 1 after 242 passing tests, and a duplicate strict-flag test of `resolve-verdict-ledger-source.mjs` is removed (#3751)
