### Changed

- `loop startup --issue` refuses a P3 issue, a refused issue and an issue without a triage verdict, unless it has an open closing PR (#4871)
- `issue triage --record` posts the verdict of a judge on an issue and adds its priority label (#4871)
- `loop info --issue` shows the triage answer beside the startup state (`Triage:` line, `startup.triage` in JSON) and shows `Startup: unavailable` on a resolver error (#4871)
