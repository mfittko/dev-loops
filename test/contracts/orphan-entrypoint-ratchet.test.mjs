import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { commandName, isSourceModule, withFiles } from "../_helpers.mjs";

// ── Orphan-verifier ratchet (issue #1620) ────────────────────────────────────
//
// The dominant defect shape in the enforcement audit is the *orphan verifier*: a
// producer computes an answer and no consumer ever checks it. This contract test
// is the ratchet for that class under `scripts/`.
//
// ## Surface
// A candidate **CLI entry point** is a standalone script under `scripts/**/*.mjs`
// that self-declares a CLI run via the repo's canonical `isDirectCliRun` gate.
// Shared library/primitives (`scripts/lib/`, `_*.mjs` helpers, asset/presentational
// generators) are excluded only by having callers: `_*.mjs` helpers re-export
// `isDirectCliRun`, so they are swept like any entry point and surface on the
// orphan set only if nothing wires them.
//
// ## "non-test caller"
// An entry point has a non-test caller when any non-test artifact **executes or
// wires it**:
//   - a non-test `.mjs` source imports the script (relative import resolving to
//     that file), or spawns it (`node <path>`), or references its relative path
//   - a `package.json` `scripts` entry or a `.github/workflows/*.{yml,yaml}`
//     step runs it
// Prose documentation (skills/, agents/, commands/, scripts/README.md,
// CHANGELOG.md) is NOT a caller: it describes command usage but does not execute
// or wire the script, and the orphan-verifier class the audit tracks is a
// code-consumer orphan. Scripts with only doc references but no code/CI wiring are
// therefore reported as orphans and carried with a `standalone` disposition so
// they are acknowledged explicitly rather than hidden.
// Published browser article assets under docs/articles/assets/ are not Node
// callers: teaching metadata may name scripts without executing or wiring them.
// Sources elsewhere, including Node/build sources under docs/, remain eligible.
//
// ## Ratchet
// `ORPHAN_ALLOWLIST` records the current orphan set with a one-line disposition
// each (wire-up / delete / standalone). The detected orphan set must EXACTLY equal
// the allowlist:
//   - a detected orphan not in the allowlist  -> NEW UNACKNOWLEDGED ORPHAN (fail)
//   - an allowlist entry no longer an orphan  -> STALE entry, now wired (fail)
// So the allowlist is a non-increasing ratchet: it can only shrink, and any new
// unwired CLI entry point fails the build unless explicitly acknowledged with a
// disposition. `standalone` marks intentionally-standalone operator/agent tools so
// the test does not force false wiring (AC4).
//
// ## Predicates
// Exported predicate/verifier functions inside an otherwise-wired script are not
// reachable by the whole-script scan, so the few curated ones (the issue's named
// orphans) are ratcheted individually via `PREDICATE_ORPHANS`: each must still
// exist and still have no non-test code importer; wiring one requires removing its
// entry. New predicate orphans inside wired scripts are intentionally not
// auto-scanned (a per-export scan is dominated by CLI plumbing and would be noise);
// the audit already enumerated the current set, and the ratchet's job is to stop
// the set from growing and to force each seeded decision.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "vendor", "site", "tmp", "test", "worktrees"]);

