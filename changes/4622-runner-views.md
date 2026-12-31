### Changed

- The view, list, label, comment-edit, draft and handoff commands run on the command runner, and an unknown option names its recovery (#4622)
- These commands now refuse `--help=<value>` (#4622)
- `detect-linked-issue-pr` and `resolve-handoff-candidates` refuse a wrong `--jq`/`--fields` (exit 2) before the first GitHub call (#4622)
- `restore-ready` reports an argument error (exit 1) before the trust settings load; refused settings gave exit 3 (#4622)
