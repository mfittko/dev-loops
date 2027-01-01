// Sanctioned atomic version-bump contract (seven-surface lockstep bump).
//
// Coverage layers, all CI-safe (no bun install, no resolvable @dev-loops/core):
//  - Pure fixture units for the surface logic: manifest edits, per-surface drift
//    detection, and non-bare-token rejection.
//  - The real fail-closed lockstep guard (`assert-core-dependency-version.mjs`,
//    node:-pure) driven against a bumped fixture — accepts lockstep, fails
//    closed on a stale field.
//  - The `bumpVersion` orchestration driven with an injected runner that
//    simulates the regen subprocesses: proves the surfaces→guards→staging
//    sequence, that only the enumerated release paths are staged, and that a
//    residual drift throws.
//
// The full real pipeline (actual `bun install` + `generate-claude-assets`) is
// proven by the release rehearsal in the PR and by the `claude-assets-reproducible`
// / `claude-plugin-manifest` contracts that already run under `bun run verify`.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bumpVersion, inspectSurfaces, run, stampChangelog, writeClaudePluginPin, writeManifestSurfaces } from "../../scripts/release/bump-version.mts";
import { extractChangelogSection } from "../../scripts/lib/release-changelog.mts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CORE_DEP = "@dev-loops/core";
const PRERELEASE = "1.0.2-rc.99"; // a token that is never the repo's own version

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function lockfile(version) {
  return `{\n  "workspaces": {\n    "": { "dependencies": { "${CORE_DEP}": "^${version}" } },\n    "packages/core": { "name": "${CORE_DEP}", "version": "${version}" }\n  }\n}\n`;
}

// A minimal `.claude` plugin lock fixture mirroring the committed lock's relevant shape: the two
// first-party entries `writeClaudePluginPin` mutates carry a stale integrity value, and one
// third-party `yaml` entry must stay unchanged after a bump.
function claudePluginLock(version) {
  return {
    lockfileVersion: 3,
    packages: {
      "": { name: "dev-loops-plugin", dependencies: { "dev-loops": version } },
      "node_modules/dev-loops": {
        version,
        resolved: `https://registry.npmjs.org/dev-loops/-/dev-loops-${version}.tgz`,
        integrity: "sha512-stale-should-be-removed-on-bump==",
        dependencies: { "@dev-loops/core": `^${version}`, yaml: "^2.9.0" },
      },
      "node_modules/@dev-loops/core": {
        version,
        resolved: `https://registry.npmjs.org/@dev-loops/core/-/core-${version}.tgz`,
        integrity: "sha512-stale-should-be-removed-on-bump==",
      },
      "node_modules/yaml": {
        version: "2.9.0",
        resolved: "https://registry.npmjs.org/yaml/-/yaml-2.9.0.tgz",
        integrity: "sha512-real-third-party-hash==",
      },
    },
  };
}

// A minimal fixture carrying all seven surfaces, initially at `from`.
function makeFixture(from) {
  const dir = mkdtempSync(path.join(tmpdir(), "bump-version-fixture-"));
  mkdirSync(path.join(dir, "packages/core"), { recursive: true });
  mkdirSync(path.join(dir, ".claude/.claude-plugin"), { recursive: true });
  writeJson(path.join(dir, "package.json"), {
    name: "dev-loops",
    version: from,
    dependencies: { [CORE_DEP]: `^${from}` },
  });
  writeJson(path.join(dir, "packages/core/package.json"), { name: CORE_DEP, version: from });
  writeJson(path.join(dir, ".claude/.claude-plugin/plugin.json"), { name: "dev-loops", version: from });
  writeJson(path.join(dir, ".claude/package.json"), { name: "dev-loops-plugin", private: true, dependencies: { "dev-loops": from } });
  writeJson(path.join(dir, ".claude/package-lock.json"), claudePluginLock(from));
  writeFileSync(path.join(dir, "bun.lock"), lockfile(from));
  writeFileSync(
    path.join(dir, "CHANGELOG.md"),
    `# Changelog\n\n## Unreleased\n\n### Added\n\n- A documented change awaiting release.\n\n## ${from} - 2026-01-01\n\n- Prior release.\n`,
  );
  return dir;
}