// Explicit current orphan inventory (scripts/): *path* -> one-line disposition.
// Re-sync by running the test with a deliberately-added/removed entry, or by
// wiring/deleting a script and removing its line here.
const ORPHAN_ALLOWLIST = new Map([
  ["scripts/loop/check-adr-tripwire.mjs", "standalone — command form of the ADR tripwire, agent-invoked per skills/dev-loop/SKILL.md; code imports scripts/loop/_adr-tripwire.mts"],
  ["scripts/loop/detect-internal-only-pr.mjs", "standalone — command form of the internal-only detector, documented only in the command catalog; no skill or code runs it; code imports scripts/loop/_internal-only.mts"],
  ["scripts/loop/check-refusal-recovery.mjs","standalone — RECOVERY-COMMAND-REQUIRED ratchet; its test runs it and a contributor runs it locally to lower the baseline"],
  ["scripts/loop/detect-tracker-pr-state.mjs", "standalone — tracker-to-PR sync state detector, agent-invoked per skills/docs/tracker-first-loop-state.md"],
  ["scripts/loop/ask-second-refiner.mjs", "standalone — second refiner call of challenge mode (GRILL-SECOND-REFINER in skills/loop-grill/SKILL.md)"],
  ["scripts/loop/verify-worker-handback.mjs", "standalone — the coordinator runs this verifier before accepting worker output per agents/templates/coordinator.md"],
  ["scripts/efficiency/lane-tokens.mjs", "standalone — one-line lane token report the orchestrator runs per MAIN-AGENT-STATUS-REPLY (issue #4172); a CLI subcommand is a non-goal"],
  ["scripts/github/classify-base-merge-carry.mjs", "standalone — writes the base-merge carry evidence record of GATE-EXEC-BASE-MERGE-VERDICT-CARRY; the other readers recompute it through _base-merge-carry"],
  ["scripts/github/audit-gate-evidence.mjs", "standalone — post-drive gate-evidence audit step (issue #1729), agent-invoked to scan both verdict surfaces"],
  ["scripts/github/audit-review-marker-presence.mjs", "standalone — advisory review-marker presence check, optionally agent-run per skills/review/SKILL.md"],
  ["scripts/github/emit-reviewer-blocked.mjs", "standalone — reviewer blocked-result emitter, agent-invoked from the review role template (ADR 2482)"],
  ["scripts/github/manage-sub-issues.mjs", "standalone — agent/operator sub-issue tree command (documented in scripts/README)"],
  ["scripts/github/withdraw-copilot-review-request.mjs", "standalone — Copilot review withdrawal step, agent-invoked"],
  ["scripts/github/wait-issue-comment.mjs", "standalone — comment wait of the discussion role, agent-invoked from agents/discussion.agent.md"],
  ["scripts/loop/check-retro-tooling.mjs", "standalone — retrospective-tooling check (whole script); its analyzeTranscript export is separately ratcheted as a predicate orphan"],
  ["scripts/loop/spec-context.mjs", "standalone — spec identity and changed-paths step of the gate round, agent-invoked from the gate-coordinator role template (ADR 2482, steps 4 and 13)"],
  ["scripts/loop/check-spawn-timeout.mjs", "standalone — lint for spawned children added without a timeout (developer checklist I1)"],
  ["scripts/loop/pi-intercom-listener.mjs", "standalone — the orchestrator runs it as a harness background command (MAIN-AGENT-PI-LANE-HANDOFF)"],
  ["scripts/loop/conductor-monitor.mjs", "standalone — agent/operator conductor monitor tool (documented in scripts/README)"],
  ["scripts/loop/detect-refinement-grill-state.mjs", "standalone — refinement-grill state detector, agent-invoked"],
  ["scripts/loop/apply-thread-judge.mjs", "standalone — applies the thread-mode judge verdict, coordinator-run per EXTERNAL-REVIEW-JUDGE-BEFORE-FIX in skills/copilot-pr-followup/SKILL.md"],
  ["scripts/loop/match-copilot-threads-to-gate-findings.mjs", "standalone — Copilot-thread vs gate-finding matcher (issue #3396), agent/operator-invoked report tool"],
  ["scripts/loop/resolve-verdict-ledger-source.mjs", "standalone — verdict/ledger tooling source resolver (issue #1661), skill-agent-invoked to prefer worktree-source when installed CLI stale"],
  ["scripts/loop/run-refinement-audit.mjs", "standalone — refinement audit step (documented in scripts/README), agent-invoked"],
  ["scripts/loop/steer-loop.mjs", "standalone — mid-flight steering CLI (submit, status, promote), operator/agent-invoked and documented in scripts/README; it joins the sweep now that it declares its direct run through isDirectCliRun"],
  ["scripts/loop/checkpoint-contract.mjs", "standalone — retrospective checkpoint write CLI, operator/skill-invoked per skills/docs/retrospective-checkpoint-contract.md"],
  ["scripts/loop/validate-pr-body-spec.mjs", "standalone — PR-body spec validator CLI run by skills/docs/acceptance-criteria-verification.md and skills/docs/merge-preconditions.md"],
  ["scripts/refine/refine-plan-file.mjs", "standalone — refine-flow phase-file step, agent-invoked"],
  ["scripts/docs/validate-changelog-completeness.mjs", "standalone — single-check form of one `test:docs` validator, named in skills/docs/pr-lifecycle-contract.md; other code imports the check from scripts/lib"],
  ["scripts/efficiency/audit.mjs", "standalone — offline token and denial totals, operator-run; lane-tokens imports the operation from scripts/lib"],
  ["scripts/refine/prose-linkage-detector.mjs", "standalone — single-check form of one `refine verify` checker, documented only in scripts/README and the command catalog; no skill, command or code runs it"],
  ["scripts/refine/scope-boundary-cross-checker.mjs", "standalone — single-check form of one `refine verify` checker, documented only in scripts/README and the command catalog; no skill, command or code runs it"],
  ["scripts/refine/refinement-completeness-checker.mjs", "standalone — single-check form of one `refine verify` checker, named as the verifier in skills/docs/epic-tree-refinement-procedure.md; no code runs the command"],
  ["scripts/refine/tree-integrity-validator.mjs", "standalone — single-check form of one `refine verify` checker, documented only in scripts/README and the command catalog; no skill, command or code runs it"],
  ["scripts/refine/scaffold-spike-file.mjs", "standalone — spike scaffold step, run by commands/loop-start-spike.command.md and documented in skills/docs/spike-mode-contract.md"],
  ["scripts/refine/validate-spike-file.mjs", "standalone — spike findings check, operator/agent-invoked per skills/docs/spike-mode-contract.md"],
  ["scripts/loop/detect-tracker-first-loop-state.mjs", "standalone — directly invoked detector, documented in skills/docs/tracker-first-loop-state.md and skills/docs/entrypoint-strategies.md"],
  ["scripts/loop/resolve-gate-dispatch.mjs", "standalone — gate coordinator dispatch step of the role template; copilot-pr-handoff.mjs also spawns it by a relative path this scan does not read"],
  ["scripts/rename-to-ts.mjs", "standalone — temporary rename of the v2 TypeScript move, run by the rename slice's author and deleted at the v2 cutover"],
  ["scripts/release/bump-version.mjs", "standalone — sanctioned five-surface version bump, the only supported bump path per skills/docs/release-runbook.md; operator/runbook-invoked, deliberately not on the consumer CLI (maintainer-only) and bump-only so it does not run in release.yml"],
]);

