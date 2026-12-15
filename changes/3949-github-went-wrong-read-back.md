### Fixed

- `pr create` and `edit-pr` read the write back after a GitHub `Something went wrong` error. A landed write reports success. A lost write reports the error with `recovery` (#3949)
