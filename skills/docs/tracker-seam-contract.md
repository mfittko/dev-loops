# Tracker Seam Contract

Canonical owner for the `Tracker` provider interface/registry (issue #1408,
the tracker-agnostic seam) — the generic seam the loop reads the spec issue
through. GitHub is the first, baked-in, default provider; this doc also covers
how a consumer registers an external provider.

This is a **seam-shape** contract (which artifact type a run is bound to; see
[Artifact Authority Contract](artifact-authority-contract.md)) — orthogonal.

## Scope

**In scope:** reading the issue that is the spec of record. The seam has two
callers, `scripts/github/resolve-tracker-local-spec.mjs` and
`scripts/loop/spec-context.mjs`. Other issue reads call the core `gh` modules
directly.

**Out of scope:** issue writes, the board/queue, and the PR/VCS-host surface —
PRs, review threads, CI, Copilot review. Those stay GitHub-coupled.
`scripts/github/request-copilot-review.mjs`, `probe-copilot-review.mjs`, and
every gate-review/PR-lifecycle tool are unaffected by the tracker provider.

## The `Tracker` interface

One required method, mirroring the existing harness-adapter idiom
(`packages/core/src/harness/`): `getIssue`.

Implementation: `packages/core/src/tracker/`
- `adapter.mts` — `createTrackerAdapter(impl)` validates `getIssue` and freezes
  the result.
- `github-adapter.mts` — `createGithubTrackerAdapter()`, the v1 built-in
  reference implementation (a facade over the issue view read, through
  `packages/core/src/github/issue-ops.mts`).
- `index.mts` — `resolveTrackerAdapter(config, deps?)`, the provider registry.

Exported from `@dev-loops/core/tracker`.

## Config

```yaml
# .devloops
tracker:
  provider: github              # registry key; default. External: provider + plugin (see below)
  board:                        # GitHub Projects board identifier
    title: "My Queue"
queue:
  statusColumns:                 # the GitHub board's logical-column -> Status mapping
    next_up: "Next Up"           # the fail-closed PICKUP column resolve-active-board-item.mjs reads
    in_progress: "In Progress"
    ready_for_review: "In Progress"
    done: "Done"
strategy: tracker-first          # renamed from "github-first" (still accepted, deprecated)
```

- `tracker.provider` defaults to `"github"` when unset.
- `tracker.board` is the canonical (and only) board config key. The former
  `queue`-section board alias was removed at the v1.0.0 cut (ADR 0017) — it no
  longer resolves a board (see `resolveTrackerBoard` in
  `packages/core/src/config/config.mts`).
- **No `tracker.fieldMappings` key.** The GitHub board's logical-column ->
  Status mapping is `queue.statusColumns` (read by `loadStateColumnMap` in
  `packages/core/src/projects/board-columns.mts`, keyed by the
  `LOGICAL_COLUMN` values `next_up`, `in_progress`, `ready_for_review` and
  `done`; unset keys fall back to `DEFAULT_STATE_COLUMN_NAMES`). The optional
  `on_hold` key has no default and no loop state maps to it.
- `strategy: "tracker-first"` renames the former `"github-first"`.
  `loadDevLoopConfig` still accepts `"github-first"` and normalizes it to
  `"tracker-first"` (with a load-time warning) BEFORE that layer's schema
  validation runs. The schema enum (`schemas/dev-loop-config.schema.json`)
  lists only `"tracker-first"`. See `ARTIFACT-STRATEGY-ENUM-FAIL-CLOSED` in
  [Artifact Authority Contract](artifact-authority-contract.md).

## Adding a tracker plugin (post-1.0)

Registering a provider is a drop-in against the stable `Tracker` interface
above — no core changes needed:

1. Implement `getIssue` against the shapes documented in
   `packages/core/src/tracker/adapter.mts`. Wrap it with
   `createTrackerAdapter(impl)` so it is validated and frozen the same way the
   built-in GitHub provider is.
2. Register it with `resolveTrackerAdapter`:
   ```js
   import { resolveTrackerAdapter } from "@dev-loops/core/tracker";
   import { createJiraTrackerAdapter } from "@acme/devloops-jira";

   const tracker = resolveTrackerAdapter(config, {
     providers: { github: createGithubTrackerAdapter, jira: createJiraTrackerAdapter },
   });
   ```
3. Point `.devloops` at it: `tracker: { provider: "jira" }`.

`resolveTrackerAdapter` takes the effective config as a plain parameter and
holds no global/singleton state.

## Non-goals (v1)

- **Implementing an external tracker** (Jira/Shortcut/Linear/…). None ships here.
- **Multi-tracker-per-repo.** `.devloops` loads as a fixed layer stack at the
  repo root, so there is one effective config and one tracker per repo. The
  seam must not preclude per-scope config resolution or a `trackers:` routing
  map later, so `resolveTrackerAdapter` stays config-driven with no global
  singleton.
- **Capability-split / hybrid trackers** (e.g. GitHub for code/PRs, an
  external tracker for issues+board). Exactly one provider resolves one
  adapter per repo.
- **A generic/tracker-owned field-mapping key, or provider auto-discovery.**
  A second provider defines its own mapping shape when it exists.
- **The PR/VCS-host seam** (see Scope above).

## Relationship to other docs

| Doc | Relationship |
|---|---|
| [Artifact Authority Contract](artifact-authority-contract.md) | Defines which artifact is canonical (tracker-first / local-planning / lightweight); this doc defines which *provider* backs "tracker issue" |
| [Tracker-First Story-to-PR Contract](tracker-first-loop-state.md) | PR-level state machine for tracker-driven PRs; provider-agnostic already (a plugin emits a raw state string the core normalizer understands) |
| [Projects Queue Contract](./projects-queue-contract.md) | The GitHub Projects board contract; board tools call it directly, outside this seam |
