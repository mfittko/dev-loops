### Fixed

- `loop startup` and `loop build-envelope` ignore PR closing references to another repository when they bind the target issue and check linked-issue ownership (#3181)
- `loop startup` and `loop build-envelope` refuse a closed or merged PR with `pr_not_open` before any closing-issue selection, ownership read or claim (#3181)
- `loop startup` refuses a PR whose body closes a same-repository issue that GitHub does not link, with `closing_reference_disagreement` (#3181)
