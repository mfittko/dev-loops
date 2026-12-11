### Changed

- `resolve-gate-dispatch` no longer reads a judge record or prints `track` and `trackReason`; the `--judge-record`, `--labels` and `--head-sha` flags are removed (#3784)
- `judge-pass` no longer withholds a repeated act item or prints `escalations` and `escalationsSkipped`; every act item reaches the fixer (#3784)
- `refinement.requireCopilotConvergenceAtLatestHead` is removed and a config that sets it fails validation; one converged Copilot review always stands for later heads (#3784)
- `@dev-loops/core` drops the `./config/judge-track` and `./loop/gate-recurrence` subpath exports (#3784)
- `@dev-loops/core/config` drops `resolveRequireCopilotConvergenceAtLatestHead`, `GATE_LIGHT_LABEL` and `GATE_REDUCED_LABEL` (#3784)
- `@dev-loops/core` drops `COPILOT_ABSENT_REVIEW_DISPOSITION.DOCS_ONLY_SUPPRESSION`, and `resolveReviewProportionality` drops its `judgeTrack` input and `track` and `trackReason` outputs (#3784)
- `request-copilot-review` no longer returns `suppressed_post_convergence_docs_only`, and `merge-pr` no longer grants `docs_only_suppression` (#3784)
