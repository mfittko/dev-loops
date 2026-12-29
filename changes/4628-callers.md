### Changed

- A merge that loses a race against another merge is rejected as a conflict in `@dev-loops/gh-wire`, so it can be tried again (#4628)
- `stage-reviewer-draft` posts its pending review through gh-wire and no longer starts `gh` for it (#4628)
- The commit containment, review request, body disposition and carried convergence reads use gh-wire (#4628)
- The PR head read of the audit and reply commands uses gh-wire (#4628)
- A failed read of these reports the error text of the request (#4628)