// Curated predicate orphans: `scripts/...` -> { export, disposition }.
// The predicate ratchet covers named-EXPORT predicate orphans only: an `export
// (async )function <name>` inside an otherwise-wired script that has no non-test
// import. This matches AC1's "exported CLI/predicate entry points" scope.
//
// The issue's other named orphans that are NOT exported predicates are
// intentionally NOT ratcheted here, and are documented as acknowledged
// exclusions rather than silently dropped:
//   - `localPhaseDocAllowed` (scripts/github/resolve-tracker-local-spec.mjs:188) is
//     an output FIELD (`false`), not an exported predicate, so the named-export
//     scan cannot cover it; it is documented-standalone (README + tests) and left
//     as a field-level acknowledged orphan, consistent with the non-goal of not
//     extending this check to packages/core/src in this pass.
//   - `gates.spike` is a config field defined in resolve-dev-loop-startup.mjs and
//     referenced only by config tests; it is likewise a field, not an exported
//     predicate, and is acknowledged rather than export-ratcheted.
// Seeding an exported predicate here requires removing its entry once wired (the
// STALE direction), exactly like the whole-script allowlist.
const PREDICATE_ORPHANS = new Map([
  [
    "scripts/loop/check-retro-tooling.mjs",
    { export: "analyzeTranscript", disposition: "standalone — transcript analyzer called by operate() in scripts/loop/check-retro-tooling.mjs" },
  ],
]);

// ── Filesystem helpers ──────────────────────────────────────────────────────

async function walkMjs(dir, out = [], ext = [".mjs", ".mts"]) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      await walkMjs(abs, out, ext);
    } else if (entry.isFile() && ext.some((e) => entry.name.endsWith(e))) {
      out.push(abs);
    }
  }
  return out;
}

