### Fixed

- `pr create` and `edit-pr` read the write back after a GitHub `Something went wrong` error. A landed create or body edit reports success. A lost write reports the error with a `recovery` field (#3949)
