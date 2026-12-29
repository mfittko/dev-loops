### Changed

- The `loop check-*` commands run on one runner; an unknown option gives one `Unknown argument` text and a `-`-leading value reads as missing (#4622)
- `gate check-judge-decision` now refuses an unknown option or argument with exit code 1 instead of ignoring it (#4622)
