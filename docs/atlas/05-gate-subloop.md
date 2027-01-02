---
title: "Gate sub-loop: fan-out, fan-in, judge, fixer"
status: snapshot
snapshot_date: 2026-11-23
source_commit: f6619004d3edc2caccc98edd96914a5706c5d59b
---
<a id="05-gate-subloop"></a>

## Gate sub-loop: fan-out, fan-in, judge, fixer

A `draft_gate` or `pre_approval_gate` round is a fixed pipeline of deterministic scripts around four kinds of agents. The context writer builds one neutral bundle. Independent reviewers run one dispatch unit per angle group, in bounded waves. Fan-in consolidates their per-angle artifacts without disposing any finding. A judge disposes each finding cluster as `act`, `defer` or `reject`. A fixer pushes the act list in the `full` phase. A new head starts a new full round that judges the fix, except after a low-only draft round with a delivered fix (`GATE-EXEC-NO-DEAD-END`), so the loop ends on a clean verdict, a converged post, or a typed blocker for the operator. The diagrams below are derived from the pure core modules under `packages/core/src/loop/` and the CLI scripts under `scripts/loop/` and `scripts/github/`.

<a id="d60"></a>

### One gate round, end to end

Type: `flowchart`

The full round as the coordinator drives it, from the context bundle to the re-gate. The insight is that every agent step sits between two deterministic scripts. Derived from `cli/index.mjs` (the `gate` and `loop` subcommand routes), `scripts/github/write-gate-context.mjs`, `scripts/github/emit-fanout-dispatch.mjs`, `scripts/loop/wait-for-gate-units.mjs`, `scripts/loop/consolidate-fanin.mjs`, `scripts/loop/judge-pass.mjs` and `scripts/loop/emit-fixer-work-order.mjs`.

```mermaid
flowchart TD
  A["write-gate-context<br/>(bundle, wave plan)"] --> CF{"Head bump?"}
  CF -->|yes| CFP["resolve-angle-carry-forward<br/>(carry plan)"]
  CF -->|"first round"| B
  CFP --> B["emit-fanout-dispatch<br/>(one prompt per unit)"]
  B --> R["Reviewer units<br/>(wave by wave)"]
  R --> W["gate wait-for-units"]
  W --> C["gate consolidate-fanin"]
  C -->|"blocked"| X["Stop: escalate to operator"]
  C --> J["Judge unit<br/>(act / defer / reject)"]
  J --> JP["gate judge-pass<br/>(act list)"]
  JP --> L["gate write-findings-log"]
  L --> U["gate upsert-verdict"]
  U -->|"empty act list"| OK["Gate passes"]
  U -->|"act items"| F2["emit-fixer-work-order<br/>--phase full"]
  F2 --> P["Push, CI wait, { headSha } handoff"]
  P --> A
```

<a id="d61"></a>

### Coordinator conversation for one round

Type: `sequenceDiagram`

The same round as a message exchange. The coordinator is the only actor that talks to every role, and each child is joined by `gate wait-for-units` before the next script reads its output. The judge never sees a raw finding list; it sees clusters. Derived from `scripts/github/emit-fanout-dispatch.mjs`, `scripts/loop/wait-for-gate-units.mjs`, `scripts/loop/emit-judge-work-order.mjs`, `scripts/loop/judge-pass.mjs` and `scripts/loop/emit-fixer-work-order.mjs`.

```mermaid
sequenceDiagram
  participant Co as Coordinator
  participant Rv as Reviewer units
  participant Ju as Judge
  participant Fx as Fixer
  participant GH as GitHub
  Co->>Rv: dispatch payloads (wave of at most M units)
  Rv-->>Co: per-angle findings artifacts
  Co->>Co: gate wait-for-units, then consolidate-fanin
  Co->>Ju: judge work order (clusters, round, mediumFixWindow)
  Ju-->>Co: judge verdict (dispositions, scopeDrift)
  Co->>Co: gate judge-pass (act list), write-findings-log
  Co->>GH: gate upsert-verdict (checkpoint comment)
  alt act list non-empty
    Co->>Fx: full work order
    Fx->>GH: commit, push
    GH-->>Co: CI result on new head
  else act list empty
    Co->>GH: gate passes at this head
  end
```

