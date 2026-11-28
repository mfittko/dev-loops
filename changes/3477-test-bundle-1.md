### Changed

- Tests in `packages/core/test`, `test/` and its contract, docs, pages, projects and release folders no longer write to the checkout, read its `.devloops`, leak temp dirs or depend on ambient env; redundant and cannot-fail tests are deleted or repaired (#3477)
- `createRemediationIssue` takes an optional `exec` that defaults to the existing `ghSync`, so tests no longer create real issues (#3477)
- `verifyFixerDisposition` accepts `open`, `link` and `rm` in its deps so construction publication failures are testable through the public verifier (#3477)
- New rule `STYLE-TEST-ASSERTS-BEHAVIOR` in the contract style guide: a test calls the enforcing code and asserts the refusal or the rule ID (#3477)
