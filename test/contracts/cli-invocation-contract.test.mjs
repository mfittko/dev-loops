import assert from "node:assert/strict";
import { test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { collectGeneratedAssets } from "../../scripts/claude/generate-claude-assets.mts";
import { withFiles } from "../_helpers.mjs";

// #801 + #833: the Pi runtime sources invoke the CLI as the package-local
// `node <dev-loops-package-root>/cli/index.mjs` form (resolves unambiguously from the installed
// package, no global install). The generated Claude tree rewrites that to the launcher form
// `dev-loops-run cli/index.mjs`, because the Claude plugin does not bundle `cli/`; the launcher
// resolves a live checkout first and otherwise the plugin's pinned installed package.

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));

const PI_TOKEN = "node <dev-loops-package-root>/cli/index.mjs";

// `npx dev-loops` (any whitespace: space, tab, or newline) NOT immediately followed by `@`
// is the unversioned, ambiguous form we ban across both the runtime source (#801/#833) and the
// consumer-facing surface (#1036). Single source so the test and the enforced intent never drift.
const UNVERSIONED_NPX = /npx\s+dev-loops(?!@)/g;

/** Every runtime source skill/agent file (the files Pi consumes directly). */
function runtimeSourceFiles() {
  const files = [];
  const skillsDir = path.join(repoRoot, "skills");
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const abs = path.join(skillsDir, entry.name, "SKILL.md");
    if (fs.existsSync(abs)) files.push(path.relative(repoRoot, abs));
  }
  const agentsDir = path.join(repoRoot, "agents");
  for (const entry of fs.readdirSync(agentsDir)) {
    if (entry.endsWith(".agent.md")) files.push(path.relative(repoRoot, path.join(agentsDir, entry)));
  }
  return files;
}

test("no unversioned `npx dev-loops` remains in the runtime source skills/agents (#801, #833)", () => {
  for (const rel of runtimeSourceFiles()) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const unversioned = raw.match(UNVERSIONED_NPX) ?? [];
    assert.deepEqual(unversioned, [], `${rel} must not contain unversioned \`npx dev-loops\``);
  }
});

test("the dev-loop runtime source uses the package-local `node .../cli/index.mjs` form (#801)", () => {
  const skill = fs.readFileSync(path.join(repoRoot, "skills/dev-loop/SKILL.md"), "utf8");
  const agent = fs.readFileSync(path.join(repoRoot, "agents/templates/coordinator.md"), "utf8");
  assert.ok(skill.includes(PI_TOKEN), "dev-loop SKILL.md must invoke the package-local CLI form");
  assert.ok(agent.includes(PI_TOKEN), "the coordinator template must invoke the package-local CLI form");
});

test("generated Claude skill/agent render `dev-loops-run cli/index.mjs`, never a pinned npx spec, and drop the package-local form", () => {
  const assets = collectGeneratedAssets({ repoRoot });
  const byTarget = new Map(assets.map((a) => [a.target, a.content]));
  // The dev-loop agent definition carries no CLI form since ADR 2482 (its template holds it, and no mirror ships the template).
  for (const target of [".claude/skills/dev-loop/SKILL.md"]) {
    const content = byTarget.get(target);
    assert.ok(content, `expected generated ${target}`);
    assert.ok(
      content.includes("dev-loops-run cli/index.mjs loop startup"),
      `${target} must render the launcher form for loop startup`,
    );
    assert.equal(/npx\s+dev-loops@/.test(content), false, `${target} must not carry a pinned npx spec`);
    assert.equal(
      content.includes(PI_TOKEN),
      false,
      `${target} must not contain the package-local CLI form (Claude bundles no cli/)`,
    );
    assert.equal(
      content.includes("<dev-loops-package-root>"),
      false,
      `${target} must not contain the Pi-only package-root note`,
    );
  }
});

// #1036: the consumer-facing invocation surface (docs, README, CLI help/usage strings) must
// also pin `npx dev-loops@<version>` — never the bare, ambiguous `npx dev-loops` that resolves
// a possibly-stale global/cached copy. `<version>` is the documented placeholder; concrete
// majors stay enforced by docs-identity-contract.
function collectFiles(dir, exts, root = repoRoot) {
  const out = [];
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(rel, exts, root));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(rel);
  }
  return out;
}

const npxSurface = (root = repoRoot) => [
  "README.md",
  ...collectFiles("docs", [".md"], root),
  ...collectFiles("extension", [".md"], root),
  ...collectFiles("cli", [".mjs", ".mts"], root),
  ...collectFiles("scripts", [".mjs", ".mts"], root),
];

test("the npx scan lists .mts sources", () =>
  withFiles({ "scripts/x.mts": "" }, (root) => {
    assert.deepEqual(npxSurface(root), ["README.md", "scripts/x.mts"]);
  }));

