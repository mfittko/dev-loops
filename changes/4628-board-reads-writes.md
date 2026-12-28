### Changed

- Queue board reads and writes go through gh-wire and start `gh` only for the login (#4628)
- A board write is sent once; a lost answer or server error is reported as unknown, with `queue list` as the next read; `queue ensure` names a second `queue ensure` run (#4628)
- Board reads refuse a cut list or a missing field; errors carry the message of GitHub without the prefix `gh api graphql failed:` (#4628)
