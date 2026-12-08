### Fixed

- Every Pi reviewer denial now ends with the `REVIEW_READ_BOUNDARY` marker: the command stays denied, and the reviewer reads pinned evidence with the native read tool or returns a blocked result that quotes the denial. The gate coordinator stops on a blocked or result-less unit as `units_stalled` and keeps the finished sibling reviews, so the round resumes at the same head (#3884)