<a id="d62"></a>

### Fan-out dispatch: units, waves and retries

Type: `flowchart`

How the resolved angles become dispatch units and waves, and what a dispatch failure does. A transient error (429 or 5xx) retries the same unit first, and the halving signal turns on only at attempt index 2. A hard 4xx escalates at once. The unit split and the wave plan run in scripts. The retry and halving helpers are pure exports with no script caller: `grep -rln "planDispatchRetry\|backoffMaxConcurrent" scripts cli packages skills` finds only `gate-fanin.mts`, its tests and the contract, so the coordinator applies `GATE-EXEC-DISPATCH-RETRY-BACKOFF` from contract prose. The defaults (5 angles per unit, 5 units per wave) were read with `grep -n "REVIEWER_UNIT_MAX_ANGLES =" packages/core/src/loop/reviewer-unit-bound.mts` and `grep -n "maxConcurrent: z" packages/core/src/config/config.mts`. Derived from `scheduleFanoutWaves`, `backoffMaxConcurrent` and `planDispatchRetry` in `packages/core/src/loop/gate-fanin.mts` and the unit split in `scripts/github/emit-fanout-dispatch.mjs`.

```mermaid
flowchart TD
  G["Resolved angles<br/>minus carried angles"] --> S["Group into units<br/>(gates.fanout.groups)"]
  S --> SP{"Unit larger than<br/>unit bound?"}
  SP -->|yes| PN["Split into name-part1, -part2"]
  SP -->|no| WV
  PN --> WV{"fanout.sequential?"}
  WV -->|true| W1["1 unit per wave"]
  WV -->|false| WM["maxConcurrent units per wave"]
  W1 --> DSP["Dispatch wave"]
  WM --> DSP
  DSP --> E{"Dispatch error?"}
  E -->|none| NX["Next wave"]
  E -->|"429 or 5xx"| RT["Retry same unit<br/>(same artifact path)"]
  RT --> EX{"Attempt index 2 or more?"}
  EX -->|no| DSP
  EX -->|yes| HV["Retry and halve batch<br/>(floor, min 1)"]
  HV --> DSP
  E -->|"other 4xx"| ESC["Escalate to operator"]
```

<a id="d63"></a>

### Same-unit retry delay per attempt

Type: `xychart-beta`

The retry delay that `planDispatchRetry` returns for each prior failed attempt on one unit. The delay holds at 120 s after the third attempt, and the batch-halving signal turns on at attempt index 2. The helper has no script caller (see the fan-out caption). The values are the frozen constant read with `grep -n "DISPATCH_RETRY_BACKOFF_SCHEDULE_MS = " packages/core/src/loop/gate-fanin.mts`; attempts 3 and 4 show the hold. Derived from `packages/core/src/loop/gate-fanin.mts`.

```mermaid
xychart-beta
  title "Retry delay by attempt index (seconds)"
  x-axis "Prior failed attempts" ["0", "1", "2", "3", "4"]
  y-axis "Delay (s)" 0 --> 140
  bar [30, 60, 120, 120, 120]
```

<a id="d64"></a>

### Default angle catalog sizes per gate

Type: `xychart-beta`

How many reviewer angles each shipped gate catalog declares, and how many named fan-out groups exist. The draft catalog declares more angles than the pre-approval catalog. The pre-approval catalog holds the design-principle angles (`kiss`, `srp` and the SOLID set). `dry` and `yagni` sit in the draft catalog. These are declared counts; one round reviews only the angles its config resolves. Counts were produced by `awk '/^  [a-zA-Z]+:$/{sec=$1} /^ +- name:/{c[sec]++} END{for(s in c) print s, c[s]}' packages/core/src/config/extension-defaults.yaml`. Derived from `packages/core/src/config/extension-defaults.yaml`.

