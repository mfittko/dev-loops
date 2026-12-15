### Fixed

- A quoted heredoc that only describes a polling loop no longer triggers the wait-tool denial; a loop fed to a shell as a heredoc body or written directly stays denied (#3258)