test("no unversioned `npx dev-loops` in the consumer-facing docs/CLI/tooling surface (#1036)", () => {
  // Glob the whole doc + CLI + script tree instead of hardcoding files, so a bare
  // `npx dev-loops` added anywhere later is caught. Internal tooling should invoke
  // the package-local `node .../cli/index.mjs` form, never bare npx.
  const offenders = [];
  for (const rel of npxSurface()) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    if ((raw.match(UNVERSIONED_NPX) ?? []).length > 0) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `consumer surface must pin npx dev-loops@<version>: ${offenders.join(", ")}`);
});

// #2145: the pi-only resolver ladder must give a live source checkout precedence as candidate #1,
// so a stale `~/.pi` (or global) install never silently shadows the checkout's own CLI. Both prose
// sites are duplicate ladders: they probe the git top level of cwd with `git` and `jq` (issue 3098)
// and apply the launcher's predicate (package name `dev-loops` plus a sibling `scripts/`).

const LADDER_SOURCE_FILES = ["skills/dev-loop/SKILL.md", "agents/templates/coordinator.md"];

test("both pi ladders carry the checkout walk-up as candidate #1 with the shared no-version-comparison rule (#2145)", () => {
  for (const rel of LADDER_SOURCE_FILES) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.ok(
      raw.includes("git -C <cwd> rev-parse --show-toplevel"),
      `${rel} must probe the git top level of cwd`,
    );
    assert.ok(raw.includes("jq -r .name"), `${rel} must read the package name with jq`);
    assert.ok(raw.includes("<toplevel>/scripts/"), `${rel} must require a sibling scripts/ dir`);
    assert.match(raw, /no version comparison/i, `${rel} must assert "checkout wins, no version comparison"`);
    // Candidate #1 must be the checkout probe (it appears before the Pi user-agent npm root candidate).
    const walkupAt = raw.indexOf("Live source checkout");
    const npmRootAt = raw.indexOf("Pi user-agent npm root");
    assert.ok(walkupAt > 0 && walkupAt < npmRootAt, `${rel} must list the checkout walk-up as candidate #1`);
    // The pi-only ladder note lives inside a stripped block, but the "NEVER find /" prohibition stays.
    assert.match(raw, /NEVER fall back to `find \/`/, `${rel} must preserve the unbounded-walk prohibition`);
  }
});

test("Pi candidate #1 requires a qualifying main checkout and a matching real .git path for a linked worktree", () => {
  for (const rel of LADDER_SOURCE_FILES) {
    const raw = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    const candidate = raw.match(/^1\. .*Live source checkout.*$/m)?.[0];
    assert.ok(candidate, `${rel} must state candidate #1`);
    assert.match(candidate, /rev-parse --path-format=absolute --git-common-dir/, rel);
    assert.match(candidate, /linked worktree only if the parent of the common directory has the same checkout shape and the real path of its `\.git` equals the common directory/, rel);
    assert.match(candidate, /A bare repository, even under a checkout-shaped parent, falls through/, rel);
  }
  const mirror = ".claude/skills/dev-loop/SKILL.md";
  const generated = collectGeneratedAssets({ repoRoot }).find((asset) => asset.target === mirror);
  assert.equal(fs.readFileSync(path.join(repoRoot, mirror), "utf8"), generated.content);
  assert.doesNotMatch(generated.content, /Pi user-agent npm root|checkout-shaped parent/);
});

test("the `.claude/bin/dev-loops-run` launcher shares the checkout-wins-no-version-comparison rule (#2145)", () => {
  const launcher = fs.readFileSync(path.join(repoRoot, ".claude/bin/dev-loops-run"), "utf8");
  assert.match(launcher, /NO version\s*\n?\/\/\s*comparison|NO version comparison/i, "dev-loops-run must state no version comparison");
  assert.ok(launcher.includes("function isCheckout") && launcher.includes("function findCheckout"),
    "dev-loops-run must define the isCheckout/findCheckout predicate the pi ladder mirrors");
  // Lock the predicate PARITY, not just its presence: the launcher's looksLikeCheckout (the shape
  // test that isCheckout applies before the trust rule) must key on the
  // same two conditions the pi ladder prose states — a sibling `scripts` dir AND
  // package.json name === "dev-loops". If a future launcher change drops either condition, this
  // fails so the pi prose ladder cannot silently diverge (AC: predicate uniform across harnesses).
  const shapeBody = launcher.slice(launcher.indexOf("function looksLikeCheckout"), launcher.indexOf("function isHonored"));
  assert.match(shapeBody, /"scripts"/, "dev-loops-run looksLikeCheckout must require a sibling scripts/ dir");
  assert.match(shapeBody, /=== *"dev-loops"/, 'dev-loops-run looksLikeCheckout must require package.json name === "dev-loops"');
});