```mermaid
xychart-beta
  title "Entries per catalog in extension-defaults.yaml"
  x-axis ["draft angles", "preApproval angles", "fanout groups", "spike angles"]
  y-axis "Count" 0 --> 25
  bar [24, 14, 7, 2]
```

<a id="d65"></a>

### Fan-in verdict and posted verdict

Type: `flowchart`

Fan-in decides a provisional verdict from severities only and leaves every finding `unjudged`. A per-angle artifact with verdict `blocked` fails `validateAngleResult`, which accepts only `clean` or `findings_present`, so it counts as malformed. Any malformed artifact gives the fan-in verdict `blocked`, and the CLI wrapper then exits 1. A duplicate angle name across artifact files is a separate CLI check that throws before consolidation. The judge ledger, findings log and poster use the judge's act list on a fully judged round. A partly judged round keeps the fan-in verdict unless an act item is open, and `blocked` is never lowered. The default blocking severity set is `["high"]`. Derived from `consolidateFanin`, `validateAngleResult` and `isFullyJudged` in `packages/core/src/loop/gate-fanin.mts`, `composeRoundVerdict` in `packages/core/src/loop/gate-verdict.mts` and the exit-code table in `scripts/loop/consolidate-fanin.mjs`.

```mermaid
flowchart TD
  IN["Per-angle artifacts"] --> DUP{"Duplicate angle name?"}
  DUP -->|yes| EX1["CLI throws, exit 1"]
  DUP -->|no| M{"Any malformed artifact<br/>or blocked angle?"}
  M -->|yes| BL["fan-in verdict: blocked"]
  BL --> EX2["CLI exit 1;<br/>blocked never lowered"]
  M -->|no| SEV{"Any finding in<br/>blockCleanOnFindingSeverities?"}
  SEV -->|yes| FP["fan-in verdict: findings_present"]
  SEV -->|no| CL["fan-in verdict: clean"]
  FP --> CRV
  CL --> CRV
  CRV{"Open act item?"} -->|yes| PF["Posted: findings_present"]
  CRV -->|no| FJ{"Non-empty and<br/>every finding judged?"}
  FJ -->|yes| PC["Posted: clean"]
  FJ -->|no| KEEP["Posted: fan-in verdict"]
```

<a id="d66"></a>

### Judge disposition coercion per cluster

Type: `flowchart`

What `applyJudgeDispositions` does with one cluster disposition before the fixer sees it. A `defer` on a cluster with a `high` or only `nit` members fails the judge pass closed. An `act` on an all-`question` cluster becomes `defer` (ADR 0345). An `act` on a low cluster is no longer coerced (ADR 4083), and an all-nit `act` outside draft round 1 rejects (`GATE-EXEC-LOW-ROUND-FLOOR`). A `defer` on a low cluster from draft round 2 rejects the same way unless the judge sets `lowException` or `failOpen`, and `failOpen` promotes a low to medium. Any undisposed cluster also fails closed. Derived from `applyJudgeDispositions`, `neverDeferredSeverity` and `validateJudgeVerdict` in `packages/core/src/loop/gate-fanin.mts`, `scripts/github/_gate-round-cap.mts` (`resolveDraftRoundCap`) and `scripts/loop/judge-pass.mjs`.

```mermaid
flowchart TD
  D["Judge disposition<br/>for one cluster"] --> K{"Kind?"}
  K -->|defer| NV{"Cluster has high,<br/>or is all nit?"}
  NV -->|yes| FAIL["Throw: fail closed"]
  NV -->|no| DL{"Only low or nit members,<br/>draft round 2 or later,<br/>no lowException, no failOpen?"}
  DL -->|yes| REJ2
  DL -->|no| DEF["defer + followUpDraft"]
  K -->|reject| REJ["reject"]
  K -->|act| LN{"Only low or nit members?"}
  LN -->|no| ACT["act"]
  LN -->|yes| FO{"failOpen and has a low?"}
  ACT -.->|"all-question cluster"| QD["defer (question never blocks)"]
  FO -->|yes| PRO["act, severity promoted to medium"]
  FO -->|no| AN{"All nit?"}
  AN -->|yes| R1{"draft_gate round 1?"}
  R1 -->|yes| ACT
  R1 -->|no| REJ2["reject (low_floor)"]
  AN -->|no| ACT
  ACT --> AL["Fixer act list"]
  PRO --> AL
```

