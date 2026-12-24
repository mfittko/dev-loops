# 3912. The GitHub access code becomes the package gh-wire in this repository

## Status

Accepted, 2026-12-24 (https://github.com/mfittko/dev-loops/issues/3912#issuecomment-8042397111)

## Context

The code that calls GitHub is mixed with dev-loops rules. Issue creation also applies the label policy and adds the issue to the board. The merge script holds approvals, gate checks and the merge call. Each change to a GitHub call therefore needs the full review and test scope of dev-loops, and another project gets the code only together with the dev-loops rules in @dev-loops/core.

[Issue 3912](https://github.com/mfittko/dev-loops/issues/3912) asks where the boundary is. [Epic 4471](https://github.com/mfittko/dev-loops/issues/4471) plans the work, and its package slice needs this record.

The record rests on these operator decisions:

| Decision | Date | Source |
|---|---|---|
| v2 uses Octokit as the transport and the `gh` login as the source of the token. The isolation of credentials from agent shells moves to v3. | 2026-12-04 | [issue 2996, scope comment](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7415601203) |
| A published package contains transpiled `.js`. CI installs the packed file and runs it. | 2026-12-04 | [issue 2996, publish comment](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7418035232) |
| Bun is the first choice to compile the command-line tool. | 2026-12-10 | [issue 3913, review comment](https://github.com/mfittko/dev-loops/issues/3913#issuecomment-7569063953) |
| gh-wire is a separate package with its own CI, and it stays in this repository. | 2026-12-10 as a preference, confirmed 2026-12-24 | [issue 3912, follow-up comment](https://github.com/mfittko/dev-loops/issues/3912#issuecomment-7577372110). The confirmation is in the [acceptance](https://github.com/mfittko/dev-loops/issues/3912#issuecomment-8042397111). |
| The language question is closed: gh-wire is a TypeScript package. | 2026-12-11 | [issue 3913, closing comment](https://github.com/mfittko/dev-loops/issues/3913#issuecomment-7614576116) |
| The code is first separated and then moved. Both stages run on `integration/v2`. | 2026-12-24 | [epic 4471](https://github.com/mfittko/dev-loops/issues/4471) |
| Shortcut support is not part of v2.0.0. The npm name of the package is `@dev-loops/gh-wire`, and the command is called `gh-wire`. | 2026-12-24 | [issue 3912, acceptance](https://github.com/mfittko/dev-loops/issues/3912#issuecomment-8042397111) |

The two decisions of 2026-12-04 are also inputs to the v2 architecture record of issue 2996, which is still open. [Issue 2995](https://github.com/mfittko/dev-loops/issues/2995) also asks for TypeScript on Node with Octokit in the same process. It still asks for separated credentials in v2, and the decision of 2026-12-04 moves that part to v3.

The other parts of the decision below were proposed in issue 3912, issue 3913 and epic 4471. The operator accepts them with this record.

## Decision

### Package and dependency direction

1. The reusable GitHub access code becomes the package `packages/gh-wire` in this repository. Its npm name is `@dev-loops/gh-wire`.
2. dev-loops, including `@dev-loops/core`, imports gh-wire. gh-wire imports nothing from dev-loops: no config, gate, loop or runner code. A caller passes config values as arguments.
3. dev-loops uses only the public exports of the package.
4. gh-wire is written in TypeScript. It is a library that runs on Node, and a command-line tool that Bun compiles from the same code. dev-loops uses the library in its own process.

```mermaid
flowchart LR
    D["dev-loops: rules, gates, approvals"] --> W["gh-wire: GitHub operations"]
    A["Other agents"] --> C["gh-wire command-line tool"]
    C --> W
    W --> G["GitHub APIs"]
```

### Who owns what

| Subject | Owner |
|---|---|
| API operations, pagination, retry, rate limits, call log, write guard for tests | gh-wire |
| Facts about issues, pull requests, commits and checks | GitHub. gh-wire reports them and says when a result is incomplete or filtered. It claims no stronger consistency than GitHub gives. |
| Approvals, merge preconditions, gates and gate evidence | dev-loops |
| Trust rules: which comment authors count | dev-loops. gh-wire returns the author data and does not judge it. |
| Credentials: which login is used and who may use it | dev-loops, or the user of the command-line tool. gh-wire uses the login that it gets. It does not store, log or print a token. |
| Specification, status changes, label and board rules | dev-loops |
| Next step after a write with an unknown result | dev-loops. gh-wire reports the result and offers the read that checks it. |

The Tracker interface of [ADR 0037](./0037-tracker-seam-github-builtin.md) stays in force. Its GitHub provider calls gh-wire after the move.

gh-wire contains no Shortcut code. Shortcut can come after v2.0.0 as its own provider behind the Tracker interface.

gh-wire opens no way around the existing protections. A gh-wire command that can write is covered by the same command guards as `gh` before it ships. This is needed because agent shells still hold the `gh` login in v2.

### Result of a write

Each write reports exactly one of these results:

| Result | Meaning |
|---|---|
| confirmed | GitHub confirmed the change. |
| already satisfied | The target state existed before the call. Nothing was written. |
| rejected | The change was refused, and nothing was written. |
| partial | Some steps of the operation were written and others were not. The result names both. |
| unknown | The request may have reached GitHub, but no answer arrived. For an operation with several steps, the result names the steps that GitHub confirmed before. |

After `unknown`, the caller reads the state from GitHub before it writes again. gh-wire repeats a write by itself only when the first request certainly changed nothing. A cancelled local call proves nothing about GitHub.

### Version and release

gh-wire has its own version, release notes, CI job and release workflow. dev-loops takes a new gh-wire version through a dependency update. The operator approves each stable release of gh-wire, as for dev-loops. One pull request may change the package and its caller together.

### When the package leaves this repository

A second repository comes only when at least one of these is true:

- Outside contributors work on gh-wire alone.
- The release or security rules of gh-wire must differ from those of dev-loops. A separate release workflow under the same rules is no such difference.
- Issues about gh-wire crowd out the others.

### Not decided here

- The release tag and the wording of the release approval. `v*` tags and `approve release v<version>` belong to dev-loops today.
- The operations of the first command-line tool, and how it gets its login.
- The synchronous callers of `gh`: slice B4 of epic 4471 decides whether they become asynchronous.
- The v2 runtime architecture, which [issue 2996](https://github.com/mfittko/dev-loops/issues/2996) owns.

### Rejected alternatives

- A separate repository now. It adds maintenance, and a change to the package and its caller would need two pull requests.
- A folder boundary inside `@dev-loops/core`. It gives no own version, no own CI and no use outside dev-loops.
- The `gh` tool or an MCP server behind a thin adapter. dev-loops would still need its own code for complete pagination and for unknown write results. This was not measured.
- Go or Rust. Each adds a second toolchain and a process protocol, and Bun already compiles TypeScript to one executable.

## Consequences

- Slice B1 of epic 4471 can start when its other prerequisites are met. The slices of that epic carry the implementation and its tests.
- A change inside gh-wire needs the package tests and the tests of the dev-loops callers. Unrelated dev-loops changes do not run the full package tests.
- A second version, a second release workflow and a second set of release notes need care.
- The old import paths stay as re-exports during the move, so one slice can be reverted alone.
- The package boundary does not isolate credentials. The command guards stay until v3.
- No gain in speed, request count or token use is claimed, because nothing was measured.
