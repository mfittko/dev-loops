### Added

- `loop usability-provision` boots an isolated app per usability tester for a PR or branch head, and a shared browser driver captures its states (#3131)
- `loop ui-review-provision` stops each git call that pins a PR head after 300 s and ignores an inherited `GIT_DIR` (#3131)
