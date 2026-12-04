### Fixed
- A hook deny of a path in the merge approval record directory now ends with the escalate stop marker, so a Read of it no longer loops (#3522)
- Gate briefs no longer ban `cat` and `head`, which no hook enforces (#3522)
