### Fixed

- A reject close on the findings-json path quotes the judge rationale, and the launcher prints a skipped checkout directory as a quoted string (#3952)
- The PR viewer no longer answers "Envelope unavailable" for a closed PR when a warning line precedes the JSON on stderr (#3952)
- A gate close reply reads the human-lead summary line of a finding (#3952)