<a id="d67"></a>

### Fix sequence state machine

Type: `stateDiagram-v2`

The frozen transition table for one fix sequence at a PR head. Every state reaches a terminal (`full_gate_round` or `stopped`), and any foreign commit moves the sequence to `head_moved`, which exits to a full round. `stopped` is reached from the operator stop flag, not from a table edge. Derived from `FIX_LOOP_TRANSITIONS` and `interpretFixLoopState` in `packages/core/src/loop/fix-loop-state.mts`.

```mermaid
stateDiagram-v2
  [*] --> act_pending
  act_pending --> full_emitted
  full_emitted --> pushed
  full_emitted --> no_commit
  full_emitted --> head_moved
  no_commit --> full_gate_round
  pushed --> ci_green
  pushed --> ci_red
  pushed --> head_moved
  ci_red --> act_pending: CI failure source
  ci_red --> head_moved
  ci_green --> disposition_complete
  ci_green --> delivery_incomplete
  ci_green --> head_moved
  delivery_incomplete --> disposition_complete
  delivery_incomplete --> full_gate_round
  delivery_incomplete --> head_moved
  disposition_complete --> full_gate_round
  disposition_complete --> head_moved
  head_moved --> full_gate_round
  head_moved --> disposition_complete: descendant carry
  full_gate_round --> [*]
  stopped --> [*]
```

<a id="d69"></a>

### Draft-gate round cap and exits

Type: `flowchart`

How a `draft_gate` round ends under the round cap. Rounds 1 to the cap run and a clean round stops early. Rounds cap+1 and cap+2 are the scoped rounds of `GATE-EXEC-CAP-BRAKES`: their act list goes to the fixer with no operator question, and a clean scoped verdict is the draft exit. A round past cap+2 goes to the operator, and a direct operator focus file that decides each open act fingerprint allows exactly one more scoped round once; the round after it is refused again and the operator raises `maxReviewRounds` or retires the PR route. On a machine with the hook key the operator also grants any one round past cap+2 by answering the filled grant question the refusal prints; the signed ask record binds the repo, PR, gate, round and head and opens that one round in full (ADR 4213). Below the cap, act items go to the fixer and the next full round runs. A low-only round with a delivered fix takes the low-only converged post at any round number instead (`checkLowOnlyDraftExit` in `scripts/github/verify-fixer-disposition.mjs`). From the cap round on, only a named human decision blocks (`pastCapBlockers`), and past the cap round a `high` from `threat-model` or a security angle is one of them (the security floor); every other act list goes to the fixer. A body-only act list converges through the body-only post at every round up to the cap, and a blocker in it blocks at any round. A cap of 0 disables the cap, because `isRoundRefused` and `isCapRound` both require `cap > 0`. The growth stop (`growth_past_forecast`) is enforced: `resolveCapBrakes` reads the forecast and `decideCapRound` stops the lane. The orchestrator raises the forecast line of the linked issue to the `wholeLogicLoc` that the stop names once per PR when the forecast raise rule of `GATE-EXEC-CAP-BRAKES` holds, and asks the operator in every other case. After a raise the brake stops again only above twice the new value. Derived from `packages/core/src/loop/review-round-cap.mts`, `pastCapBlockers` in `packages/core/src/loop/gate-fanin.mts`, `composeBodyOnlyConvergedDraftGate` in `packages/core/src/loop/fixer-disposition.mts`, and `countCompletedRounds` in `scripts/github/_gate-rounds.mts`.

