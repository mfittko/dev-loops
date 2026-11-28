### Changed

- Tests in `packages/core/test` and `test/` no longer write to the checkout, read its `.devloops`, leak temp dirs or depend on ambient env (#3477)
- Redundant and cannot-fail tests in those folders are deleted or repaired (#3477)
- `createRemediationIssue` takes an optional `exec` that defaults to `ghSync`, so tests no longer create real issues (#3477)
- `verifyFixerDisposition` accepts `open`, `link` and `rm` in its deps, so publication failures are testable (#3477)
- New rule `STYLE-TEST-ASSERTS-BEHAVIOR` in the contract style guide: a test calls the enforcing code and asserts the refusal (#3477)
