#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync, readFileSync, statSync, constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import https from "node:https";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  describeReadiness,
  executeDevLoopsCommand,
  inspectResultSeverity,
  renderCheckLines,
  renderInspectLines,
  summarizeChecks,
  DEV_LOOP_CHECK_IDS,
  SETUP_GUIDANCE,
  findRecorderSettingsProblems,
} from "../lib/dev-loops-core.mjs";

// Zero-dep preflight: a Claude Code plugin marketplace checkout ships
// `.claude/` (and this `cli/`) with no `node_modules` — no install hook runs.
// `@dev-loops/core` must therefore NEVER be a static top-level import here: that
// crashes module load with a raw ERR_MODULE_NOT_FOUND before a single line of
// output. `isCoreResolvable()` is a resolve-only probe (no module execution);
// every call site that actually needs core dynamically imports it AFTER
// confirming resolvability, so the only failure mode left is this one
// friendly line + non-zero exit.
function isCoreResolvable() {
  try {
    import.meta.resolve("@dev-loops/core/harness");
    return true;
  } catch {
    return false;
  }
}

const CORE_UNRESOLVABLE_DETAIL =
  "`@dev-loops/core` is not installed in this checkout (a deps-less plugin/marketplace checkout) — " +
  "run via `npx dev-loops@<version>` (or `npm i -g dev-loops`) instead of local scripts.";

function writeCoreUnresolvableError(stderr) {
  writeLines(stderr, [`[dev-loops] ${CORE_UNRESOLVABLE_DETAIL}`]);
  return 1;
}

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── Stale-install self-diagnosis (`doctor`) ────────────────────────
// A dangling scripts/ reference or an unexplained tooling failure is often
// actually a stale global/local `dev-loops` install shadowing a newer
// checkout. `doctor` names its own running version + resolved install path
// and — best-effort — whether it is behind the latest published release, so
// that class of report self-diagnoses instead of masquerading as a bug.

function readOwnVersion(pkgPath = path.join(REPO_ROOT, "package.json")) {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

// Split off build metadata (ignored for precedence per SemVer) and the
// prerelease suffix, e.g. "1.0.0-rc.3+abc" -> { core: "1.0.0", prerelease: "rc.3" }.
function splitVersion(version) {
  const withoutBuild = String(version).split("+")[0];
  const dashIndex = withoutBuild.indexOf("-");
  return dashIndex === -1
    ? { core: withoutBuild, prerelease: null }
    : { core: withoutBuild.slice(0, dashIndex), prerelease: withoutBuild.slice(dashIndex + 1) };
}

function compareCoreVersions(a, b) {
  const numsA = a.split(".").map(Number);
  const numsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (numsA[i] || 0) - (numsB[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

// SemVer prerelease precedence: compare dot-separated identifiers left to
// right; numeric identifiers compare numerically, a shorter identifier list
// is lower, numeric identifiers are always lower than alphanumeric ones.
function comparePrereleaseIdentifiers(a, b) {
  const idsA = a.split(".");
  const idsB = b.split(".");
  const len = Math.max(idsA.length, idsB.length);
  for (let i = 0; i < len; i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA < numB ? -1 : 1;
      continue;
    }
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    if (idA !== idB) return idA < idB ? -1 : 1;
  }
  return 0;
}

// -1/0/1 per SemVer 2.0.0 precedence rules (build metadata ignored).
// Exported for direct unit testing (prerelease ordering, malformed input).
export function compareSemver(a, b) {
  const va = splitVersion(a);
  const vb = splitVersion(b);
  const coreDiff = compareCoreVersions(va.core, vb.core);
  if (coreDiff !== 0) return coreDiff;
  if (va.prerelease === vb.prerelease) return 0;
  if (va.prerelease === null) return 1; // a stable release outranks any prerelease
  if (vb.prerelease === null) return -1;
  return comparePrereleaseIdentifiers(va.prerelease, vb.prerelease);
}

// Shape/length gate a registry-controlled dist-tag value must pass before it
// can reach compareSemver's max-reduction or doctor's stdout: a plain
// `x.y.z` numeric core (splitVersion already strips any prerelease/build
// suffix off the core check) AND, since that core check alone leaves the
// prerelease/build suffix unvalidated, the WHOLE string must also match
// SemVer's own identifier charset. Rejects control/escape bytes, empty/
// absurdly long strings, and non-numeric cores — the class of value that
// otherwise coerces to 0.0.0 in compareCoreVersions (`Number("x") || 0`) or
// gets echoed verbatim into doctor's output.
export function isPlausibleDistTagVersion(v) {
  if (typeof v !== "string" || v.length === 0 || v.length > 64) return false;
  if (!/^\d+\.\d+\.\d+$/.test(splitVersion(v).core)) return false;
  return /^[0-9A-Za-z.+-]+$/.test(v);
}

const REGISTRY_TIMEOUT_MS = 2000;
const REGISTRY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// ponytail: bare `https.get` (no `fetch`/dependency) keeps `doctor` zero-dep;
// resolves null (never rejects) on any failure so a flaky/offline registry
// degrades the freshness check instead of ever crashing `doctor`.
// `getImpl` is an injectable https.get seam so tests can drive the
// status/size-cap/deadline/dist-tag paths without network.
export function fetchLatestPublishedVersion(packageName, { timeoutMs = REGISTRY_TIMEOUT_MS, getImpl = https.get } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let deadline;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    // The abbreviated packument's dist-tags, not /latest: a prerelease line
    // (dist-tag `rc`) can be ahead of `latest`, and an rc install behind the
    // rc tag must still warn. The freshest published version is the MAX
    // across all dist-tags.
    const req = getImpl(`https://registry.npmjs.org/${packageName}`, {
      timeout: timeoutMs,
      headers: { accept: "application/vnd.npm.install-v1+json" },
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); settle(null); return; }
      let body = "";
      let bodyBytes = 0;
      res.on("data", (chunk) => {
        bodyBytes += chunk.length;
        // Response-size cap: `timeout` above is a socket INACTIVITY timeout, so
        // an endpoint that keeps trickling bytes would otherwise let `body`
        // grow unbounded. Abort and degrade rather than accumulate forever.
        if (bodyBytes > REGISTRY_MAX_RESPONSE_BYTES) {
          req.destroy();
          settle(null);
          return;
        }
        body += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(body);
          const tagVersions = Object.values(parsed?.["dist-tags"] ?? {}).filter(isPlausibleDistTagVersion);
          if (tagVersions.length === 0) { settle(null); return; }
          settle(tagVersions.reduce((max, v) => (compareSemver(v, max) > 0 ? v : max)));
        } catch {
          settle(null);
        }
      });
    });
    req.on("timeout", () => { req.destroy(); settle(null); });
    req.on("error", () => settle(null));
    // Wall-clock deadline: `timeout` above only fires on socket INACTIVITY, so
    // a slow-drip response that keeps resetting it would otherwise hang this
    // promise (and `doctor`) indefinitely. This is a hard ceiling regardless
    // of activity.
    deadline = setTimeout(() => { req.destroy(); settle(null); }, timeoutMs);
  });
}

