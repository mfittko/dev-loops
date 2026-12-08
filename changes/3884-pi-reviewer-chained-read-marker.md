### Fixed

- Every Pi reviewer denial ends with one `REVIEW_READ_BOUNDARY` marker and the command stays denied; the reviewer takes its next read from the work order's pinned evidence or returns a blocked result that quotes the denial; the gate coordinator stops a round with a blocked unit as `units_stalled` and keeps finished sibling reviews (#3884)
