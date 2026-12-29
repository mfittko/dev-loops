### Changed

- The eight `scripts/loop/check-*.mjs` commands run on one runner; an unknown option gives one `Unknown argument` text and a `-`-leading value reads as missing (#4622)
- `scripts/loop/check-judge-decision.mjs` now refuses an unknown option or argument with exit code 1 instead of ignoring it (#4622)
- Each size budget git diff read has a 120 s timeout and fails closed (#4622)
