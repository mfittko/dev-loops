# 2996. A controller owns merge order, base refresh and coordinator runs in v2.0.0

## Status

Accepted, 2026-12-27 ([issue 2996](https://github.com/mfittko/dev-loops/issues/2996)); [operator decision of 2026-12-27](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8127516372) with [five corrections](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8127932557).

Amends [ADR 0074](./0074-deterministic-reconciliation-owns-mechanical-transitions.md) for sections 9, 10 and 11: in v2, GitHub enforces the expected head of a merge, and the controller checks the claim and the other preconditions itself directly before the call. After a crash it never observes a coordinator that still runs. It starts a new one after the operator has confirmed the end of the old one (D7).

Amends [ADR 0081](./0081-harness-mediated-agent-io-context-contained.md) for sections 1 and 6: in v2, the coordinator that the controller starts is a `process_owned` process. Its workers stay `harness_agent`.

## Context

[Issue 2996](https://github.com/mfittko/dev-loops/issues/2996) asks for one record of the v2.0.0 runtime architecture. [Epic 2995](https://github.com/mfittko/dev-loops/issues/2995) holds the product goal: the application, and no longer an agent conversation, coordinates the work on a pull request (PR). Its body still describes the scope of 2026-10-31.

In v1 the harness session starts each coordinator, resumes it after each hand-back and orders the merges. The [scope decision of 2026-12-04](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7415601203) names merge order, base refresh, claims, hand-back and resume as the steps that cause most operator work.

These operator decisions are fixed inputs:

| Operator decision | Date | Source |
|---|---|---|
| Claude Code is the primary frontend and default worker. Codex and Pi are worker backends. | 2026-10-30 | [harness roles](https://github.com/mfittko/dev-loops/issues/2995#issuecomment-6525868020) |
| Adaptive sub-loops with controlled dispatch, native sandboxing first, macOS first with Linux from the outset, effect guarantees per operation, existing local subscriptions keep working. | 2026-10-31 | [epic revision](https://github.com/mfittko/dev-loops/issues/2995#issuecomment-6546311049) |
| Port the deterministic core first, then move control flow into the controller. | 2026-12-04 | [delivery order](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7414687327) |
| Middle option: the gate round loop as controller code and credential isolation move to v3. | 2026-12-04 | [scope](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7415601203) |
| The checkout runs `.ts` directly. The published package holds transpiled `.js`. | 2026-12-04 | [publish split](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-7418035232) |
| SOLID compliance is a release condition of v2.0.0. The stable release is planned for February 2027, and the operator chooses the date on 2027-01-04. This replaces the January dates of 2026-12-16. | 2026-12-27 | [release condition](https://github.com/mfittko/dev-loops/issues/2995#issuecomment-8118772494) |
| gh-wire is a TypeScript package in this repository and holds the GitHub access code. | 2026-12-24 | [ADR 3912](./3912-gh-wire-package-in-this-repository.md) |
| v2 slices run on `integration/v2`. Nothing flows from it to `main` before the cutover. | 2026-12-24 | [epic 4471](https://github.com/mfittko/dev-loops/issues/4471) |
| D1. The middle option is the scope of v2.0.0 in this record. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8103753995) |
| D2. The controller starts and resumes one coordinator process for each PR through the harness command line. Reviewers, judge and fixer stay native subagents of that coordinator. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8103753995) |
| D3. SQLite holds the claims, planned actions and results of the controller. The gate ledgers stay files. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8103753995) |
| D4. Native sandboxing moves to v3 together with the credential isolation. This changes that part of the decision of 2026-10-31. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8104134787) |
| D5. The controller of v2.0.0 starts only Claude Code. A person can start Codex and Pi runs by hand. A PR with Claude Code as developer and Codex as reviewer comes with v3. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8104134787) |
| D6. v1 and v2 never run at the same time in one checkout. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8104134787) |
| D7. Running workers do not survive a crash of the controller. The database has no export, backup or restore. | 2026-12-26 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8104134787) |
| D8. The controller can start and resume runs on Pi in v2.1, or in v3 at the latest. | 2026-12-26 | [operator direction](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8104214729) |
| D9. v2.0.0 supports the controller on macOS. All other commands also work on Linux. Linux support of the controller follows when it is needed. This changes that part of the decision of 2026-10-31. | 2026-12-27 | [recorded answer](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8127516372) |
| D10. After the switch, an older v1 can still run some writing commands. A checklist in the switch command covers them. Two exceptions are named in section 7. | 2026-12-27 | [answer on the list](https://github.com/mfittko/dev-loops/issues/4627#issuecomment-8120474936), [answer on the exceptions](https://github.com/mfittko/dev-loops/issues/4627#issuecomment-8124263988) |

## Decision

How to read this section: a statement marked D1 to D10, or "operator decision", is decided by the sources above. A statement marked U1 to U8 depends on a mechanism that needs a probe. Section 10 holds the result of each probe, or names it as open. Every other statement is a proposal, and the operator accepts it with this record. The phases P1 to P5 and P2-X are those of epic 2995.

### 1. Scope (D1)

| Part | v2.0.0 | v3 |
|---|---|---|
| Deterministic core and command-line surface | Ported to TypeScript with the same commands (operator decision, 2026-12-04) | |
| GitHub access | gh-wire with Octokit. `gh` stays the source of the login (operator decision, 2026-12-04) | |
| Merge order, base refresh, claims, hand-back and resume of coordinators | Controller | |
| Gate round loop: fan-out, fan-in, judge, fix passes | Coordinator agent on the ported core | Controller |
| GitHub credentials | Agent shells keep the `gh` login, and the command guards stay | Agents hold no GitHub credentials |

v2.0.0 no longer holds these requirements of the epic body. The last column of the table names the decision behind each row. A row without one is a proposal. Two parts of the operator decision of 2026-10-31 move to v3: controlled dispatch of sub-loops (D1, D2) and native sandboxing (D4).

| Epic requirement | What v2.0.0 drops or narrows | Destination |
|---|---|---|
| Lifecycle row, AC2: the application admits child work and starts every worker | The coordinator dispatches its workers itself. The controller owns the steps between coordinator runs. | v3 (D1, D2) |
| AC3: a running worker survives the loss of the controller and is collected after the restart | Dropped. An interrupted run is replaced by a fresh one after its end is confirmed. | v3, with the gate loop (D7) |
| AC4, the native sandbox of AC14, and the protection of the installed engine in AC15 | No isolation of credentials, evidence, database or engine from an agent of the same user. The pinned, installed engine stays required. The controller supports macOS only (D9). The other commands stay supported on Linux, including Linux CI. | v3 (D1, D4). Linux for the controller: when it is needed (D9). |
| Frontend row, AC9: Codex as a qualified backend, and Claude Code development with Codex review in one lifecycle | The controller launches Claude Code only, and one PR runs under one harness. | Pi launcher v2.1, or v3 at the latest (D8). Codex launcher after v2.0.0. Mixed lifecycle v3 (D5). |
| AC5: provenance of proposals, delivery of later inputs to a running worker | Work orders and receipts stay as in v1. New GitHub facts reach the next coordinator run. | v3 |
| AC10, AC12: limits and progress of each worker, measured improvement | Status and the comparison with v1 cover the PR, the coordinator run and the controller steps. | v3 for the gate loop |
| AC11: tests of a takeover between v1 and v2 | v1 and v2 never share a checkout at the same time (section 7). | Not needed (D6) |
| AC17: accepted evidence and accounting in SQLite, export, backup and restore | Evidence stays in the gate files. A lost database is replaced by a new one (section 5). | Dropped until a need is shown (D3, D7) |

AC1, AC6, AC7, AC8, AC13, AC16 and the rest of AC11 hold for the v2.0.0 scope.

### 2. Parts and boundaries

The controller is one foreground Node process for one main checkout of one repository. It is a folder `scripts/controller/` in the existing `dev-loops` package, and it adds no package. The operator starts it in a terminal or through a service of the operating system. dev-loops installs no service. On another platform than macOS the controller refuses its start before it takes a lock or a claim (D9). Section 3 names the commands that refuse inside a harness session.

| Part | Task | Existing code it builds on |
|---|---|---|
| Loop | Reads the state of each managed PR, runs one action, reads again. It never replaces a failed action with another one. | `ROUTINE_NEXT_ACTIONS` in `scripts/loop/_coordinator-handback.mjs` |
| Decisions | Pure functions of the ported core that choose the next action and hold the merge, approval and gate rules | `detect-pr-gate-coordination-state.mjs`, `evaluateConductorRouting` ([ADR 0004](./0004-conductor-ownership-and-routing-authority.md)) |
| Store | Claims, planned actions, results and requests (D3) | New, on `node:sqlite` |
| Launcher | Starts, reads and stops a coordinator process (D2). Only this part knows a harness command line. | `packages/core/src/claude/headless-entry.mjs` |
| Lane operations | Base refresh and merge, with the same checks as v1 | `scripts/loop/refresh-pr-base.mjs`, `scripts/github/merge-pr.mjs` |

gh-wire makes the GitHub API calls and reports the result of each write. It holds no controller rule. Pushes go through git.

```mermaid
flowchart TD
    O["Operator"] --> F["Harness session or terminal"]
    F -->|"start, stop, status; resume from a terminal only"| DB[("SQLite")]
    F -->|"approval, as in v1"| GH["GitHub"]
    C["Controller process"] -->|"reads requests, writes claims, actions, results"| DB
    C -->|"asks for the next action"| D["Ported core: decisions"]
    C -->|"starts and stops its child"| K["Coordinator process, one for each PR"]
    K -->|"hand-back packet"| C
    K -->|"dispatches"| S["Native subagents: reviewers, judge, fixer"]
    K --> T["Ported CLI commands"]
    S --> T
    T -->|"write"| G[("Gate ledgers, files")]
    T -->|"read and write the claim"| DB
    T --> W["gh-wire"]
    C -->|"reads"| G
    C -->|"reads, merge"| W
    C -->|"base refresh: git push"| GH
    W --> GH
```

### 3. Commands and merge permission

`run` starts the controller. `start`, `resume` and `stop` write a request into SQLite, and the running controller carries it out. `status` only reads. Exact names are choices of the implementation. `status` shows for each PR who must act, what is running, the last confirmed result, the merge permission and the next supported command.

The controller merges a PR only with a merge permission. It is off by default. The operator gives it to one PR of one repository with one base branch, and can withdraw it until the merge is sent. It survives a base refresh, because it names no head. It ends when the PR is merged or closed, gets another base branch or leaves the controller. It never replaces an approval: the operator approves as in v1, and the v1 rules decide whether that approval still counts after a refresh.

The controller does not start inside a harness session. `resume` and the grant of a merge permission refuse there too and name a terminal ([operator decision of 2027-01-01](https://github.com/mfittko/dev-loops/issues/4627#issuecomment-8279325428)). `start`, `stop`, the withdrawal of a permission and `status` also work inside a harness session. The merge wrapper asks such a session for a grant ([ADR 3897](./3897-merge-owner-grant-in-the-merge-wrapper.md)), and the controller never removes the marker that shows it.

### 4. Start, resume, hand-back and recovery (D2)

Start of a coordinator run:

1. The controller holds the claim on the issue or PR (section 7). It writes a new run ID, the start commit of the worktree and whether the worktree was clean into SQLite.
2. It emits a coordinator work order with the v1 emitter. The dispatch line of that order is the whole prompt.
3. It starts `claude -p` as a child in its own process group, with the agent role `dev-loop`, output to a file and the run ID in `DEVLOOPS_RUN_ID`. It does not use bare mode, which skips the hooks. It then stores the process group. The role template of the v2 coordinator, which the coordinator pulls with its work order, says that it joins its workers only with blocking calls and starts no worker in the background (U2).

The output file names the hand-back packet, and the controller validates the packet with the v1 check. A resume is always a new start. The new coordinator derives its state from GitHub and the gate files, as a fresh coordinator does in v1. The controller waits for CI and for approvals between runs, without a model turn.

| Event | What the controller does |
|---|---|
| The coordinator ends with a valid packet | It reads GitHub and the gate files, asks the core for the next action and starts a new run for a routine action. It waits for CI, refreshes the base and merges itself (section 6). For any other action it shows what the operator must do. |
| The coordinator ends without a valid packet | This counts as a crash, because shell commands of the run can still work (U1). The PR stops, and `status` shows the run ID and the start commit. |
| The operator ends the controller | It waits for its coordinators or stops them, as the operator chooses. A run that ended with a valid packet has a recorded end. A stopped run waits for the same confirmation as after a crash. |
| The controller or the host ends unexpectedly | At the next start, each run without a recorded end is `interrupted`. A controller never adopts a running coordinator. |
| A second controller starts for the same checkout | It fails at once, without a wait, and changes nothing. |

Nothing starts for a PR after a crash or a `stop` until the operator confirms with `resume` that no command of the earlier run is left. There is no automatic restart. An empty process group is no proof, because Claude Code gives each shell command a process group of its own, and such a command survives the end of the process (U1). The operator also confirms after a restart of the host.

A fresh coordinator looks at uncommitted changes first and compares them with the stored start commit and state. It continues with changes that it can assign to the open work, and otherwise it stops and asks. Work counts as done only with a commit or a gate file. The controller deletes no worktree and no commit.

The controller lock is an open exclusive transaction on a second, empty SQLite file. The operating system ends it with the process, so no timeout decides that a controller is dead (U5, proven). The name of the running controller in the refusal comes from the main database and is only a hint.

### 5. State (D3)

The database is `.pi/controller/controller.db` in the main checkout, outside every lane worktree. It has the same reach as the gate ledgers. Only one main checkout for each repository is supported. If [issue 3085](https://github.com/mfittko/dev-loops/issues/3085) moves the loop state, the database can move with it.

SQLite holds no phase, no stored next action and no gate verdict. The next action is computed again after each read, as sections 3 and 15 of ADR 0074 require. When sources disagree, the owner of the fact wins:

| Fact | Owner | Reaction to another value elsewhere |
|---|---|---|
| Head, merge state, checks, reviews, approvals | GitHub | SQLite is corrected. A PR that is already merged ends its lane. |
| Findings and verdicts, work orders, receipts, hand-back packets | Files, under the v1 rules | SQLite is never asked. A missing or invalid gate file means that the gate work is open. |
| Claims, merge permissions, requests | SQLite | A command without the claim is refused. |
| Coordinator runs: run ID, process group, start commit, start, end, result | SQLite | A run without a recorded end is `interrupted`. |
| Actions: type, target, expected head, state (planned, sent, or one of the five gh-wire results) | SQLite | GitHub decides whether the effect is present (section 6). |

The controller and the switch to v2 create and migrate the database, forward only and in one transaction, while they hold the lock. Every other command refuses a schema version that it does not know and names the required version. If the database is lost or damaged, the controller creates a new one and resumes nothing by itself. The operator confirms that no run is left and starts each PR again.

### 6. Merge order, base refresh and unknown writes

The controller merges one PR at a time for each base branch.

1. It takes the PRs that have a merge permission and need nothing except the merge. The order is the board position when a board is configured, then the PR number.
2. If the base has moved, it runs the clean base refresh of v1. The other PRs wait and get no refresh. If the refresh needs a decision about content, a coordinator run gets that PR, and the next one takes its turn.
3. It waits for CI, at most 30 minutes by default. This is the CI wait of a v1 fix pass. After the limit the PR is parked, and the next one takes its turn. When the CI of a parked PR has ended, the PR enters the order again and is checked against the current base from step 1.
4. It runs the full merge check of v1, merges with the expected head and confirms the merge. When CI fails or the check refuses, the next PR takes its turn.

The controller never touches a worktree while a coordinator run for that PR is alive or interrupted.

Each write has a row in SQLite before the call. After `unknown`, or after a crash with a row in the state "sent", the controller reads GitHub. If the effect is present, the row becomes confirmed. If it is absent, the write can still take effect later, so the kind of write decides (U7):

| Write | Repeat | Reason |
|---|---|---|
| Merge with the expected head | Safe | A late first request merges the same head, and a merged PR is not merged again. No other PR merges into that base until the result is clear. |
| Push of the base refresh | Safe for the same commit | The branch ends at the same commit, and git refuses a late push after newer commits. |
| New run of the `gate-evidence` check, board column | Safe | The check reads the current evidence again, and the column gets the same value. |
| Comments and the repository actions after a merge | Not safe | The PR stops and `status` asks the operator. The merge itself stays confirmed. |

GitHub checks the head of a merge. It does not check the claim, and of the dev-loops rules it sees only the required checks. The controller checks the rest directly before the call, and a short gap stays. This is the change to sections 9 and 11 of ADR 0074. A push without force has no check of the expected head. The base refresh compares the PR head with the local commit first, and git then accepts the push only if the new commit contains the remote one, so no commit is lost and no further mechanism is added.

### 7. Claims, and the switch from v1

SQLite is the only claim store in v2 from the switch of a checkout on. While v2 is built, `integration/v2` keeps the file store, and one late change moves all commands together. The ported commands read and write that claim, also in a run that a person starts by hand on Claude Code, Codex or Pi. A claim exists for an issue before the dispatch. When the coordinator opens the PR, the same claim covers the PR.

A claim of the controller spans the whole time in which it manages the target. It names the current run ID, and a hand-back ends the run and keeps the claim. A command with an older run ID is refused. The claim has no expiry. A claim of a run by hand keeps the v1 rules for expiry, hand-back and takeover. Neither kind of run can take a live claim of the other.

v1 and v2 never run at the same time in one checkout. The switch is one step for the whole checkout. The operator ends all v1 runs, and the switch command refuses while a v1 claim is live. A v1 run that started from an issue has no claim, so the operator confirms that none is left. The command then creates the database and puts a file in the place of the v1 claim directory `.pi/runner-coordination`. Each v1 command that needs the claim store then fails, because it finds no directory. This covers claims, gate evidence, the usual verdict command (`upsert-checkpoint-verdict`) for `draft_gate` and `pre_approval_gate`, and the merge. So an old v1 cannot merge a PR, and v1 needs no change. A v1 run that starts from an issue is stopped only at its first such command.

U6 found v1 commands that can still write after the switch, for example the ready flip, the comment of a standalone review, body edits and thread replies. The operator accepted them (D10), with two named exceptions: the fallback poster (`post-gate-verdict-fallback`) can still post both verdicts, and the startup command for a PR adds the assignee before it stops at the claim. The switch command prints a checklist and changes nothing before the operator confirms it: the installed package is updated, the old lane worktrees are removed, and all v1 runs have ended. After that, no v1 command is left to run. The way back is the same: when no v2 claim is live, the file is removed.

Phase P2-X of the epic permits separation instead of a shared claim. The switch gives it for one checkout only. Two checkouts work on the same GitHub repository, and nothing keeps their PRs apart except the assignment by the operator. For the trials this means: a trial of v2 on real work needs a time without v1 runs, or a second checkout with its own issues and PRs. In the checkout that develops dev-loops with v1, a trial stops that work for its duration.

### 8. Harness roles

Claude Code is the frontend and the only harness that the controller launches (U2 to U4). Codex and Pi are worker backends (operator decision). In v2.0.0 a person starts a Codex or Pi run by hand on the ported commands (D5), and the Pi extension keeps working under the [cross-harness regression contract](../../skills/docs/cross-harness-regression-contract.md). The controller gets a Pi launcher in v2.1, or in v3 at the latest (D8). The Codex launcher also comes after v2.0.0 and has no date. Each launcher needs a probe first. The launcher interface therefore holds nothing that only Claude Code can do. The login of the harness stays with the harness. The controller stores no provider login and never switches to API billing. A missing login or a used-up quota is a named wait in `status`.

### 9. Earlier records

"Keep" means that the record also binds v2. Every record stays in force unchanged for v1 until v1 is retired.

| Record | v2 | Detail |
|---|---|---|
| [ADR 0074](./0074-deterministic-reconciliation-owns-mechanical-transitions.md) | Amend sections 9, 10 and 11, keep the rest that ADR 0341 leaves in force | Section 17 stays: only the operator's order ends a running coordinator, never a timeout. |
| [ADR 0341](./0341-adr-0074-delivered-parts-and-withdrawn-sections.md) | Keep | Sections 5 and 19 to 24 of ADR 0074 stay withdrawn. |
| [ADR 0081](./0081-harness-mediated-agent-io-context-contained.md) | Amend sections 1 and 6 | The coordinator that the controller starts is `process_owned`. Every other agent stays `harness_agent`. The single calls of a second model stay `process_owned` ([ADR 4177](./4177-second-model-review-wrapper.md), [ADR 4450](./4450-second-refiner-call.md)). |
| [ADR 0106](./0106-workers-pull-deterministic-work-orders.md), [ADR 0115](./0115-dispatch-pointer-carries-the-execution-identity-alone.md) | Keep both, with their later amendments | Coordinator and workers pull their work orders. The dispatch line is unchanged. |
| [ADR 0204](./0204-seal-gate-ledgers-against-out-of-band-writes.md) | Keep | The gate ledgers stay sealed files. The seal finds hand edits and proves no author. |

### 10. Probes

The probes U1 to U6 ran on 2026-12-27. [This comment](https://github.com/mfittko/dev-loops/issues/2996#issuecomment-8126793363) holds the versions, the commands and the outputs. This record already contains the reaction to each failed one. U7 and U8 are open. A probe that fails later changes the design as the last column says, and the change needs a new record when it alters a decision above.

| ID | Mechanism | Result or owner | If the probe fails |
|---|---|---|---|
| U1 | All subagents and shell commands of a coordinator stay in its process group, so an empty group proves the end of the run | Failed on macOS, in two runs | Applied in section 4: the operator confirms the end after each crash. There is no automatic restart. |
| U2 | A `claude -p` coordinator stays alive during long subagent work. The [documentation](https://code.claude.com/docs/en/headless) names a limit of 10 minutes for background work after the last turn, and a setting for it. | Passed on macOS for blocking subagent work of 11 minutes. Failed for background work. | Applied in section 4: the coordinator joins its workers only with blocking calls. |
| U3 | Hooks, role guards and permission rules work when the coordinator is the main thread of its process, with no one to answer a prompt | Passed on macOS | The process runs a thin main session that dispatches the coordinator as a subagent. |
| U4 | An existing subscription login works for these runs on macOS | Passed. A separate login for CI is open, owner P4. | That combination is not supported. The operator decides about the scope. |
| U5 | `node:sqlite` gives the lock, the immediate refusal and the crash safety between separate Node processes on macOS and Linux. The [Node 24 documentation](https://nodejs.org/docs/latest-v24.x/api/sqlite.html) calls the module a release candidate. | Passed on macOS and Linux. Power loss was not tested. | A SQLite package becomes a dependency, or the lock gets another form. |
| U6 | After the switch no v1 command that needs a claim, no v1 merge and no usual v1 verdict changes a PR, also from an old lane worktree | Passed on macOS and Linux, with the two exceptions of section 7. The wider claim, that no v1 command writes at all, failed. | The operator accepted the remaining commands and the checklist (D10), so v1 gets no extra check. |
| U7 | Each write in section 6 can be checked and behaves as its row says after a lost answer | The slice `writes` of the gh-wire issue under epic 4471, P3 | That write counts as not safe to repeat. |
| U8 | The packed `.js` package runs the controller as the checkout does | P5 | The release waits. |

### 11. Left out and rejected

| Left out of v2.0.0 | Reason |
|---|---|
| Adoption of a running coordinator, resume of an old harness session | Each is a second recovery path beside the fresh run. |
| Daemon manager, server, web interface, webhooks | A terminal and reads at intervals are enough. |
| Typed action envelope, contract and policy versions | ADR 0341 withdrew them, and the existing `nextAction` values are enough. |

Rejected alternatives:

- The harness session keeps starting the coordinators, or JSON files hold the controller state. D2 and D3 decided against both.
- The controller starts every reviewer, judge and fixer. This is the gate loop as controller code, which D1 moves to v3.
- A claim file that v1 and v2 share. It leaves a gap at each hand-back, it can expire during a run, and it does not cover a start from an issue.
- The merge queue of GitHub. It tests a temporary branch with another commit than the PR head, and the gate evidence is bound to the PR head.

## Consequences

- A routine hand-back, a base refresh and the merge order need no agent turn of the operator session. The operator still approves, answers decisions and resolves stopped PRs.
- A crash of the controller can cost the work of the running coordinators since their last commit or gate file, and it needs a confirmation of the operator for each interrupted run. Every resume pays the start cost of a fresh coordinator. Phase P4 measures it. No saving is claimed here.
- Controller slices can start on `integration/v2` after this record is merged. The probes ran before it, because their results changed section 4. The first slice after them is the store with its lock.
- v2.0.0 claims no isolation between an agent and the controller. The command guards and the ledger seals stay until v3. This record permits no release, migration or cutover. The epic body needs a follow-up edit that links to this record.
