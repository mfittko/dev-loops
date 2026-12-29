### Changed

- A merge that loses a race against another merge is rejected as a conflict in `@dev-loops/gh-wire`, so it can be tried again (#4628)
- `stage-reviewer-draft` posts its pending review through gh-wire and no longer starts `gh` for it (#4628)
- The commit containment, review request, body disposition and carried convergence reads use gh-wire (#4628)
- The PR head read of the audit and reply commands uses gh-wire (#4628)
- A failed read of these reports the error text of the request (#4628)
- `reconcile-gate-evidence-status`, the CI check of `reconcile-draft-gate`, the head-declared keys fetch and the post-merge actions no longer start `gh` for API calls (#4628)
- A re-run with a lost answer in `reconcile-gate-evidence-status` names the run to read before a retry (#4628)
- The post-merge actions read the changed files from the file list of the pull request, so `onlyIfChanged` also applies above 300 files. The repository comes from `GH_REPO`, else from the origin remote (#4628)
- The gate detector, the fixer work order and the fixer disposition verifier read the pull request through gh-wire (#4628)
- The gate detector reads the pull request facts in one query and lists every changed file (#4628)
