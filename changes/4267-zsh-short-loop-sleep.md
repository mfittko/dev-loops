### Fixed

- The wait-loop deny reads text after an unquoted `)` as a command, so a shell or `eval` payload behind a case label, zsh word list or arithmetic header now counts (#4267)