async function buildStaleInstallChecks({
  currentVersion = readOwnVersion(),
  installPath = REPO_ROOT,
  packageName = "dev-loops",
  fetchLatestVersion = fetchLatestPublishedVersion,
} = {}) {
  const infoCheck = {
    id: "install-info",
    label: "Running package version & install layout",
    ok: true,
    detail: currentVersion
      ? `Running dev-loops@${currentVersion} from ${installPath}.`
      : `Could not read this install's package.json at ${installPath}; running version unknown.`,
  };

  const skip = (detail) => [infoCheck, { id: "install-freshness", label: "Install freshness", ok: true, detail }];

  // ponytail: hermeticity escape hatch for tests — skip the real registry
  // probe entirely rather than relying on every caller to inject a stub
  // fetcher. Set by test/cli-deps-less-checkout-preflight.test.mjs so the
  // verify suite never makes a live network call.
  if (process.env.DEVLOOPS_SKIP_REGISTRY_CHECK) {
    return skip("latest-version check skipped (DEVLOOPS_SKIP_REGISTRY_CHECK set).");
  }

  if (!currentVersion) return skip("latest-version check skipped (running version unknown).");

  let latestVersion = null;
  try {
    latestVersion = await fetchLatestVersion(packageName);
  } catch {
    latestVersion = null;
  }
  if (!latestVersion) return skip("latest-version check skipped (registry unreachable).");

  const isStale = compareSemver(currentVersion, latestVersion) < 0;
  return [infoCheck, {
    id: "install-freshness",
    label: "Install freshness",
    ok: !isStale,
    detail: isStale
      ? `Running dev-loops@${currentVersion}; latest published is ${latestVersion} — a stale install can masquerade as a tooling bug. Update via \`npx dev-loops@latest\` or \`npm i -g dev-loops@latest\`.`
      : `Running the latest published version (${currentVersion}).`,
  }];
}

// `project` is an alias for `queue` minus the run driver — derived, not duplicated.
const QUEUE_ROUTES = {
  run:            "scripts/loop/run-queue.mjs",
  list:    "scripts/projects/list-queue-items.mjs",
  add:     "scripts/projects/add-queue-item.mjs",
  move:    "scripts/projects/move-queue-item.mjs",
  reorder: "scripts/projects/reorder-queue-item.mjs",
  remove:  "scripts/projects/remove-queue-item.mjs",
  "archive-done": "scripts/projects/archive-done-items.mjs",
  "sync-status": "scripts/projects/sync-item-status.mjs",
  ensure:  "scripts/projects/ensure-queue-board.mjs",
  "resolve-active": "scripts/projects/resolve-active-board-item.mjs",
  "parked-unrefined": "scripts/projects/list-parked-unrefined-items.mjs",
  reconcile: "scripts/projects/reconcile-queue.mjs",
};
const { run: _queueRunRoute, ...PROJECT_ROUTES } = QUEUE_ROUTES;

const QUEUE_DESCRIPTIONS = {
  run: "Run queue driver",
  list: "List queue board items",
  add: "Add issue/PR to queue board",
  move: "Move queue item between Status columns",
  reorder: "Reorder items (move-to-top/move-after/order/by-priority, --dry-run)",
  remove: "Remove one mistakenly added item from the board (proven by direct item lookup)",
  "archive-done": "Archive closed Done items older than a duration",
  "sync-status": "Sync a queued issue/PR's board Status column (best-effort)",
  ensure: "Create/repair queue board bootstrap surface",
  "parked-unrefined": "List parked issues awaiting auto-refine (un-refined, in the park column)",
  reconcile: "Reconcile board Status columns from live GitHub state (idempotent)",
};
const { run: _queueRunDescription, ...PROJECT_DESCRIPTIONS } = QUEUE_DESCRIPTIONS;

