### Changed

- A merge that loses a race against another merge is rejected as a conflict in `@dev-loops/gh-wire`, so it can be tried again (#4628)
- `stage-reviewer-draft` posts its pending review through gh-wire and no longer starts `gh` for it (#4628)
- The commit containment check, the Copilot review request status, the body disposition records, the carried convergence and the PR head read of the audit and reply commands read GitHub through gh-wire. A failed read now reports the error text of the request (#4628)
