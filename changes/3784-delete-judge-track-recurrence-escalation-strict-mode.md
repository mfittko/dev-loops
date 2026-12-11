### Changed

- `resolve-gate-dispatch` no longer reads a judge record or prints `track` and `trackReason`; the `--judge-record`, `--labels` and `--head-sha` flags are removed (#3784)
- `judge-pass` no longer withholds a repeated act item or prints `escalations` and `escalationsSkipped`; every act item reaches the fixer (#3784)
- `refinement.requireCopilotConvergenceAtLatestHead` is removed and a config that sets it fails validation; one converged Copilot review always stands for later heads (#3784)
- `request-copilot-review` no longer returns `suppressed_post_convergence_docs_only`, and `merge-pr` no longer grants `docs_only_suppression` (#3784)