const fileCache = new Map();
async function read(f) {
  if (!fileCache.has(f)) fileCache.set(f, await readFile(f, "utf8"));
  return fileCache.get(f);
}

// ── Caller detection ────────────────────────────────────────────────────────

// Non-test Node caller sources, excluding published browser article assets.
async function nonTestSources(repoRoot = REPO_ROOT) {
  const all = await walkMjs(repoRoot);
  const browserAssetDir = path.join(repoRoot, "docs", "articles", "assets") + path.sep;
  return all.filter((f) => !f.split(path.sep).includes("test") && !f.startsWith(browserAssetDir));
}

// Shared import/export-from statement scraper: returns `{ statement, spec }` for
// every `from` clause, matching both single- and double-quoted specifiers so all
// entry points (and every parser below) normalize quotes identically.
function importFromStatements(code) {
  const out = [];
  const re = /(?:import|export)[^;]*?\bfrom\s*(["'])([^"']+)\1/g;
  let m;
  while ((m = re.exec(code))) out.push({ statement: m[0], spec: m[2] });
  return out;
}

// Relative import targets in `code` originating from `fromFile`, resolved to abs.
function resolveRelativeImportTargets(code, fromFile) {
  const targets = [];
  for (const { spec } of importFromStatements(code)) {
    if (!spec.startsWith(".")) continue;
    const abs = path.resolve(path.dirname(fromFile), spec);
    if (isSourceModule(abs)) targets.push(abs);
  }
  return targets;
}

function hasSpawnOrPathRef(code, rel, base) {
  // A dynamic import names a moved script by its source name.
  if (code.includes(rel) || code.includes(rel.replace(/\.mjs$/, ".mts"))) return true;
  return new RegExp(`node\\s+["']?\\S*${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(code);
}

// Determine whether a CLI entry-point script has any non-test caller.
async function hasNonTestCaller(scriptAbs, scriptRel, base, sources, workflowTexts, pkgText) {
  for (const source of sources) {
    if (source === scriptAbs) continue;
    const code = await read(source);
    if (resolveRelativeImportTargets(code, source).some((t) => t === scriptAbs)) {
      return true;
    }
    if (hasSpawnOrPathRef(code, scriptRel, base)) return true;
  }
  // A command file calls a moved script by its source name.
  const names = [base, scriptRel, base.replace(/\.mjs$/, ".mts")];
  if ([pkgText, ...workflowTexts].some((text) => names.some((name) => text.includes(name)))) return true;
  return false;
}

// ── Surface ──────────────────────────────────────────────────────────────────

// "scripts/<...>/file.mjs" for every CLI entry point (uses isDirectCliRun).
async function cliEntryPoints(repoRoot = REPO_ROOT) {
  const scripts = await walkMjs(path.join(repoRoot, "scripts"));
  const entry = [];
  for (const f of scripts) {
    const code = await read(f);
    if (/isDirectCliRun/.test(code)) {
      entry.push({ abs: f, rel: commandName(path.relative(repoRoot, f).split(path.sep).join("/")), base: commandName(path.basename(f)) });
    }
  }
  return entry;
}

test("a .mts entry point is listed under its .mjs name and needs a caller", () =>
  withFiles({ "scripts/x.mts": "isDirectCliRun(import.meta.url);\n", "scripts/runner.mts": 'import "./x.mts";\nexport { a } from "./x.mts";\n' }, async (root) => {
    const [entry] = await cliEntryPoints(root);
    assert.equal(entry.rel, "scripts/x.mjs");
    assert.equal(await hasNonTestCaller(entry.abs, entry.rel, entry.base, [], [], ""), false);
    assert.equal(await hasNonTestCaller(entry.abs, entry.rel, entry.base, await nonTestSources(root), [], ""), true);
  }));

async function workflowTexts() {
  const workflowRoot = path.join(REPO_ROOT, ".github");
  const out = [];
  const all = await walkMjs(workflowRoot, [], [".yml", ".yaml"]).catch(() => []);
  for (const f of all) out.push(await read(f));
  return out;
}

test("browser article metadata is not a CLI caller, but Node imports and spawns outside its asset directory are", async () => {
  const scriptRel = "scripts/fixture/inspect-outcome.mjs";
  for (const caller of [
    { file: "docs/node-tools/runner.mjs", code: 'import "../../scripts/fixture/inspect-outcome.mjs";' },
    { file: "scripts/runner.mjs", code: `import { spawnSync } from "node:child_process"; spawnSync(process.execPath, [${JSON.stringify(scriptRel)}]);` },
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), "orphan-caller-fixture-"));
    try {
      const script = path.join(root, scriptRel);
      const browserModel = path.join(root, "docs/articles/assets/native-model.mjs");
      await mkdir(path.dirname(script), { recursive: true });
      await mkdir(path.dirname(browserModel), { recursive: true });
      await writeFile(script, 'console.log("fixture CLI");\n');
      await writeFile(browserModel, `export const graph = { nodes: [{ label: "Inspect outcome", src: ${JSON.stringify(scriptRel)} }] };\n`);
      assert.equal(await hasNonTestCaller(script, scriptRel, path.basename(script), await nonTestSources(root), [], ""), false);

      const source = path.join(root, caller.file);
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, caller.code);
      assert.equal(await hasNonTestCaller(script, scriptRel, path.basename(script), await nonTestSources(root), [], ""), true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("every CLI entry point under scripts/ either has a non-test caller or is allowlisted (orphan ratchet)", async () => {
  const sources = await nonTestSources();
  const wfTexts = await workflowTexts();
  const pkgText = await read(path.join(REPO_ROOT, "package.json"));
  const entry = await cliEntryPoints();

  const orphans = new Map();
  for (const e of entry) {
    if (!(await hasNonTestCaller(e.abs, e.rel, e.base, sources, wfTexts, pkgText))) {
      orphans.set(e.rel, true);
    }
  }

  const orphanSet = [...orphans.keys()];
  const allowSet = [...ORPHAN_ALLOWLIST.keys()];

  const unexpected = orphanSet.filter((p) => !ORPHAN_ALLOWLIST.has(p));
  assert.deepEqual(
    unexpected,
    [],
    `NEW UNACKNOWLEDGED ORPHAN(S) under scripts/: ${unexpected.join(", ")} — wire the script or add it to ORPHAN_ALLOWLIST in orphan-entrypoint-ratchet.test.mjs with a disposition`,
  );

  const stale = allowSet.filter((p) => !orphans.has(p));
  assert.deepEqual(
    stale,
    [],
    `STALE ALLOWLIST ENTRIES that now have a non-test caller (remove them; the ratchet only shrinks): ${stale.join(", ")}`,
  );

  // Every allowlist entry must carry a non-empty disposition (AC2/AC4).
  for (const [p, disposition] of ORPHAN_ALLOWLIST) {
    assert.ok(disposition && disposition.trim().length > 0, `allowlist entry ${p} needs a one-line disposition`);
  }
});

test("seeded predicate orphans still exist and still have no non-test code importer (predicate ratchet)", async () => {
  const sources = await nonTestSources();

  for (const [rel, { export: exportName, disposition }] of PREDICATE_ORPHANS) {
    assert.ok(disposition && disposition.trim().length > 0, `predicate entry ${rel} needs a one-line disposition`);
    const script = resolveScriptPath(rel, REPO_ROOT);
    const code = await read(script);
    const exportStillExists = new RegExp(`export\\s+(?:async\\s+)?function\\s+${exportName}\\b`).test(code);
    const namedImportRe = new RegExp(`import\\s*\\{[^}]*\\b${exportName}\\b[^}]*}`);
    let importer = null;
    for (const source of sources) {
      const scode = await read(source);
      const namedStmt = importFromStatements(scode).find((s) => namedImportRe.test(s.statement));
      if (!namedStmt) continue;
      if (resolveRelativeImportTargets(scode, source).includes(script)) {
        importer = path.relative(REPO_ROOT, source);
        break;
      }
    }
    assert.ok(exportStillExists, `predicate orphan ${rel}::${exportName} no longer exists — delete its PREDICATE_ORPHANS entry`);
    assert.equal(
      importer,
      null,
      `predicate orphan ${rel}::${exportName} now has a non-test importer (${importer}) — wire it intentionally or remove the entry`,
    );
  }
});
