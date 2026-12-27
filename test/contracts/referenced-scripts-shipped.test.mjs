// Every `scripts/...*.mjs` path cited anywhere in the shipped instruction
// surfaces (skills, commands, agents, the .claude mirror, and the guidance
// strings a few core scripts print) must actually be part of the published
// npm package — otherwise a consumer install hits a dangling script
// reference, or a stale global install masquerades as a tooling bug (#1481).
//
// This computes the packed file set the same way `npm pack` would, WITHOUT
// shelling out to `npm pack` (too slow for a unit-run contract test): it
// parses the root package.json `files` array and expands it against the
// worktree — directories walked recursively, a `!path` entry removing that
// path and everything below it — plus the files npm always ships regardless
// of `files` (package.json itself). This repo ships no `.npmignore`, so there
// is no further ignore-pattern layer to reproduce here. The
// expansion was cross-validated once against a live `npm pack --dry-run`
// (exact match at the time of the check) during review; the test itself runs offline and
// re-validating against a live pack is a manual spot-check, not a suite step.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";

import { resolveScriptPath } from "../../scripts/lib/command-routes.mjs";
import { withFiles } from "../_helpers.mjs";
import { ALWAYS_EXCLUDED_DIR_NAMES, flatDir, walkByExt } from "./_walk-helpers.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ── Packed file set (pure, no `npm pack`) ──────────────────────────

function walkFiles(absDir, repoRoot, out) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory() && ALWAYS_EXCLUDED_DIR_NAMES.has(entry.name)) continue;
    const absChild = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(absChild, repoRoot, out);
    } else if (entry.isFile()) {
      const relPosix = path.relative(repoRoot, absChild).split(path.sep).join("/");
      out.add(relPosix);
    }
  }
}

// Expands the root package.json `files` array against the worktree into the
// set of file paths (posix-relative to `repoRoot`) that `npm pack` would
// include. A pure filesystem walk — never shells out to npm.
function expandPackedFileSet(repoRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const files = new Set(["package.json"]); // npm always ships package.json regardless of `files`
  for (const entry of pkg.files ?? []) {
    if (entry.startsWith("!")) {
      const excluded = entry.slice(1);
      for (const file of files) {
        if (file === excluded || file.startsWith(`${excluded}/`)) files.delete(file);
      }
      continue;
    }
    const absEntry = path.join(repoRoot, entry);
    if (!fs.existsSync(absEntry)) continue;
    const stat = fs.statSync(absEntry);
    if (stat.isDirectory()) {
      walkFiles(absEntry, repoRoot, files);
    } else if (stat.isFile()) {
      const relPosix = path.relative(repoRoot, absEntry).split(path.sep).join("/");
      files.add(relPosix);
    }
  }
  return files;
}

// ── Referenced-script collection ───────────────────────────────────

// Matches a whole path-like token ending in `scripts/...mjs`, including any
// leading relative segments (e.g. `../dev-loop/scripts/foo.mjs`) — matching
// only the literal `scripts/[A-Za-z0-9_/.-]+\.mjs` suffix would silently
// truncate the leading `../dev-loop/` and misresolve the reference.
const SCRIPT_REFERENCE_RE = /[A-Za-z0-9_.\-/]*scripts\/[A-Za-z0-9_/.-]+\.mjs/g;

function surfaceFiles(repoRoot) {
  return [
    ...walkByExt(path.join(repoRoot, "skills"), [".md"], []),
    ...flatDir(path.join(repoRoot, "commands"), ".md", []),
    ...flatDir(path.join(repoRoot, "agents"), ".md", []),
    ...walkByExt(path.join(repoRoot, ".claude"), [".md"], []),
    path.join(repoRoot, "scripts/loop/resolve-dev-loop-startup.mjs"),
    path.join(repoRoot, "scripts/loop/build-handoff-envelope.mjs"),
    // The route table is the largest single set of scripts/...mjs references in
    // the package — a mistyped or unshipped route is exactly the
    // dangling-reference symptom this contract guards against, and nothing else
    // validates those route targets.
    path.join(repoRoot, "cli/index.mjs"),
    path.join(repoRoot, "scripts/lib/command-routes.mjs"),
    ...walkByExt(path.join(repoRoot, "packages/core/src"), [".mjs", ".mts"], []),
  ];
}

function collectReferences(repoRoot) {
  const references = [];
  for (const surfaceFile of surfaceFiles(repoRoot)) {
    if (!fs.existsSync(surfaceFile)) continue;
    const content = fs.readFileSync(surfaceFile, "utf8");
    for (const match of content.matchAll(SCRIPT_REFERENCE_RE)) {
      // `<dev-loops-package-root>/scripts/x.mjs` matches with a leading slash; it names the root-relative script.
      references.push({ ref: match[0].replace(/^\/(?=(?:scripts|skills)\/)/, ""), surfaceFile });
    }
  }
  return references;
}

// Resolves a cited `scripts/...mjs` reference to the repo-relative path it
// actually names: root-relative first (how routed CLI scripts cite each
// other), then relative to the citing file's directory. Returns null if neither
// candidate exists on disk at all (a genuinely dangling reference).
function resolveReference(repoRoot, ref, surfaceFile) {
  // A source tree may hold a cited `.mjs` script as `.mts`; the packed file set then names that file.
  for (const base of [repoRoot, path.dirname(surfaceFile)]) {
    const found = resolveScriptPath(ref, base);
    if (fs.existsSync(found)) return path.relative(repoRoot, found).split(path.sep).join("/");
  }
  return null;
}