export const SUBCOMMAND_ROUTES = {
  gate: {
    "upsert-verdict":     "scripts/github/upsert-checkpoint-verdict.mjs",
    "detect-evidence":    "scripts/github/detect-checkpoint-evidence.mjs",
    "consolidate-fanin":  "scripts/loop/consolidate-fanin.mjs",
    "write-findings-log": "scripts/github/write-gate-findings-log.mjs",
    "judge-pass":         "scripts/loop/judge-pass.mjs",
    "finding-classes":    "scripts/loop/gate-finding-classes.mjs",
    "post-findings":      "scripts/github/post-gate-findings.mjs",
    "request-copilot":    "scripts/github/request-copilot-review.mjs",
    "probe-copilot":      "scripts/github/probe-copilot-review.mjs",
    "capture-threads":    "scripts/github/capture-review-threads.mjs",
    "reply-resolve":      "scripts/github/reply-resolve-review-threads.mjs",
    "verify-pre-approval-acts": "scripts/github/close-gate-findings.mjs",
    "offer-human-handoff": "scripts/github/offer-human-handoff.mjs",
    "size-budget":        "scripts/loop/check-size-budget.mjs",
    "resolve-role":       "scripts/loop/resolve-reviewer-role.mjs",
    "resolve-validation": "scripts/loop/resolve-validation.mjs",
    "wait-for-units":     "scripts/loop/wait-for-gate-units.mjs",
    "prior-heads":        "scripts/loop/gate-prior-heads.mjs",
    "check-operator-focus": "scripts/loop/check-operator-focus.mjs",
  },
  loop: {
    startup:        "scripts/loop/resolve-dev-loop-startup.mjs",
    "build-envelope": "scripts/loop/build-handoff-envelope.mjs",
    "coordinator-work-order": "scripts/loop/emit-coordinator-work-order.mjs",
    "validate-handback": "scripts/loop/validate-coordinator-handback.mjs",
    outer:          "scripts/loop/outer-loop.mjs",
    "watch-cycle":  "scripts/loop/run-watch-cycle.mjs",
    "claude-launch": "scripts/loop/claude-launch.mjs",
    "watch-ci":     "scripts/github/probe-ci-status.mjs",
    handoff:        "scripts/loop/copilot-pr-handoff.mjs",
    "watch-initial": "scripts/loop/watch-initial-copilot-pr.mjs",
    "loop-state":           "scripts/loop/detect-copilot-loop-state.mjs",
    "reviewer-state":       "scripts/loop/detect-reviewer-loop-state.mjs",
    "gate-coordination":    "scripts/loop/detect-pr-gate-coordination-state.mjs",
    "runner-coordination":  "scripts/loop/pr-runner-coordination.mjs",
    "linked-issue-pr":      "scripts/github/detect-linked-issue-pr.mjs",
    "info":                  "scripts/loop/info.mjs",
    "board":                 "scripts/loop/loop-board.mjs",
    "gh-calls":             "scripts/loop/gh-calls.mjs",
    "round-causes":         "scripts/loop/round-causes.mjs",
    "issue-refinement":     "scripts/loop/detect-issue-refinement-artifact.mjs",
    "debt-remediate":       "scripts/loop/debt-remediate.mjs",
    "pre-flight-gate":      "scripts/loop/pre-flight-gate.mjs",
    "ensure-worktree":      "scripts/loop/ensure-worktree.mjs",
    "ui-review-provision":  "scripts/loop/ui-review-provision.mjs",
    "ui-review-drive":      "scripts/loop/ui-review-drive.mjs",
    "ui-review-diagnose":   "scripts/loop/ui-review-diagnose.mjs",
    "ui-review-report":     "scripts/loop/ui-review-report.mjs",
    "ui-review-submit":     "scripts/loop/ui-review-submit.mjs",
    "ui-review-teardown":   "scripts/loop/ui-review-teardown.mjs",
    "ui-review-converge":   "scripts/loop/ui-review-lenses.mjs",
    "usability-judge":      "scripts/loop/usability-judge.mjs",
    "usability-provision":  "scripts/loop/usability-provision.mjs",
    "usability-report":     "scripts/loop/usability-report.mjs",
    "visual-grill-capture": "scripts/loop/visual-grill-capture.mjs",
    "audit-session":        "scripts/loop/audit-pi-session.mjs",
    "pre-pr-review":        "scripts/loop/record-pre-pr-review.mjs",
    "spec-lint":            "scripts/loop/spec-lint.mjs",
    "validation-record":    "scripts/loop/validation-record.mjs",
    "wait-until":           "scripts/loop/wait-until.mjs",
    "path-exists":          "scripts/loop/path-exists.mjs",
  },
  pr: {
    create:             "scripts/github/create-pr.mjs",
    edit:               "scripts/github/edit-pr.mjs",
    "ready-for-review": "scripts/github/ready-for-review.mjs",
    "reconcile-draft":  "scripts/github/reconcile-draft-gate.mjs",
    "convert-to-draft": "scripts/github/convert-to-draft.mjs",
    "restore-ready":    "scripts/github/restore-ready.mjs",
  },
  decision: { record: "scripts/github/record-operator-decision.mjs" },
  issue: {
    edit:   "scripts/github/edit-issue.mjs",
    create: "scripts/github/create-issue.mjs",
    triage: "scripts/github/triage-issue.mjs",
  },
  queue: QUEUE_ROUTES,
  project: PROJECT_ROUTES,
  inspect: {
    run:    "scripts/loop/inspect-run.mjs",
    viewer: "scripts/loop/inspect-run-viewer.mjs",
  },
  refine: {
    verify: "scripts/refine/verify.mjs",
    "decision-page": "scripts/refine/ux-decision-page.mjs",
  },
};

// Back-compat subcommand aliases: { category: { oldName: { canonical, notice } } }.
// Aliases keep existing callers working while emitting a one-line deprecation
// notice to stderr so they migrate to the canonical subcommand.
export const SUBCOMMAND_ALIASES = {
  pr: {
    "create-draft": {
      canonical: "create",
      notice: "[dev-loops] `pr create-draft` is deprecated; use `pr create` (always draft, self-assigned by default).",
    },
  },
};

function resolveSubcommandAlias(category, subcommand) {
  return SUBCOMMAND_ALIASES[category]?.[subcommand] ?? null;
}

const TOP_LEVEL_COMMANDS = new Set(["help", "status", "doctor", "gates", "hide"]);

const HELP_CATEGORY_LABELS = {
  gate: "Gate verdicts, evidence, and review operations",
  loop: "Loop lifecycle",
  pr: "PR helpers",
  decision: "Operator decision recorder (accept, exempt, defer)",
  issue: "Issue helpers",
  queue: "Queue board: run + management (add/list/reorder/move/sync-status/archive)",
  project: "Alias for queue (GitHub Projects queue helpers)",
  inspect: "Inspection: run snapshot + managed viewer lifecycle",
  refine: "Epic tree refinement verification",
};

// Viewer lifecycle actions run IN-PROCESS through the shared executor (the same
// path the Pi extension uses) instead of being routed to a script, so they are
// listed next to the routed `inspect` subcommands rather than inside the table.
const INSPECT_LIFECYCLE_DESCRIPTIONS = {
  open: "Start (or reuse) the managed viewer and open a browser",
  resume: "Report/reattach to the managed viewer without starting one",
  status: "Show managed viewer state (running/stopped/stale/conflict)",
  stop: "Stop the managed viewer and clear its record",
  restart: "Stop then start the managed viewer",
};

const EXTRA_SUBCOMMAND_HELP = {
  inspect: Object.entries(INSPECT_LIFECYCLE_DESCRIPTIONS)
    .map(([action, description]) => `    ${action.padEnd(16)} ${description} [--repo <owner/name>]`),
};

