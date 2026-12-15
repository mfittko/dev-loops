### Fixed

- A quoted heredoc whose text describes a polling loop no longer triggers the wait-tool denial; a loop fed to a shell as a heredoc body, or written directly in the command, stays denied. Quoted loop text that a later command runs and a loop inside a backtick substitution remain accepted gaps (#3258)