test("a cited .mjs script resolves to its .mts source, and the core walk lists .mts files", () =>
  withFiles({ "scripts/x.mts": "", "packages/core/src/y.mts": "" }, (root) => {
    assert.equal(resolveReference(root, "scripts/x.mjs", path.join(root, "skills/a.md")), "scripts/x.mts");
    assert.ok(surfaceFiles(root).includes(path.join(root, "packages/core/src/y.mts")));
  }));

// Pure: given a repo root, a `{ ref, surfaceFile }` reference list, and a
// packed-file Set, returns the human-readable failure strings for any
// reference that doesn't resolve to a real, packed script. Factored out so a
// synthetic reference/packed-set pair (below) can drive it directly, proving
// the contract actually flags what it claims to.
function computeDanglingReferenceFailures(repoRoot, references, packedFiles) {
  const failures = [];
  for (const { ref, surfaceFile } of references) {
    const relSurface = path.relative(repoRoot, surfaceFile);
    const resolved = resolveReference(repoRoot, ref, surfaceFile);
    if (!resolved) {
      failures.push(`${relSurface} cites \`${ref}\` — no such script exists on disk`);
      continue;
    }
    if (!packedFiles.has(resolved)) {
      failures.push(`${relSurface} cites \`${ref}\` -> \`${resolved}\`, which exists on disk but is NOT in the packed npm file set`);
    }
  }
  return failures;
}

// Per-root vacuous-pass guard: `commands/` and `agents/` are scanned via the
// shared `flatDir` helper, which fails OPEN (returns an empty list) when the
// dir is missing. The aggregate `references.length > 0` check below is
// satisfied by OTHER surface roots (skills, packages/core/src, ...), so a
// vanished/renamed `commands/` or `agents/` dir would otherwise silently
// shrink the scanned surface with no test failure. Assert each root
// contributes at least one surface file directly.
test("the commands/ and agents/ surface roots each contribute at least one surface file", () => {
  const commandsFiles = flatDir(path.join(REPO_ROOT, "commands"), ".md", []);
  assert.ok(commandsFiles.length > 0, "expected commands/ to contribute at least one .md surface file — a vanished/renamed commands/ dir would silently shrink the scanned surface");

  const agentsFiles = flatDir(path.join(REPO_ROOT, "agents"), ".md", []);
  assert.ok(agentsFiles.length > 0, "expected agents/ to contribute at least one .md surface file — a vanished/renamed agents/ dir would silently shrink the scanned surface");
});

test("every scripts/...mjs reference in the shipped instruction surfaces is in the packed npm file set", () => {
  const packedFiles = expandPackedFileSet(REPO_ROOT);
  assert.ok(packedFiles.size > 100, `packed file set looks too small (${packedFiles.size}) — expansion likely broken`);

  const references = collectReferences(REPO_ROOT);
  assert.ok(references.length > 0, "expected at least one scripts/...mjs reference across the scanned surfaces");

  const failures = computeDanglingReferenceFailures(REPO_ROOT, references, packedFiles);

  assert.deepEqual(failures, [], `dangling/unshipped scripts/...mjs references:\n${failures.join("\n")}`);
});

test("a `!` files entry removes its paths from the packed set", () => {
  const packedFiles = expandPackedFileSet(REPO_ROOT);
  assert.ok(!packedFiles.has("scripts/loop/inspect-run-viewer/vendor/mermaid.min.js"));
  assert.ok(packedFiles.has("scripts/loop/consolidate-fanin.mjs"));
});

// Negative self-test: proves the contract can actually FAIL, not just pass
// vacuously. A reference to a script that exists nowhere on disk must be
// flagged as dangling, and a reference to a script that exists on disk but
// is missing from the packed set must be flagged as unshipped.
test("computeDanglingReferenceFailures flags a dangling reference and an unshipped-but-on-disk reference", () => {
  const surfaceFile = path.join(REPO_ROOT, "skills/dev-loop/SKILL.md");
  const packedFiles = expandPackedFileSet(REPO_ROOT);

  const danglingFailures = computeDanglingReferenceFailures(
    REPO_ROOT,
    [{ ref: "scripts/does-not-exist-synthetic-1481.mjs", surfaceFile }],
    packedFiles,
  );
  assert.equal(danglingFailures.length, 1);
  assert.match(danglingFailures[0], /no such script exists on disk/);

  const realScript = resolveReference(REPO_ROOT, "scripts/loop/consolidate-fanin.mjs", surfaceFile);
  assert.ok(packedFiles.has(realScript), "fixture assumes this real script is normally packed");
  const packedFilesMissingOne = new Set(packedFiles);
  packedFilesMissingOne.delete(realScript);
  const unshippedFailures = computeDanglingReferenceFailures(
    REPO_ROOT,
    [{ ref: realScript, surfaceFile }],
    packedFilesMissingOne,
  );
  assert.equal(unshippedFailures.length, 1);
  assert.match(unshippedFailures[0], /NOT in the packed npm file set/);
});