const TOP_LEVEL_HELP_CATEGORY_ORDER = ["gate", "loop", "pr", "decision", "issue", "queue", "project", "inspect", "refine"];

export const SUBCOMMAND_DESCRIPTIONS = {
  gate: {
    "upsert-verdict": "Post/update gate review comment",
    "detect-evidence": "Check merge preconditions",
    "consolidate-fanin": "Consolidate per-angle findings artifacts",
    "write-findings-log": "Write disposition ledger",
    "judge-pass": "Derive the fixer act list from the judge verdict (fan-in → judge → fixer)",
    "finding-classes": "Report the most frequent act-judged finding angles of each PR first draft_gate round (offline)",
    "post-findings": "Post gate fan-out findings comment",
    "request-copilot": "Request Copilot review",
    "probe-copilot": "Poll for Copilot review activity",
    "capture-threads": "Capture review threads",
    "reply-resolve": "Reply and resolve review threads",
    "verify-pre-approval-acts": "Plan or close prior pre-approval code-act threads using fresh draft-head review evidence",
    "offer-human-handoff": "Offer to assign PR to a human reviewer/assignee",
    "size-budget": "Compute PR size/tier budget outcome (pass/escalate/block; pure computation, no enforcement)",
    "resolve-role": "Resolve a review angle's role, Codex conductor/role native settings or a Claude or Pi role's Agent model",
    "resolve-validation": "Resolve gate validation at an exact head (ci-only CI evidence, declared full command, or the pinned-Bun verify script)",
    "prior-heads": "List the closed-round heads of a PR's gate, oldest first, for PREV and PRIORS (read-only)",
    "wait-for-units": "Block until a gate round's dispatched reviewer or judge units are done, or (--artifact, requires --after <reference file>) a single child's hand-back file is final: it parses with its terminal field (outcome, or headSha on a fixer handoff) or stays unchanged for 10 seconds (read-only)",
    "check-operator-focus": "Check an operator focus file against the reader's bounds and shape before the coordinator is dispatched (read-only)",
  },
  loop: {
    startup: "Resolve dev-loop startup bundle",
    "build-envelope": "Build handoff envelope from startup output",
    "coordinator-work-order": "Emit coordinator work order from startup output (Claude, Pi, Codex)",
    "validate-handback": "Validate a coordinator hand-back packet before SubagentHandback (exit 1 on refusal)",
    outer: "Run outer-loop detection",
    "watch-cycle": "Run Copilot wait cycle",
    "claude-launch": "Start Claude Code with .devloops extraTools delivered to developer/fixer/refiner",
    "watch-ci": "Block-wait on provider-agnostic CI (CircleCI/Actions/external)",
    handoff: "Copilot PR handoff",
    "watch-initial": "Watch initial Copilot PR",
    "loop-state": "Detect Copilot loop state",
    "reviewer-state": "Detect reviewer loop state",
    "gate-coordination": "Detect PR gate coordination state",
    "runner-coordination": "One-runner-per-PR claim helper (status, claim, assert, release, takeover, handoff)",
    "linked-issue-pr": "Detect linked issue ↔ PR",
    "issue-refinement": "Detect issue refinement artifact",
    info: "Show read-only issue/PR state summary",
    board: "Print the read-only loop board: the changes in work and pending operator actions",
    "gh-calls": "Summarize the shared gh call log (per script, PR, minute, GraphQL share, rate-limit refusals)",
    "round-causes": "Report gate rounds per merged change split by roundCause, with issues filed per merge (local exports, no gh call)",
    "debt-remediate": "Write debt remediation issue drafts",
    "pre-flight-gate": "Gate local implementation mutations before planning or editing",
    "ensure-worktree": "Create/reuse and provision a loop-owned worktree",
    "ui-review-provision": "Provision an isolated worktree + boot the app for a UI review",
    "ui-review-drive": "Drive a headless browser through the PR's changed UI surfaces",
    "ui-review-diagnose": "Classify UI-review drive errors and anchor findings to the diff",
    "ui-review-report": "Post the UI-review findings as a pending PR review",
    "ui-review-submit": "Submit the own pending UI review as a Comment review with an adjudicated summary (preview, then --confirmed-preview)",
    "ui-review-teardown": "Tear down the UI-review worktree/app and emit the side-effect ledger",
    "ui-review-converge": "Converge the vision template's flat findings into the deduped findings, outcome and coverage",
    "usability-judge": "Write the usability judge input, validate the judge output and seed a redesign spike",
    "usability-provision": "Provision an isolated worktree + app for one usability study tester",
    "usability-report": "Write the usability tester briefs of a run and validate and write each tester report",
    "visual-grill-capture": "Drive a headless browser to a described screen and capture it for loop-grill",
    "audit-session": "Audit Pi or Claude Code session transcripts to measure token efficiency and context snowballing",
    "pre-pr-review": "Write the pre-PR review record for the current head after the stale-surface sweep (required by pr create); --scan prints the sweep only",
    "spec-lint": "Lint an issue body (a local file, or one GitHub read with --issue) against required-rules.json and docs/decisions",
    "validation-record": "Run the validation profile at a clean head and write the head-pinned validation record (foreground, bounded timeout)",
    "wait-until": "Wait in the foreground, bounded by --timeout, until a local probe command exits 0 (no GitHub state; PR, CI and Copilot waits keep their capped probes)",
    "path-exists": "Exit 0 when a local path exists, 1 when it does not (the probe for loop wait-until)",
  },
  pr: {
    create: "Create PR (always draft, self-assigned by default)",
    edit: "Edit PR title/body/assignees/milestone/base (--body and --body-file render the Acceptance criteria and Definition of done sections from the linked issue matrix; refuses adr-tripwire:allow line changes)",
    "ready-for-review": "Mark PR ready for review",
    "reconcile-draft": "Reconcile non-draft PR",
    "convert-to-draft": "Convert a ready PR to draft (idempotent)",
    "restore-ready": "Restore a transient draft PR to ready while CI is blocking",
  },
  decision: {
    record: "Post an operator decision comment (accept, exempt, defer) behind the permission prompt",
  },
  issue: {
    edit: "Edit issue title/body/assignees/milestone/state (close/reopen)",
    create: "File issues from drafts",
    triage: "Record the triage verdict of the judge or an operator start confirmation on an issue",
  },
  queue: QUEUE_DESCRIPTIONS,
  project: PROJECT_DESCRIPTIONS,
  inspect: {
    run: "Inspect run state",
    viewer: "Start inspection viewer",
  },
  refine: {
    verify: "Verify epic tree refinement integrity",
    "decision-page": "Render the static UX decision page from a run directory",
  },
};

