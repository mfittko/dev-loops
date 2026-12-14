### Fixed

- A command that writes a quoted heredoc whose text describes a polling loop no longer triggers the wait-tool denial, and a loop that a heredoc, substitution or shell actually runs stays denied. The newly allowed loop text is quoted text and data heredocs, plus the existing backtick-substitution gap (#3258)
