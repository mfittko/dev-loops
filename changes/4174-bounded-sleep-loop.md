### Changed

- A `for i in {a..b}` loop that only checks a local condition and sleeps at most 170 seconds in total is no longer denied (#4174)
- A sleep loop inside a backtick substitution is now denied (#4174)