function spawnResult(command, args, options = {}) {
  try {
    const result = spawnSync(command, args, { encoding: "utf8", ...options });
    return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch {
    return { ok: false, stdout: "", stderr: "" };
  }
}

function executableCandidates(command, platform, pathExt) {
  if (platform !== "win32") return [command];
  if (path.extname(command)) return [command];
  const extensions = [...new Set(pathExt.split(";").map((e) => e.trim()).filter(Boolean))];
  return extensions.map((ext) => `${command}${ext}`);
}

async function commandExists(
  command,
  { searchPath = process.env.PATH ?? "", platform = process.platform, pathExt = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD" } = {},
) {
  if (/[\\/]/.test(command)) return false;
  const accessMode = platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK;
  for (const entry of searchPath.split(path.delimiter)) {
    if (!entry) continue;
    for (const candidateName of executableCandidates(command, platform, pathExt)) {
      try { await access(path.join(entry, candidateName), accessMode); return true; } catch { /* continue */ }
    }
  }
  return false;
}

function buildSubcommandLines(category, { includeHeader = false } = {}) {
  const routes = SUBCOMMAND_ROUTES[category];
  if (!routes) return [];
  const descriptions = SUBCOMMAND_DESCRIPTIONS[category] ?? {};
  const lines = [
    ...Object.keys(routes).map((subcommand) => {
      const description = descriptions[subcommand];
      return description ? `    ${subcommand.padEnd(16)} ${description}` : `    ${subcommand}`;
    }),
    ...(EXTRA_SUBCOMMAND_HELP[category] ?? []),
  ];
  if (!includeHeader) return lines;
  const label = HELP_CATEGORY_LABELS[category] ?? `${category} helpers`;
  return [`- dev-loops ${category} <sub> [...]    ${label}`, ...lines];
}

function buildCategoryHelp(category) {
  const routes = SUBCOMMAND_ROUTES[category];
  if (!routes) return [`Unknown category: ${category}`];
  return [
    `dev-loops ${category} <subcommand> [...]`,
    "",
    "Available subcommands:",
    ...buildSubcommandLines(category),
  ];
}

function buildCliHelpLines() {
  return [
    "dev-loops help",
    "",
    "Workflow entry:",
    "- `/dev-loop` (Claude Code) or `/skill:dev-loop` (Pi) — single public entrypoint; routing handles the rest",
    "",
    "Commands:",
    "- dev-loops help                   Show this help",
    "- dev-loops status                 Show readiness snapshot",
    "- dev-loops doctor                 Show full diagnostic checks",
    "- dev-loops gates                  Print gate state",
    "- dev-loops --version              Print version and exit",
    "",
    "Subcommands:",
    ...TOP_LEVEL_HELP_CATEGORY_ORDER.flatMap((category) => buildSubcommandLines(category, { includeHeader: true })),
    "",
    "Use `dev-loops <category> <subcommand> --help` for per-subcommand usage.",
    "",
    "`/dev-loops hide` remains an extension-only Pi command.",
    "Run via `npx dev-loops@<version>` pinned to your plugin/extension version (a global",
    "`npm install -g dev-loops` can drift and is not the supported invocation path, except for",
    "the Codex setup, which needs a global install at the plugin's version, and the Claude Code",
    "pre-release channel, which runs the plugin from the global install); see the README for",
    "Pi-extension, Claude Code plugin and Codex setup.",
  ];
}

function buildCliUsageLines(action) {
  switch (action) {
    case "help": case "status": case "doctor": case "gates":
      return ["Usage:", `- dev-loops ${action}`];
    case "version":
      return ["Usage:", "- dev-loops --version"];
    case "hide":
      return ["Usage:", "- dev-loops hide", "`hide` is only supported without extra arguments, and only inside the Pi extension."];
    case "inspect":
      return [
        "Usage:",
        `- dev-loops inspect <${Object.keys(INSPECT_LIFECYCLE_DESCRIPTIONS).join("|")}> [--repo <owner/name>]`,
      ];
    default:
      throw new Error(`Unknown CLI usage action: ${action}`);
  }
}

function orderedCliSetupSteps(checks) {
  const byId = new Map(checks.map((c) => [c.id, c]));
  const steps = [...new Set(DEV_LOOP_CHECK_IDS.filter((id) => byId.get(id)?.ok === false).map((id) => SETUP_GUIDANCE[id]))];
  if (steps.length > 0) return steps.map((step, i) => `${i + 1}. ${step}`);
  return [
    "1. Use `/dev-loop` (Claude Code) or `/skill:dev-loop` (Pi) to start or continue a dev loop — the single public entry.",
    "2. Run `dev-loops status` whenever you want a concise readiness snapshot.",
    "3. Run via `npx dev-loops@<version>` pinned to your plugin/extension version (a global `npm install -g dev-loops` can drift and is not the supported invocation path, except for the Codex setup, which needs a global install at the plugin's version, and the Claude Code pre-release channel, which runs the plugin from the global install); see the README for Pi-extension, Claude Code plugin and Codex setup.",
  ];
}

function writeLines(stream, lines) { stream.write(`${lines.join("\n")}\n`); }

export function createCliRuntime({
  cwd, searchPath,
  platform, pathExt,
} = {}) {
  const effectiveCwd = cwd ?? process.cwd();
  const effectiveSearchPath = searchPath ?? process.env.PATH ?? "";
  const effectivePlatform = platform ?? process.platform;
  const effectivePathExt = pathExt ?? process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD";
  return {
    surface: "cli",
    cwd: effectiveCwd,
    async commandExists(command) { return commandExists(command, { searchPath: effectiveSearchPath, platform: effectivePlatform, pathExt: effectivePathExt }); },
    async ghAuthOk() {
      const started = Date.now();
      const result = spawnResult("gh", ["auth", "status"], { cwd: effectiveCwd });
      // Core is a dynamic import here (see the top-of-file note); a deps-less checkout skips the record.
      try {
        const { recordGhCall } = await import("@dev-loops/core/github/gh-call-log");
        recordGhCall(["auth", "status"], { durationMs: Date.now() - started, status: result.ok ? 0 : 1, stderr: result.stderr });
      } catch { /* logging never affects the call */ }
      return result.ok;
    },
    async insideGitRepo() { return spawnResult("git", ["rev-parse", "--is-inside-work-tree"], { cwd: effectiveCwd }).ok; },
    // The managed viewer record is repo-root-relative, so `inspect` needs the
    // toplevel — not cwd — to address the same viewer Pi's extension manages.
    async getRepoRoot() {
      const result = spawnResult("git", ["rev-parse", "--show-toplevel"], { cwd: effectiveCwd });
      const repoRoot = result.stdout.trim();
      if (!result.ok || repoRoot.length === 0) {
        throw new Error("Run `dev-loops inspect` from inside a git repository checkout.");
      }
      return repoRoot;
    },
    // Parsed Claude settings of the repo toplevel (the cwd outside a git repo) and the user.
    // An absent file reports nothing; a file that exists but does not parse is reported.
    async getRecorderSettingsProblems() {
      const top = spawnResult("git", ["rev-parse", "--show-toplevel"], { cwd: effectiveCwd });
      const projectRoot = top.ok && top.stdout.trim() ? top.stdout.trim() : effectiveCwd;
      const files = [
        path.join(projectRoot, ".claude/settings.json"),
        path.join(projectRoot, ".claude/settings.local.json"),
        path.join(homedir(), ".claude/settings.json"),
      ].flatMap((file) => {
        let text;
        try { text = readFileSync(file, "utf8"); } catch { return []; }
        try { return [{ file, settings: JSON.parse(text) }]; } catch { return [{ file, unparsable: true }]; }
      });
      return findRecorderSettingsProblems(files);
    },
    async getSubagentAvailability() {
      const ok = await commandExists("subagent", { searchPath: effectiveSearchPath, platform: effectivePlatform, pathExt: effectivePathExt });
      return { ok, availableDetail: "`subagent` command is available.", unavailableDetail: "Install or enable subagent support so `subagent` is available." };
    },
  };
}

// ── Subcommand routing dispatch ────────────────────────────────────

const SPAWN_MAX_BUFFER = 64 * 1024 * 1024;
const INHERIT_STDIO_SCRIPTS = new Set([path.resolve(REPO_ROOT, "scripts/loop/claude-launch.mjs")]);

function resolveSubcommandRoute(args) {
  if (args.length === 0) return null;
  const category = args[0];
  const routes = SUBCOMMAND_ROUTES[category];
  if (!routes) return null;

  if (args.length < 2) {
    const subs = Object.keys(routes).join(", ");
    return { error: `Missing subcommand for '${category}'. Available: ${subs}` };
  }

  const requestedSubcommand = args[1];
  const alias = resolveSubcommandAlias(category, requestedSubcommand);
  const subcommand = alias ? alias.canonical : requestedSubcommand;
  const scriptPath = routes[subcommand];
  if (!scriptPath) {
    const subs = Object.keys(routes).join(", ");
    return { error: `Unknown subcommand '${requestedSubcommand}' for '${category}'. Available: ${subs}` };
  }

  return {
    scriptPath: path.resolve(REPO_ROOT, scriptPath),
    forwardedArgs: category === "gate" && subcommand === "verify-pre-approval-acts"
      ? ["--verify-pre-approval", ...args.slice(2)]
      : args.slice(2),
    ...(alias ? { deprecationNotice: alias.notice } : {}),
  };
}

function parseTopLevelCommand(argv) {
  const args = [...argv];
  if (args.length === 0) return { kind: "help" };

  const [cmd, sub] = args;

  // Bare --help / -h
  if (cmd === "--help" || cmd === "-h") return { kind: "help" };

  // Version flag: stable single-line output, no @dev-loops/core
  // import, so it works in a deps-less marketplace checkout too.
  if (cmd === "--version" || cmd === "-v") {
    if (args.length > 1) {
      return { kind: "malformed", message: "`--version` does not accept additional arguments.", usageAction: "version" };
    }
    return { kind: "version" };
  }

  // Top-level commands
  if (TOP_LEVEL_COMMANDS.has(cmd)) {
    if (args.some((a) => a === "--help" || a === "-h")) return { kind: "help" };
    if (args.length > 1) return { kind: "malformed", message: `\`${cmd}\` does not accept additional arguments.`, usageAction: cmd };
    return { kind: "action", action: cmd };
  }

  // Viewer lifecycle: handled in-process by the shared executor, so it is
  // intercepted before script routing. `--help` still falls through to the
  // `inspect` category help, which lists these actions.
  if (cmd === "inspect"
    && Object.prototype.hasOwnProperty.call(INSPECT_LIFECYCLE_DESCRIPTIONS, sub ?? "")
    && !args.slice(1).some((a) => a === "--help" || a === "-h")) {
    return { kind: "action", action: "inspect" };
  }

  // Subcommand routing
  const routes = SUBCOMMAND_ROUTES[cmd];
  if (routes) {
    // If second arg is --help/-h or missing, show category help
    if (!sub || sub === "--help" || sub === "-h") {
      return { kind: "category_help", category: cmd };
    }
    // Check if any remaining arg is --help — delegate to script
    // Args after `--` belong to the launched program, not to the routed script.
    const ownArgs = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    if (ownArgs.slice(1).some((a) => a === "--help" || a === "-h")) {
      const alias = resolveSubcommandAlias(cmd, sub);
      const resolvedSub = alias ? alias.canonical : sub;
      const scriptPath = routes[resolvedSub];
      if (!scriptPath) return { kind: "category_help", category: cmd };
      return {
        kind: "subcommand_help",
        scriptPath: path.resolve(REPO_ROOT, scriptPath),
        // Surface the deprecation notice on the --help fast-path too, so a
        // deprecated alias signals migration in help mode (not only on dispatch).
        ...(alias ? { deprecationNotice: alias.notice } : {}),
      };
    }
    const route = resolveSubcommandRoute(args);
    if (route) return { kind: "subcommand", ...route };
    return { kind: "category_help", category: cmd };
  }

  // Unknown
  return { kind: "malformed", message: `Unrecognized command: ${cmd}.` };
}

// CLI-CHECKOUT-DELEGATION: an installed CLI runs the source checkout's CLI for these categories.
const CHECKOUT_DELEGATED_CATEGORIES = new Set(["gate", "loop", "pr"]);

function hasDevLoopsPackage(dir) {
  try { return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).name === "dev-loops" && statSync(path.join(dir, "scripts")).isDirectory(); } catch { return false; }
}

// Trust rule (same as the launcher's, which cannot import this module): a main worktree is honored.
// A linked worktree is honored only when the main worktree of its repository is itself a checkout.
// PR content cannot add or change a `.git` entry, so it cannot forge this input. Reads files only.
function isHonoredCheckout(dir) {
  try {
    const git = path.join(dir, ".git");
    const st = lstatSync(git);
    if (st.isDirectory()) return true;
    if (!st.isFile()) return false;
    const gitdir = path.resolve(dir, /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"))[1].trim());
    const common = realpathSync(path.resolve(gitdir, readFileSync(path.join(gitdir, "commondir"), "utf8").trim()));
    const main = path.dirname(common);
    return realpathSync(path.join(main, ".git")) === common && hasDevLoopsPackage(main);
  } catch { return false; }
}

export function findSkewedCheckout(cwd, stderr = process.stderr) {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    let pkg = null;
    try { pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")); } catch { /* no package.json here */ }
    if (pkg?.name === "dev-loops" && typeof pkg.version === "string") {
      const version = pkg.version;
      try {
        realpathSync(path.join(dir, "cli/index.mjs"));
        const root = realpathSync(dir);
        if (root === realpathSync(REPO_ROOT)) return null;
        if (isHonoredCheckout(dir)) return { root, version };
        writeLines(stderr, [`[dev-loops] skipping ${JSON.stringify(dir)}: it looks like a dev-loops checkout, but it is not a main worktree and not a linked worktree of a dev-loops main worktree (CLI-CHECKOUT-DELEGATION).`]);
      } catch { /* no CLI entry: keep walking */ }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

// Interactive routes (loop claude-launch) need the real TTY; injected streams get the piped path.
export function delegationStdio(stdout, stderr) {
  return stdout === process.stdout && stderr === process.stderr ? "inherit" : ["ignore", "pipe", "pipe"];
}

// Ctrl-C reaches the whole foreground group; an inherited-stdio child owns the terminal, so this wrapper must stay alive.
export function withSigintGuard(stdio, fn) {
  if (stdio !== "inherit") return fn();
  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);
  try { return fn(); } finally { process.off("SIGINT", ignoreSigint); }
}

async function delegateToCheckout({ argv, cwd, env, stdout, stderr, spawnMaxBuffer, execPath, alreadyDelegated }) {
  if (alreadyDelegated || !CHECKOUT_DELEGATED_CATEGORIES.has(argv[0])) return null;
  const checkout = findSkewedCheckout(cwd, stderr);
  if (checkout === null) return null;
  const installed = readOwnVersion() ?? "unknown";
  const entry = path.join(checkout.root, "cli/index.mjs");
  if (installed !== checkout.version) {
    writeLines(stderr, [`[dev-loops] version skew: installed ${installed}, checkout ${checkout.version}; running ${entry} (CLI-CHECKOUT-DELEGATION).`]);
  }
  const stdio = delegationStdio(stdout, stderr);
  const result = withSigintGuard(stdio, () => spawnSync(execPath, [entry, ...argv], {
    cwd,
    encoding: "utf8",
    stdio,
    maxBuffer: spawnMaxBuffer,
    env: { ...env, DEVLOOPS_CHECKOUT_DELEGATED: "1" },
  }));
  if (result.error?.code === "ENOBUFS") {
    writeLines(stderr, [`child_output_too_large: the checkout CLI output exceeded the ${spawnMaxBuffer}-byte wrapper buffer.`]);
    return 1;
  }
  if (result.error) {
    // Lazy: the refusal module loads only on this error path and has no @dev-loops/core dependency.
    const { checkoutDelegationRefusal } = await import("../scripts/lib/checkout-delegation-refusal.mjs");
    writeLines(stderr, [checkoutDelegationRefusal({ installed, checkoutVersion: checkout.version, root: checkout.root, code: result.error.code ?? result.error.message, argv })]);
    return 1;
  }
  if (result.stdout) stdout.write(result.stdout);
  if (result.stderr) stderr.write(result.stderr);
  return result.status ?? 1;
}

export async function runCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  runtime,
  cwd = process.cwd(),
  // Test-only injection seam for the `doctor` registry freshness check;
  // production callers always take the real `fetchLatestPublishedVersion`.
  fetchLatestVersion,
  // Child-output buffer for routed subcommands.
  spawnMaxBuffer = SPAWN_MAX_BUFFER,
  // Test-only seam: a nonexistent path forces a checkout start failure.
  execPath = process.execPath,
} = {}) {
  // The guard must not reach grandchildren: read it, then drop it from the process env.
  const alreadyDelegated = Boolean(env.DEVLOOPS_CHECKOUT_DELEGATED);
  if (env === process.env) delete process.env.DEVLOOPS_CHECKOUT_DELEGATED;
  const delegated = await delegateToCheckout({ argv, cwd, env, stdout, stderr, spawnMaxBuffer, execPath, alreadyDelegated });
  if (delegated !== null) return delegated;
  const fromTop = parseTopLevelCommand(argv);

  switch (fromTop.kind) {
    case "help": {
      writeLines(stdout, buildCliHelpLines());
      return 0;
    }
    case "version": {
      const version = readOwnVersion() ?? "unknown";
      writeLines(stdout, [`dev-loops ${version}`]);
      return 0;
    }
    case "category_help": {
      writeLines(stdout, buildCategoryHelp(fromTop.category));
      return 0;
    }
    case "subcommand_help": {
      // The routed scripts import `@dev-loops/core` at their own top level, so
      // spawning one from a deps-less checkout would ERR_MODULE_NOT_FOUND in the
      // child instead of printing our friendly line — gate before spawning.
      if (!isCoreResolvable()) return writeCoreUnresolvableError(stderr);
      if (fromTop.deprecationNotice) { writeLines(stderr, [fromTop.deprecationNotice]); }
      const result = spawnSync("node", [fromTop.scriptPath, "--help"], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      });
      if (result.stdout) stdout.write(result.stdout);
      if (result.stderr) stderr.write(result.stderr);
      return result.status ?? (result.signal ? 1 : result.error ? 1 : 0);
    }
    case "action": {
      // `gates` reads gate config via `@dev-loops/core/config` (through the
      // shared executor); every other top-level action (help/status/doctor) is
      // core-independent and must keep working in a deps-less checkout.
      // `inspect` is in the same class: its lifecycle manager reaches
      // `@dev-loops/core` transitively (viewer CLI parsing -> repo-slug/gh).
      if ((fromTop.action === "gates" || fromTop.action === "inspect") && !isCoreResolvable()) {
        return writeCoreUnresolvableError(stderr);
      }
      const activeRuntime = runtime ?? createCliRuntime({ cwd });
      if (fromTop.action === "inspect" && !activeRuntime.uiLifecycle) {
        const { createInspectRunViewerLifecycleManager } = await import("../scripts/loop/inspect-run-viewer/managed-instance.mjs");
        activeRuntime.uiLifecycle = createInspectRunViewerLifecycleManager();
      }
      const result = await executeDevLoopsCommand({ input: argv, surface: "cli", runtime: activeRuntime, stdout });
      switch (result.kind) {
        case "help": { writeLines(stdout, buildCliHelpLines()); return 0; }
        case "checks": {
          // `doctor` names @dev-loops/core resolvability explicitly: a deps-less
          // plugin/marketplace checkout can still run `doctor` itself (it needs
          // no core import), so it's the one place that diagnoses the condition
          // the preflight above exits on for every other command.
          const coreOk = isCoreResolvable();
          const checks = result.action === "doctor"
            ? [...result.checks, {
                id: "core-resolvable",
                label: "@dev-loops/core resolvable (local script execution)",
                ok: coreOk,
                detail: coreOk
                  ? "`@dev-loops/core` resolves from this checkout; local scripts can run directly."
                  : CORE_UNRESOLVABLE_DETAIL,
              }, ...await buildStaleInstallChecks({ fetchLatestVersion })]
            : result.checks;
          const summary = summarizeChecks(checks);
          const readiness = describeReadiness(checks);
          const lines = [
            `dev-loops ${result.action}: ${summary.ok}/${summary.total} checks passed`,
            `Local loop readiness: ${readiness.localReady ? "ready" : "needs setup"}`,
            `Remote GitHub/Copilot readiness: ${readiness.remoteReady ? "ready" : "needs setup"}`,
          ];
          if (result.action === "status") { lines.push("Suggested next steps:", ...orderedCliSetupSteps(checks)); }
          else { lines.push(...renderCheckLines(checks)); }
          writeLines(stdout, lines);
          return 0;
        }
        case "unsupported": { writeLines(stderr, [result.message]); return 1; }
        case "inspect_result": {
          const failed = inspectResultSeverity(result) === "error";
          writeLines(failed ? stderr : stdout, renderInspectLines(result.action, result));
          return failed ? 1 : 0;
        }
        case "gates": { return 0; }
        case "malformed": {
          const lines = [result.message, ...buildCliHelpLines()];
          if (result.usageAction) lines.splice(1, 0, ...buildCliUsageLines(result.usageAction));
          writeLines(stderr, lines);
          return 1;
        }
        default: throw new Error(`Unhandled CLI result: ${result.kind}`);
      }
    }
    case "subcommand": {
      if (fromTop.error) { writeLines(stderr, [fromTop.error]); return 1; }
      // Same as subcommand_help: every routed script imports `@dev-loops/core`.
      if (!isCoreResolvable()) return writeCoreUnresolvableError(stderr);
      if (fromTop.deprecationNotice) { writeLines(stderr, [fromTop.deprecationNotice]); }
      const scriptArgs = fromTop.forwardedArgs || [];
      // Interactive launchers hand the terminal to the child: inherited stdio.
      if (INHERIT_STDIO_SCRIPTS.has(fromTop.scriptPath)) {
        // Ctrl-C reaches the whole foreground group; the child handles it, this wrapper must stay alive.
        const ignoreSigint = () => {};
        process.on("SIGINT", ignoreSigint);
        const inherited = spawnSync("node", [fromTop.scriptPath, ...scriptArgs], { cwd, stdio: "inherit" });
        process.off("SIGINT", ignoreSigint);
        return inherited.status ?? 1;
      }
      const result = spawnSync("node", [fromTop.scriptPath, ...scriptArgs], {
        cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: spawnMaxBuffer,
      });
      // A killed child (ENOBUFS) leaves a truncated stdout: emit nothing partial, fail with a typed message.
      if (result.error) {
        if (result.error.code !== "ENOBUFS") {
          writeLines(stderr, [`subcommand_spawn_failed: ${result.error.code ?? result.error.message}`]);
          return 1;
        }
        const hint = fromTop.scriptPath.endsWith("audit-pi-session.mjs")
          ? " Audit one transcript at a time (pass a single transcript file) or narrow the output with --jq/--fields."
          : "";
        writeLines(stderr, [`child_output_too_large: the subcommand output exceeded the ${spawnMaxBuffer}-byte wrapper buffer.${hint}`]);
        return 1;
      }
      if (result.stdout) stdout.write(result.stdout);
      if (result.stderr) stderr.write(result.stderr);
      return result.status ?? (result.signal ? 1 : result.error ? 1 : 0);
    }
    case "malformed": {
      const lines = [fromTop.message, ...buildCliHelpLines()];
      if (fromTop.usageAction) lines.splice(1, 0, ...buildCliUsageLines(fromTop.usageAction));
      writeLines(stderr, lines);
      return 1;
    }
    default:
      throw new Error(`Unhandled parse result: ${fromTop.kind}`);
  }
}

const invokedAsScript = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch { return false; }
})();

if (invokedAsScript) {
  process.exitCode = await runCli();
}