// The Claude plugin's `.claude/package.json` dependency pin and the two first-party entries in
// `.claude/package-lock.json` must stay in lockstep with the released `dev-loops` version, or a
// plugin-only install resolves the wrong (or an unpublished) toolchain. `writeClaudePluginPin` is
// pure JSON surgery (bump runs pre-publish, before the target tarball exists on the registry).
function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

test("writeClaudePluginPin patches the manifest pin and both first-party lock entries", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const touched = writeClaudePluginPin(dir, "9.9.9");
    assert.deepEqual(touched, [path.join(dir, ".claude/package.json"), path.join(dir, ".claude/package-lock.json")]);

    const manifest = readJson(path.join(dir, ".claude/package.json"));
    assert.equal(manifest.dependencies["dev-loops"], "9.9.9");

    const lock = readJson(path.join(dir, ".claude/package-lock.json"));
    assert.equal(lock.packages[""].dependencies["dev-loops"], "9.9.9");

    const dl = lock.packages["node_modules/dev-loops"];
    assert.equal(dl.version, "9.9.9");
    assert.equal("resolved" in dl, false);
    assert.equal("integrity" in dl, false);
    assert.equal(dl.dependencies["@dev-loops/core"], "^9.9.9");

    const core = lock.packages["node_modules/@dev-loops/core"];
    assert.equal(core.version, "9.9.9");
    assert.equal("resolved" in core, false);
    assert.equal("integrity" in core, false);

    // The rest of the transitive tree is left byte-stable.
    const yaml = lock.packages["node_modules/yaml"];
    assert.equal(yaml.version, "2.9.0");
    assert.equal(yaml.integrity, "sha512-real-third-party-hash==");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeClaudePluginPin is idempotent on a re-run at the same target", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeClaudePluginPin(dir, "9.9.9");
    const once = readFileSync(path.join(dir, ".claude/package-lock.json"), "utf8");
    writeClaudePluginPin(dir, "9.9.9");
    const twice = readFileSync(path.join(dir, ".claude/package-lock.json"), "utf8");
    assert.equal(twice, once);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeClaudePluginPin fails closed when the manifest has no dev-loops dependency", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeJson(path.join(dir, ".claude/package.json"), { name: "dev-loops-plugin", private: true, dependencies: {} });
    assert.throws(() => writeClaudePluginPin(dir, "9.9.9"), /dev-loops dependency/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeClaudePluginPin fails closed when the lock is missing a first-party entry", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const lock = readJson(path.join(dir, ".claude/package-lock.json"));
    delete lock.packages["node_modules/@dev-loops/core"];
    writeJson(path.join(dir, ".claude/package-lock.json"), lock);
    assert.throws(() => writeClaudePluginPin(dir, "9.9.9"), /node_modules\/@dev-loops\/core/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeClaudePluginPin fails closed with a named path when node_modules/dev-loops has no dependencies object", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const lock = readJson(path.join(dir, ".claude/package-lock.json"));
    delete lock.packages["node_modules/dev-loops"].dependencies;
    writeJson(path.join(dir, ".claude/package-lock.json"), lock);
    assert.throws(
      () => writeClaudePluginPin(dir, "9.9.9"),
      /node_modules\/dev-loops"\]\.dependencies/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectSurfaces flags drift when the plugin pin is stale (the target version's own bump wasn't applied)", () => {
  const dir = makeFixture("1.0.0-pre.0"); // pin left at the OLD version; inspect against the NEW target
  try {
    const surfaces = inspectSurfaces(dir, "9.9.9");
    const drifted = surfaces.filter((s) => !s.ok).map((s) => s.name);
    assert.ok(drifted.includes(".claude plugin dev-loops pin"), JSON.stringify(drifted));
    assert.ok(drifted.includes(".claude lockfile dev-loops"), JSON.stringify(drifted));
    assert.ok(drifted.includes(".claude lockfile @dev-loops/core"), JSON.stringify(drifted));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeManifestSurfaces sets root version, core version, and the ^-pinned core range", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeManifestSurfaces(dir, PRERELEASE);
    const root = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const core = JSON.parse(readFileSync(path.join(dir, "packages/core/package.json"), "utf8"));
    assert.equal(root.version, PRERELEASE);
    assert.equal(root.dependencies[CORE_DEP], `^${PRERELEASE}`);
    assert.equal(core.version, PRERELEASE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectSurfaces confirms every surface row when in lockstep and flags each drift", () => {
  const dir = makeFixture(PRERELEASE); // fixture already fully at the token
  try {
    writeClaudePluginPin(dir, PRERELEASE); // a lockstep lock carries no first-party integrity
    const clean = inspectSurfaces(dir, PRERELEASE);
    assert.ok(clean.every((s) => s.ok), `expected all surfaces ok, got ${JSON.stringify(clean)}`);
    // Root and core version, core range, bun.lock, plugin.json, plugin pin, and the two plugin lock entries.
    assert.equal(clean.length, 8);

    // Drift one surface (the plugin manifest) and confirm exactly it fails closed.
    writeJson(path.join(dir, ".claude/.claude-plugin/plugin.json"), { name: "dev-loops", version: "9.9.9" });
    const drifted = inspectSurfaces(dir, PRERELEASE);
    const failed = drifted.filter((s) => !s.ok).map((s) => s.name);
    assert.deepEqual(failed, ["plugin.json version"]);

    // A stale plugin dependency pin is caught too. No npx call-site surface exists: the
    // generated forms resolve through the launcher, not a pinned npx spec.
    writeJson(path.join(dir, ".claude/.claude-plugin/plugin.json"), { name: "dev-loops", version: PRERELEASE });
    writeJson(path.join(dir, ".claude/package.json"), { name: "dev-loops-plugin", private: true, dependencies: { "dev-loops": "1.0.0-pre.0" } });
    const pinDrift = inspectSurfaces(dir, PRERELEASE);
    assert.deepEqual(pinDrift.filter((s) => !s.ok).map((s) => s.name), [".claude plugin dev-loops pin"]);
    assert.equal(pinDrift.some((s) => /npx/.test(s.name)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion rejects a non-bare target token (range operator or partial semver)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    assert.throws(() => bumpVersion({ repoRoot: dir, version: "^1.0.0", stage: false }), /bare full version/);
    assert.throws(() => bumpVersion({ repoRoot: dir, version: "1.0", stage: false }), /parse|bare full version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A runner that stands in for the regen subprocesses: it records every call and
// simulates the two that mutate surfaces (lockfile + .claude regen), so the
// fixture reaches full lockstep exactly as the real tools would.
function makeRegenRunner(dir, version, { regenPlugin = true } = {}) {
  const calls = [];
  const silents = [];
  const run = (command, args, cwd, silent) => {
    calls.push([command, ...args].join(" "));
    silents.push(silent);
    if (command === "bun" && args.includes("--lockfile-only")) {
      writeFileSync(path.join(dir, "bun.lock"), lockfile(version));
    }
    if (command === "node" && args.some((a) => a.endsWith("generate-claude-assets.mts")) && !args.includes("--check")) {
      if (regenPlugin) {
        writeJson(path.join(dir, ".claude/.claude-plugin/plugin.json"), { name: "dev-loops", version });
      }
    }
  };
  return { run, calls, silents };
}

test("bumpVersion drives surfaces → guards → staging in order and stages only the enumerated release paths", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const { run, calls } = makeRegenRunner(dir, PRERELEASE);
    const result = bumpVersion({ repoRoot: dir, version: PRERELEASE, run });

    assert.ok(result.ok);
    assert.equal(result.version, PRERELEASE);
    assert.ok(result.surfaces.every((s) => s.ok), `surface drift: ${JSON.stringify(result.surfaces.filter((s) => !s.ok))}`);

    // Guard sequence: lockfile regen → .claude regen → frozen-lockfile proof →
    // core-dep lockstep guard → reproducibility --check → staging, in order.
    const seq = calls.map((c) => {
      if (c.includes("--lockfile-only")) return "lockfile";
      if (c.includes("generate-claude-assets.mts --check")) return "check";
      if (c.includes("generate-claude-assets.mts")) return "generate";
      if (c.includes("--frozen-lockfile")) return "frozen";
      if (c.includes("assert-core-dependency-version.mts")) return "assert";
      if (c.startsWith("git add")) return "stage";
      return c;
    });
    assert.deepEqual(seq, ["lockfile", "generate", "frozen", "assert", "check", "stage"]);

    // Staging is an explicit enumerated pathspec — never a broad add.
    const stageCall = calls.find((c) => c.startsWith("git add"));
    assert.ok(stageCall.startsWith("git add -u -- "), stageCall);
    assert.ok(!/git add (-A|\.)/.test(stageCall), `broad add used: ${stageCall}`);
    for (const p of ["package.json", "packages/core/package.json", "CHANGELOG.md", "bun.lock", ".claude"]) {
      assert.ok(stageCall.includes(path.join(dir, p)), `missing staged path ${p}`);
    }

    // Sixth surface: the CHANGELOG's Unreleased heading is now stamped and the
    // release section is extractable end-to-end (the release-time guard's input).
    const changelog = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
    assert.ok(!/^##\s+Unreleased\b/im.test(changelog), "Unreleased heading must be stamped away");
    assert.match(extractChangelogSection(changelog, PRERELEASE), /documented change awaiting release/);

    // Idempotent: a same-target re-run over the already-bumped tree is a no-op —
    // surfaces stay in lockstep, no residual-drift throw, same staged set.
    const rerun = makeRegenRunner(dir, PRERELEASE);
    const again = bumpVersion({ repoRoot: dir, version: PRERELEASE, run: rerun.run });
    assert.ok(again.ok && again.surfaces.every((s) => s.ok), "same-target re-run must be a clean no-op");
    assert.deepEqual(again.staged, result.staged);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion assembles pending changeset fragments into the release section, removes them, and stages their deletion (#2293)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    mkdirSync(path.join(dir, "changes"));
    writeFileSync(path.join(dir, "changes", "README.md"), "fragments live here\n");
    writeFileSync(path.join(dir, "changes", "b-second.md"), "- Second fragment change (#2)\n");
    writeFileSync(path.join(dir, "changes", "a-first.md"), "- First fragment change (#1)\n");

    const { run, calls } = makeRegenRunner(dir, PRERELEASE);
    const result = bumpVersion({ repoRoot: dir, version: PRERELEASE, run });
    assert.ok(result.ok);

    // Both fragments (and the pre-existing Unreleased entry) land in the stamped section.
    const changelog = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
    const section = extractChangelogSection(changelog, PRERELEASE);
    assert.match(section, /documented change awaiting release/);
    assert.match(section, /First fragment change/);
    assert.match(section, /Second fragment change/);

    // Consumed fragments are removed; README (not a fragment) survives.
    assert.equal(existsSync(path.join(dir, "changes", "a-first.md")), false);
    assert.equal(existsSync(path.join(dir, "changes", "b-second.md")), false);
    assert.equal(existsSync(path.join(dir, "changes", "README.md")), true);

    // The deletions are staged via the enumerated `git add -u --` pathspec.
    const stageCall = calls.find((c) => c.startsWith("git add"));
    assert.ok(stageCall.includes(path.join(dir, "changes", "a-first.md")), stageCall);
    assert.ok(stageCall.includes(path.join(dir, "changes", "b-second.md")), stageCall);
    assert.ok(!stageCall.includes(path.join(dir, "changes", "README.md")), "README must not be staged as consumed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion fails closed on an already-stamped tree with pending fragments (no duplicate heading)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    // Simulate a prior bump that already stamped the target version (no
    // ## Unreleased, a populated ## <version> section), then a new fragment.
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      `# Changelog\n\n## ${PRERELEASE}\n\n- Already released.\n\n## 1.0.0-pre.0 - 2026-01-01\n\n- Prior.\n`,
    );
    mkdirSync(path.join(dir, "changes"));
    writeFileSync(path.join(dir, "changes", "late.md"), "- A note added after the stamp (#3)\n");
    assert.throws(
      () => bumpVersion({ repoRoot: dir, version: PRERELEASE, stage: false, run: () => {} }),
      /already has a "## .*" section/,
    );
    // Failing closed before any mutation: the late fragment is untouched.
    assert.equal(existsSync(path.join(dir, "changes", "late.md")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion folds pending fragments into an existing stable section after its earlier entries", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      "# Changelog\n\n## 1.0.2\n\n### Added\n\n- Early add.\n\n### Fixed\n\n- Early fix.\n- Shared fix (#2)\n\n## 1.0.0 - 2026-01-01\n\n- Prior.\n",
    );
    mkdirSync(path.join(dir, "changes"));
    writeFileSync(path.join(dir, "changes", "late.md"), "### Fixed\n\n- Late fix (#1)\n- Shared fix (#2)\n");
    const { run } = makeRegenRunner(dir, "1.0.2");
    const result = bumpVersion({ repoRoot: dir, version: "1.0.2", stage: false, run });
    assert.ok(result.surfaces.every((s) => s.ok));
    const changelog = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
    assert.equal(changelog.match(/^## 1\.0\.2\b/gm).length, 1);
    assert.equal(changelog.match(/Shared fix/g).length, 1);
    assert.equal(existsSync(path.join(dir, "changes", "late.md")), false);
    const section = extractChangelogSection(changelog, "1.0.2");
    assert.match(section, /### Added\n\n- Early add\.\n\n### Fixed\n\n- Early fix\.\n- Shared fix \(#2\)\n- Late fix \(#1\)/);
    assert.match(changelog, /## 1\.0\.0 - 2026-01-01/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion fails closed when both a live Unreleased and an existing target section are present (partial-bump duplicate guard)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    // A partial bump left a populated ## Unreleased AND an existing ## <version>
    // section. Stamping would rename Unreleased to a duplicate ## <version>.
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      `# Changelog\n\n## Unreleased\n\n- New note.\n\n## ${PRERELEASE}\n\n- Already released.\n\n## 1.0.0-pre.0 - 2026-01-01\n\n- Prior.\n`,
    );
    assert.throws(
      () => bumpVersion({ repoRoot: dir, version: PRERELEASE, stage: false, run: () => {} }),
      /already has a "## .*" section/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion fails closed when a stable target section, a live Unreleased and fragments coexist", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      "# Changelog\n\n## Unreleased\n\n- Hand note.\n\n## 1.0.2\n\n- Early.\n\n## 1.0.0 - 2026-01-01\n\n- Prior.\n",
    );
    mkdirSync(path.join(dir, "changes"));
    writeFileSync(path.join(dir, "changes", "late.md"), "### Fixed\n\n- Late fix (#1)\n");
    assert.throws(
      () => bumpVersion({ repoRoot: dir, version: "1.0.2", stage: false, run: () => {} }),
      /already has a "## .*" section/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion fails closed on an existing but EMPTY target heading with pending notes (presence, not content)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    // An existing but content-less "## <version>" heading plus a live Unreleased:
    // detected by heading presence, so stamping cannot silently duplicate it.
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      `# Changelog\n\n## Unreleased\n\n- New note.\n\n## ${PRERELEASE}\n\n## 1.0.0-pre.0 - 2026-01-01\n\n- Prior.\n`,
    );
    assert.throws(
      () => bumpVersion({ repoRoot: dir, version: PRERELEASE, stage: false, run: () => {} }),
      /already has a "## .*" section/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion fails closed when a surface still drifts after regen", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    // Runner regenerates the lockfile but NOT the .claude tree — a residual drift.
    const { run } = makeRegenRunner(dir, PRERELEASE, { regenPlugin: false });
    assert.throws(() => bumpVersion({ repoRoot: dir, version: PRERELEASE, run }), /residual drift/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The real fail-closed lockstep guard the bump runs, driven directly (node:-pure,
// no node_modules needed): exit 0 in lockstep, non-zero on a stale bun.lock field.
const ASSERT_CLI = path.join(REPO_ROOT, "scripts/release/assert-core-dependency-version.mts");

test("the real lockstep guard accepts a prerelease-token bump and fails closed on residual drift", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    writeManifestSurfaces(dir, PRERELEASE);
    writeFileSync(path.join(dir, "bun.lock"), lockfile(PRERELEASE));

    const pass = spawnSync(
      "node",
      [ASSERT_CLI, "--release-version", PRERELEASE, "--manifest", path.join(dir, "package.json"), "--lockfile", path.join(dir, "bun.lock")],
      { encoding: "utf8" },
    );
    assert.equal(pass.status, 0, `guard should pass in lockstep: ${pass.stderr || pass.stdout}`);

    // Drift the bun.lock workspace entry back and confirm the guard fails closed.
    writeFileSync(
      path.join(dir, "bun.lock"),
      `{\n  "workspaces": {\n    "": { "dependencies": { "${CORE_DEP}": "^${PRERELEASE}" } },\n    "packages/core": { "name": "${CORE_DEP}", "version": "1.0.0-pre.0" }\n  }\n}\n`,
    );
    const fail = spawnSync(
      "node",
      [ASSERT_CLI, "--release-version", PRERELEASE, "--manifest", path.join(dir, "package.json"), "--lockfile", path.join(dir, "bun.lock")],
      { encoding: "utf8" },
    );
    assert.equal(fail.status, 1, "guard must fail closed on a stale bun.lock workspace version");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stampChangelog rewrites the Unreleased heading to the version and extract-changelog-section then finds it", () => {
  const changelog = "# Changelog\n\n## Unreleased\n\n### Added\n\n- New thing.\n\n## 1.0.0 - 2026-01-01\n\n- Old.\n";
  const { changelog: stamped, changed } = stampChangelog(changelog, PRERELEASE);
  assert.equal(changed, true);
  assert.ok(!/^##\s+Unreleased\b/im.test(stamped), "Unreleased heading must be gone");
  assert.match(stamped, new RegExp(`^## ${PRERELEASE.replace(/[.]/g, "\\.")}$`, "m"));
  // Entries are left intact and the section is extractable end-to-end.
  assert.equal(extractChangelogSection(stamped, PRERELEASE), "### Added\n\n- New thing.");
});

test("stampChangelog fails closed when there is no Unreleased content to stamp", () => {
  // Missing Unreleased section entirely, version not yet stamped.
  assert.throws(
    () => stampChangelog("# Changelog\n\n## 1.0.0 - 2026-01-01\n\n- Old.\n", PRERELEASE),
    /no "## Unreleased" section to stamp/,
  );
  // Present-but-empty Unreleased section.
  assert.throws(
    () => stampChangelog("# Changelog\n\n## Unreleased\n\n## 1.0.0 - 2026-01-01\n\n- Old.\n", PRERELEASE),
    /"## Unreleased" section is empty/,
  );
});

test("stampChangelog is an idempotent no-op on an already-stamped changelog", () => {
  const stamped = `# Changelog\n\n## ${PRERELEASE}\n\n### Added\n\n- New thing.\n\n## 1.0.0 - 2026-01-01\n\n- Old.\n`;
  const result = stampChangelog(stamped, PRERELEASE);
  assert.equal(result.changed, false);
  assert.equal(result.changelog, stamped);
});

// --silent contract for the shared spawn path: a cheap real child (`sh`) proves
// the quiet-on-success / replay-on-failure behavior spawnSync stdio mocking
// can't (it would just assert the mock was called correctly, not the real
// stdio wiring).
function spyStreams() {
  const stdoutChunks = [];
  const stderrChunks = [];
  const originalStdoutWrite = process.stdout.write;
  const originalStderrWrite = process.stderr.write;
  process.stdout.write = (chunk, ...rest) => {
    stdoutChunks.push(chunk);
    return true;
  };
  process.stderr.write = (chunk, ...rest) => {
    stderrChunks.push(chunk);
    return true;
  };
  return {
    stdoutChunks,
    stderrChunks,
    restore() {
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
    },
  };
}

test("run(..., silent=true) suppresses a successful child's stdout and stderr entirely", () => {
  // A JS-level spy on process.stdout/stderr.write can't see this: a child
  // spawned with fd-inherit stdio (the original bug, `["ignore", 2, 2]`)
  // writes straight to the parent's OS file descriptors, bypassing those
  // wrappers. Spawn a real worker subprocess instead and assert on the
  // fd-level buffers `spawnSync` captures for it — those DO catch a
  // fd-inherit leak.
  const dir = mkdtempSync(path.join(tmpdir(), "bump-version-run-"));
  const bumpVersionUrl = new URL("../../scripts/release/bump-version.mts", import.meta.url).href;
  const workerPath = path.join(dir, "worker.mjs");
  writeFileSync(
    workerPath,
    `import { run } from ${JSON.stringify(bumpVersionUrl)};\nrun("sh", ["-c", "echo out; echo err 1>&2"], process.cwd(), true);\n`,
  );
  try {
    const res = spawnSync(process.execPath, [workerPath], { encoding: "utf8" });
    assert.equal(res.status, 0, `worker should exit 0: ${res.stderr}`);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run(..., silent=true) replays a failing child's diagnostics to stderr and still throws", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bump-version-run-"));
  const spy = spyStreams();
  try {
    assert.throws(() => run("sh", ["-c", "echo boom 1>&2; exit 3"], dir, true), /exited 3/);
    assert.match(spy.stderrChunks.join(""), /boom/);
    assert.equal(spy.stdoutChunks.join(""), "");
  } finally {
    spy.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run(..., silent=true) does not reclassify a >1MB successful child as a failure", () => {
  // Capture (silent) is subject to spawnSync's maxBuffer, which fd-inherit
  // (default) never imposes; maxBuffer: Infinity keeps a large-output success a
  // success. ~1.1MB exceeds Node's default 1MB ceiling.
  const dir = mkdtempSync(path.join(tmpdir(), "bump-version-run-"));
  const spy = spyStreams();
  try {
    assert.doesNotThrow(() => run("sh", ["-c", "head -c 1100000 /dev/zero | tr '\\0' a"], dir, true));
    assert.equal(spy.stdoutChunks.join(""), "");
    assert.equal(spy.stderrChunks.join(""), "");
  } finally {
    spy.restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion threads silent to every injected runChild call", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const { run: recordingRun, calls, silents } = makeRegenRunner(dir, PRERELEASE);
    const result = bumpVersion({ repoRoot: dir, version: PRERELEASE, silent: true, run: recordingRun });

    assert.ok(result.ok);
    assert.ok(calls.length > 0);
    assert.ok(silents.every((s) => s === true), `expected every call silent, got ${JSON.stringify(silents)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bumpVersion leaves silent falsy on injected runChild calls by default (routing preserved)", () => {
  const dir = makeFixture("1.0.0-pre.0");
  try {
    const { run: recordingRun, calls, silents } = makeRegenRunner(dir, PRERELEASE);
    const result = bumpVersion({ repoRoot: dir, version: PRERELEASE, run: recordingRun });

    assert.ok(result.ok);
    assert.ok(calls.length > 0);
    assert.ok(silents.every((s) => !s), `expected every call non-silent, got ${JSON.stringify(silents)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Stable-cut prerelease fold (#2804).
const STABLE = "2.0.0";
function foldFixture(changelog, fragments = {}) {
  const dir = makeFixture("1.9.0");
  writeFileSync(path.join(dir, "CHANGELOG.md"), changelog);
  mkdirSync(path.join(dir, "changes"));
  for (const [name, body] of Object.entries(fragments)) writeFileSync(path.join(dir, "changes", `${name}.md`), body);
  return dir;
}
function snapshot(dir) {
  return ["CHANGELOG.md", "package.json", "changes/frag-a.md"].map((f) => (existsSync(path.join(dir, f)) ? readFileSync(path.join(dir, f), "utf8") : null));
}

test("a stable bump folds prerelease sections and fragments into one deduplicated section", () => {
  const dir = foldFixture(
    "# Changelog\n\n## Unreleased\n\n### Added\n\n- Existing (#1)\n\n## v2.0.0-pre.2\n\n### Fixed\n\n- Fix two (#4)\n- Shared (#5)\n\n## 2.0.0-pre.1 - 2026-01-01\n\n- Bare change (#6)\n\n### Added\n\n- Shared (#5)\n\n## 2.0.0-rc.0\n\n### Added\n\n- Added rc (#7)\n\n## 1.9.0 - 2025-12-01\n\n- Prior release.\n",
    { "frag-a": "### Added\n\n- Frag added (#2)\n", "frag-b": "- Frag changed (#3)\n" },
  );
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    const changelog = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
    assert.equal(
      changelog,
      "# Changelog\n\n## 2.0.0\n\n### Added\n\n- Existing (#1)\n- Frag added (#2)\n- Added rc (#7)\n\n### Changed\n\n- Frag changed (#3)\n- Bare change (#6)\n\n### Fixed\n\n- Fix two (#4)\n- Shared (#5)\n\n## 1.9.0 - 2025-12-01\n\n- Prior release.\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stable bump deduplicates Unreleased against fragments when no prerelease section exists", () => {
  const dir = foldFixture("# Changelog\n\n## Unreleased\n\n### Added\n\n- Shared (#1)\n\n## 1.9.0\n\n- Prior.\n", { "frag-a": "### Added\n\n- Shared (#1)\n" });
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    const section = extractChangelogSection(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), STABLE);
    assert.equal(section.match(/Shared \(#1\)/g).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repeated entry keeps its first document-order section within one prerelease body", () => {
  const dir = foldFixture("# Changelog\n\n## 2.0.0-pre.1\n\n### Fixed\n\n- Shared (#5)\n\n### Added\n\n- Shared (#5)\n\n## 1.9.0\n\n- Prior.\n");
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    const section = extractChangelogSection(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), STABLE);
    assert.match(section, /### Fixed\n\n- Shared \(#5\)/);
    assert.doesNotMatch(section, /### Added/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stable bump with only prerelease sections succeeds and a re-run is a no-op", () => {
  const dir = foldFixture("# Changelog\n\n## 2.0.0-pre.2\n\n- Two (#2)\n\n## 2.0.0-pre.1\n\n- One (#1)\n\n## 1.9.0\n\n- Prior.\n");
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    const changelog = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
    const section = extractChangelogSection(changelog, STABLE);
    assert.match(section, /Two \(#2\)/);
    assert.match(section, /One \(#1\)/);
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    assert.equal(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), changelog);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fold files entries before any subheading under Changed through the shared grouping", () => {
  const dir = foldFixture("# Changelog\n\n## 2.0.0-pre.1\n\n- Bare (#1)\n\n### Added\n\n- New (#2)\n\n## 1.9.0\n\n- Prior.\n");
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    const section = extractChangelogSection(readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"), STABLE);
    assert.match(section, /### Added\n\n- New \(#2\)\n\n### Changed\n\n- Bare \(#1\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stable bump with no fragments and no prerelease sections stamps a free-form Unreleased body verbatim", () => {
  const dir = foldFixture("# Changelog\n\n## Unreleased\n\nProse line.\n\n### Security\n\n- Patched (#1)\n\n## 1.9.0\n\n- Prior.\n");
  try {
    bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run });
    assert.equal(
      readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"),
      "# Changelog\n\n## 2.0.0\n\nProse line.\n\n### Security\n\n- Patched (#1)\n\n## 1.9.0\n\n- Prior.\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a prerelease bump folds nothing", () => {
  const changelog = "# Changelog\n\n## Unreleased\n\n- New (#2)\n\n## 2.0.0-pre.1\n\n- One (#1)\n";
  const dir = foldFixture(changelog);
  try {
    bumpVersion({ repoRoot: dir, version: "2.0.0-pre.2", stage: false, run: makeRegenRunner(dir, "2.0.0-pre.2").run });
    assert.equal(
      readFileSync(path.join(dir, "CHANGELOG.md"), "utf8"),
      "# Changelog\n\n## 2.0.0-pre.2\n\n- New (#2)\n\n## 2.0.0-pre.1\n\n- One (#1)\n",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the fold fails closed and changes no file on a malformed prerelease section or an existing target heading", () => {
  const cases = [
    ["# Changelog\n\n## 2.0.0-pre.1\n\n### Removed\n\n- Gone (#1)\n", /2\.0\.0-pre\.1.*### Removed/s],
    ["# Changelog\n\n## 2.0.0-pre.1\n\nSome prose.\n", /2\.0\.0-pre\.1.*Some prose/s],
    ["# Changelog\n\n## 2.0.0\n\n- Done (#2)\n\n## 2.0.0-pre.1\n\n- One (#1)\n", /prerelease section\(s\) to fold/, {}],
    ["# Changelog\n\n## 2.0.0\n\n- Done (#2)\n\n## 2.0.0-pre.1\n\n- One (#1)\n", /already has a "## 2\.0\.0" section/],
  ];
  for (const [changelog, expected, fragments = { "frag-a": "- Frag (#3)\n" }] of cases) {
    const dir = foldFixture(changelog, fragments);
    try {
      const before = snapshot(dir);
      assert.throws(() => bumpVersion({ repoRoot: dir, version: STABLE, stage: false, run: makeRegenRunner(dir, STABLE).run }), expected);
      assert.deepEqual(snapshot(dir), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("bump-version CLI: a missing version exits 2 with the usage line, and a wrong --jq exits 2 before the bump", () => {
  const script = fileURLToPath(new URL("../../scripts/release/bump-version.mts", import.meta.url));
  const none = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /Usage: node scripts\/release\/bump-version\.mts/);
  // An empty root: a run that reaches the bump exits 1 on the missing CHANGELOG.
  const root = mkdtempSync(path.join(tmpdir(), "bump-jq-"));
  try {
    const res = spawnSync(process.execPath, [script, "1.2.3", "--repo-root", root, "--jq", "not a filter"], { encoding: "utf8" });
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /--jq/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