```mermaid
flowchart TD
  N["Round n posted<br/>(n = closed rounds + 1)"] --> RF{"n greater than cap?"}
  RF -->|"yes, n = cap+1 or cap+2"| SCP["Scoped round"]
  RF -->|"yes, n past cap+2"| HUM
  SCP --> SCL{"Posted clean?"}
  SCL -->|yes| RDY
  SCL -->|no| SBK{"Security high<br/>(pastCapBlockers)?"}
  SBK -->|yes| HUM
  SBK -->|no| FIX
  RF -->|no| CLN{"Posted clean?"}
  CLN -->|yes| PASS["Stop early: gate passes"]
  CLN -->|no| CAP{"n equals cap?"}
  CAP -->|no| FIX["Fixer<br/>(a body-only list takes the body-only post)"]
  FIX --> LOW{"Low-only round with<br/>a delivered fix?"}
  LOW -->|yes| LCONV["Low-only converged"]
  LOW -->|no| N
  LCONV --> RDY
  CAP -->|yes| BLK{"pastCapBlockers non-empty?"}
  BLK -->|yes| HUM["blocked: round_cap_reached<br/>(operator decision)"]
  BLK -->|no| BODY{"All PR-body items,<br/>body edited?"}
  BODY -->|yes| BCONV["Body-only converged"]
  BODY -->|no| CFIX["Fixer on cap-round items"]
  RDY["mark_ready_for_review,<br/>then pre_approval_gate"]
  BCONV --> RDY
  CFIX --> LOW
  GROW["Growth stop<br/>(growth_past_forecast)"] --> RAISE{"Forecast raise<br/>rule holds?"}
  RAISE -->|yes| RAISED["Orchestrator raises the forecast,<br/>lane resumes"]
  RAISE -->|no| HUM
```

<a id="d70"></a>

### Cap-round blocker test per finding

Type: `flowchart`

How `pastCapBlockers` classifies one ledger finding at or after the draft-gate cap round. Only a named human decision blocks, and each blocker carries the kind `round_cap_reached` with the reason `new_act`, `resurfaced` or `severity_disagreement`. A `high` act item blocks only past the cap round and only from `threat-model` or a security angle (the security floor); every other `high` goes to the fixer. Medium, low, nit and question act items never block. Derived from `pastCapBlockers`, `isOpenActItem` and `JUDGE_DISPOSITIONS` in `packages/core/src/loop/gate-fanin.mts`.

```mermaid
flowchart TD
  F["Ledger finding"] --> OA{"Open act item?"}
  OA -->|yes| SV{"Severity text present?"}
  SV -->|no| SD1["Blocker: severity_disagreement"]
  SV -->|yes| Q{"high from a security angle<br/>past the cap round?"}
  Q -->|yes| RS{"resurfaces set?"}
  RS -->|yes| B1["Blocker: resurfaced"]
  RS -->|no| B2["Blocker: new_act"]
  Q -->|no| FX["No blocker: fixer"]
  OA -->|no| VD{"Valid disposition<br/>and severity?"}
  VD -->|no| SD2["Blocker: severity_disagreement"]
  VD -->|yes| CL{"defer or reject with<br/>failOpen or high?"}
  CL -->|yes| SD3["Blocker: severity_disagreement"]
  CL -->|no| OK["No blocker"]
```

<a id="d71"></a>

### Artifacts that cross each seam

Type: `classDiagram`

The data shapes passed between the steps of a round. Fan-in adds `angle` and the `unjudged` disposition; the judge keys dispositions by cluster id. The insight is that each seam has one validator that fails closed. Derived from the shape comments and validators in `packages/core/src/loop/gate-fanin.mts` (`validateAngleResult`, `validateJudgeVerdict`) and `packages/core/src/loop/finding-cluster.mts` (`computeRootCauseKey`).

```mermaid
classDiagram
  class AngleResult {
    angle
    verdict
    headSha
    findings[]
  }
  class ConsolidatedFinding {
    severity
    angle
    summary
    file
    line
    disposition = unjudged
    clusterId
  }
  class JudgeVerdict {
    headSha
    scopeDrift
    dispositions[]
  }
  class Disposition {
    index = clusterId
    disposition
    rationale
    failOpen
    followUpDraft
  }
  AngleResult "1" --> "*" ConsolidatedFinding : consolidateFanin
  ConsolidatedFinding "*" --> "1" Disposition : one per cluster
  JudgeVerdict "1" *-- "*" Disposition
```

