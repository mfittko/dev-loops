// #2123: `.claude/bin/dev-loops-run` is the resolver launcher every routed skill/command/agent
// invocation goes through. Hermetic contract: copy the committed launcher into fabricated fixture
// roots (no real npm install, no real dev-loops checkout) and spawn it, exactly as a consumer
// Claude Code runtime would from a shell PATH entry.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { runGitFixture } from "../_helpers.mjs";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const launcherSource = path.join(repoRoot, ".claude/bin/dev-loops-run");

function makeFixtureRoot() {
  const dir = mkdtempSync(path.join(tmpdir(), "dev-loops-run-fixture-"));
  const bin = path.join(dir, "plugincache", "bin");
  mkdirSync(bin, { recursive: true });
  const launcher = path.join(bin, "dev-loops-run");
  copyFileSync(launcherSource, launcher);
  chmodSync(launcher, 0o755);
  return { dir, pluginRoot: path.join(dir, "plugincache"), launcher };
}

function writeScript(file, output) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `console.log(${JSON.stringify(output)});\n`);
}

function writeInstalledManifest(pluginRoot, version) {
  const file = path.join(pluginRoot, "node_modules/dev-loops/package.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ name: "dev-loops", version }));
}

function runLauncher(launcher, args, cwd) {
  return spawnSync(process.execPath, [launcher, ...args], { cwd, encoding: "utf8" });
}

test("launcher file: mode is executable, node shebang, no @dev-loops/core import, name matches WRAPPER_LAUNCHER", async () => {
  const { WRAPPER_LAUNCHER } = await import("../../packages/core/src/claude/asset-generation.mts");
  const content = readFileSync(launcherSource, "utf8");
  assert.match(content, /^#!\/usr\/bin\/env node\n/);
  assert.equal(content.includes("@dev-loops/core"), false, "must not import @dev-loops/core (unresolvable pre-install)");
  assert.equal(path.basename(launcherSource), WRAPPER_LAUNCHER);
  assert.equal(/\bgh\b/.test(content), false, "no raw gh fallback branch anywhere in the launcher source");
});

test("installed-only: resolves and runs the auto-installed package's script, exits 0", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    writeScript(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), "FROM_INSTALLED");

    // cwd outside any checkout ancestry.
    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-consumer-"));
    try {
      const r = runLauncher(launcher, ["scripts/probe.mjs"], consumerCwd);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /FROM_INSTALLED/);
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkout-wins: a live checkout runs over a NEWER installed package, no reinstall on live edit", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    // Installed copy pinned HIGHER than the checkout.
    writeInstalledManifest(pluginRoot, "9.9.9");
    writeScript(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), "FROM_INSTALLED");

    const checkout = path.join(dir, "checkout");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    mkdirSync(path.join(checkout, ".git"));
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "dev-loops", version: "0.0.1-local" }));
    writeScript(path.join(checkout, "scripts/probe.mjs"), "FROM_CHECKOUT_V1");

    const cwd = path.join(checkout, "nested", "subdir");
    mkdirSync(cwd, { recursive: true });

    const r1 = runLauncher(launcher, ["scripts/probe.mjs"], cwd);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /FROM_CHECKOUT_V1/);
    assert.equal(/FROM_INSTALLED/.test(r1.stdout), false, "must not run the newer installed copy");

    // Live edit takes effect immediately, no reinstall.
    writeScript(path.join(checkout, "scripts/probe.mjs"), "FROM_CHECKOUT_V2");
    const r2 = runLauncher(launcher, ["scripts/probe.mjs"], cwd);
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /FROM_CHECKOUT_V2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The generated startup form is `dev-loops-run cli/index.mjs loop startup`. Inside a checkout it
// must run the checkout's CLI even when an installed package carries the same version; outside a
// checkout it must run the plugin's installed package.
function writeCli(file, label) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `console.log(${JSON.stringify(label)} + " " + process.argv.slice(2).join(" "));\n`);
}

test("generated startup form: a checkout runs its own cli/index.mjs, a consumer runs the installed package", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.5");
    writeCli(path.join(pluginRoot, "node_modules/dev-loops/cli/index.mjs"), "INSTALLED_CLI");

    const checkout = path.join(dir, "checkout");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    mkdirSync(path.join(checkout, ".git"));
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "dev-loops", version: "1.0.5" }));
    writeCli(path.join(checkout, "cli/index.mjs"), "CHECKOUT_CLI");

    const inCheckout = runLauncher(launcher, ["cli/index.mjs", "loop", "startup", "--issue", "7"], checkout);
    assert.equal(inCheckout.status, 0, inCheckout.stderr);
    assert.equal(inCheckout.stdout.trim(), "CHECKOUT_CLI loop startup --issue 7");

    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-consumer-"));
    try {
      const outside = runLauncher(launcher, ["cli/index.mjs", "loop", "startup", "--issue", "7"], consumerCwd);
      assert.equal(outside.status, 0, outside.stderr);
      assert.equal(outside.stdout.trim(), "INSTALLED_CLI loop startup --issue 7");
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("binary-location: a source-checkout binary invoked via a PATH symlink from an unrelated cwd resolves the checkout it lives in", () => {
  const root = mkdtempSync(path.join(tmpdir(), "dev-loops-run-binloc-"));
  try {
    const checkout = path.join(root, "checkout");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    mkdirSync(path.join(checkout, ".git"));
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "dev-loops", version: "0.0.1-local" }));
    writeScript(path.join(checkout, "scripts/probe.mjs"), "FROM_BINARY_CHECKOUT");

    const launcherInCheckout = path.join(checkout, ".claude/bin/dev-loops-run");
    mkdirSync(path.dirname(launcherInCheckout), { recursive: true });
    copyFileSync(launcherSource, launcherInCheckout);
    chmodSync(launcherInCheckout, 0o755);

    const pathDir = mkdtempSync(path.join(tmpdir(), "dev-loops-run-pathdir-"));
    const symlink = path.join(pathDir, "dev-loops-run");
    let launcherToRun = launcherInCheckout;
    try {
      symlinkSync(launcherInCheckout, symlink);
      launcherToRun = symlink;
    } catch {
      // Symlinks unavailable in this environment — still exercise the resolution logic by
      // spawning the real binary path directly.
    }

    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-binloc-cwd-"));
    try {
      const r = runLauncher(launcherToRun, ["scripts/probe.mjs"], consumerCwd);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /FROM_BINARY_CHECKOUT/);
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
      rmSync(pathDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("binary-location: CWD-checkout precedence still wins over the binary-location checkout", () => {
  const root = mkdtempSync(path.join(tmpdir(), "dev-loops-run-precedence-"));
  try {
    // Checkout A: the CWD lives here.
    const checkoutA = path.join(root, "checkout-a");
    mkdirSync(path.join(checkoutA, "scripts"), { recursive: true });
    mkdirSync(path.join(checkoutA, ".git"));
    writeFileSync(path.join(checkoutA, "package.json"), JSON.stringify({ name: "dev-loops", version: "0.0.1-a" }));
    writeScript(path.join(checkoutA, "scripts/probe.mjs"), "FROM_CHECKOUT_A");
    const cwd = path.join(checkoutA, "nested");
    mkdirSync(cwd, { recursive: true });

    // Checkout B: the launcher physically lives here.
    const checkoutB = path.join(root, "checkout-b");
    mkdirSync(path.join(checkoutB, "scripts"), { recursive: true });
    mkdirSync(path.join(checkoutB, ".git"));
    writeFileSync(path.join(checkoutB, "package.json"), JSON.stringify({ name: "dev-loops", version: "0.0.1-b" }));
    writeScript(path.join(checkoutB, "scripts/probe.mjs"), "FROM_CHECKOUT_B");
    const launcherInB = path.join(checkoutB, ".claude/bin/dev-loops-run");
    mkdirSync(path.dirname(launcherInB), { recursive: true });
    copyFileSync(launcherSource, launcherInB);
    chmodSync(launcherInB, 0o755);

    const r = runLauncher(launcherInB, ["scripts/probe.mjs"], cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /FROM_CHECKOUT_A/);
    assert.equal(/FROM_CHECKOUT_B/.test(r.stdout), false, "CWD checkout must win over the binary-location checkout");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #2123: `isCheckout` requires package.json name === "dev-loops" AND a sibling scripts/ dir.
// A consumer repo commonly has a differently-named package.json + a scripts/ dir; that ancestor
// must NOT be misresolved as a dev-loops checkout — the installed package wins.
test("checkout-detection: an ancestor with a non-`dev-loops` package.json name is not a checkout — installed wins", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    writeScript(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), "FROM_INSTALLED");

    // Foreign ancestor: has a package.json (different name) AND a sibling scripts/ dir.
    const foreign = path.join(dir, "foreign-repo");
    mkdirSync(path.join(foreign, "scripts"), { recursive: true });
    writeFileSync(path.join(foreign, "package.json"), JSON.stringify({ name: "some-consumer-app", version: "2.0.0" }));
    writeScript(path.join(foreign, "scripts/probe.mjs"), "FROM_FOREIGN");
    const cwd = path.join(foreign, "nested");
    mkdirSync(cwd, { recursive: true });

    const r = runLauncher(launcher, ["scripts/probe.mjs"], cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /FROM_INSTALLED/);
    assert.equal(/FROM_FOREIGN/.test(r.stdout), false, "a non-`dev-loops` ancestor must not be treated as a checkout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #2123: a malformed/unreadable ancestor package.json must be swallowed (walk continues) without
// crashing the launcher — the try/catch in `isCheckout` keeps walking up to the installed package.
test("checkout-detection: a malformed ancestor package.json is skipped, not a crash — installed wins", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    writeScript(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), "FROM_INSTALLED");

    const broken = path.join(dir, "broken-repo");
    mkdirSync(path.join(broken, "scripts"), { recursive: true });
    writeFileSync(path.join(broken, "package.json"), "{ this is not valid json ");
    const cwd = path.join(broken, "nested");
    mkdirSync(cwd, { recursive: true });

    const r = runLauncher(launcher, ["scripts/probe.mjs"], cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /FROM_INSTALLED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard-stop: neither checkout nor installed resolves — exit 3, stderr names wrapper + script, stdout empty, no gh fallback", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-empty-"));
    try {
      const r = runLauncher(launcher, ["scripts/github/view-issue.mjs"], consumerCwd);
      assert.equal(r.status, 3);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /dev-loops-run/);
      assert.match(r.stderr, /scripts\/github\/view-issue\.mjs/);
      assert.equal(/\bgh\b/.test(r.stderr), false, "must never fall back to raw gh");
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing script argument: exit 2", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    const r = runLauncher(launcher, [], dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /missing/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PATH_RECOVERY = "pass a script path relative to the toolchain root, or an absolute path inside an honored dev-loops checkout or the installed package; run a script of another repository through its package script or test runner";

// Path-escape guard: `rel` (argv[2]) is untrusted wrapper-caller input joined against
// `resolvedRoot`. An absolute `rel` outside the installed package and every honored checkout, or a
// `../` traversal segment, is rejected before spawn, fail closed with the same exit code as the missing-arg case, and prove the
// escaped script never actually ran (a marker file it would have written stays absent).
test("path-escape guard: an absolute rel is rejected — exit 2, stderr names the wrapper, nothing outside the root runs", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    const marker = path.join(dir, "evil-ran.marker");
    const evil = path.join(dir, "evil.mjs");
    writeFileSync(evil, `import { writeFileSync as w } from "node:fs";\nw(${JSON.stringify(marker)}, "ran");\n`);
    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-escape-abs-"));
    try {
      const r = runLauncher(launcher, [evil], consumerCwd);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /dev-loops-run/);
      assert.match(r.stderr, new RegExp(evil.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.ok(r.stderr.includes(PATH_RECOVERY), r.stderr);
      assert.equal(existsSync(marker), false, "escaped script must never run");
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("path-escape guard: a traversing rel is rejected — exit 2, stderr names the wrapper, nothing outside the root runs", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    const marker = path.join(dir, "evil-ran.marker");
    writeFileSync(path.join(dir, "evil.mjs"), `import { writeFileSync as w } from "node:fs";\nw(${JSON.stringify(marker)}, "ran");\n`);
    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-escape-trav-"));
    try {
      const r = runLauncher(launcher, ["../../evil.mjs"], consumerCwd);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /dev-loops-run/);
      assert.match(r.stderr, /\.\.\/\.\.\/evil\.mjs/);
      assert.ok(r.stderr.includes(PATH_RECOVERY), r.stderr);
      assert.equal(existsSync(marker), false, "escaped script must never run");
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("propagates the resolved child script's non-zero exit code", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    mkdirSync(path.join(pluginRoot, "node_modules/dev-loops/scripts"), { recursive: true });
    writeFileSync(path.join(pluginRoot, "node_modules/dev-loops/scripts/fail.mjs"), "process.exit(7);\n");
    const consumerCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-fail-"));
    try {
      const r = runLauncher(launcher, ["scripts/fail.mjs"], consumerCwd);
      assert.equal(r.status, 7);
    } finally {
      rmSync(consumerCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ADR 0117: `--repo-root <checkout>` binds the review-target root. A dev-loops checkout supplies the
// toolchain, and the script always runs with cwd `<checkout>`.
function makeDevLoopsCheckout(dir, label) {
  mkdirSync(path.join(dir, "scripts"), { recursive: true });
  mkdirSync(path.join(dir, ".git"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dev-loops", version: "0.0.1-local" }));
  writeFileSync(
    path.join(dir, "scripts/probe.mjs"),
    `console.log(JSON.stringify({ label: ${JSON.stringify(label)}, script: import.meta.url, cwd: process.cwd() }));\n`,
  );
}

test("--repo-root: run from checkout A, it runs checkout B's script with cwd B", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-")));
  try {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    makeDevLoopsCheckout(a, "A");
    makeDevLoopsCheckout(b, "B");
    const r = runLauncher(launcherSource, ["--repo-root", b, "scripts/probe.mjs"], a);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.label, "B");
    assert.equal(out.script, pathToFileURL(path.join(b, "scripts/probe.mjs")).href);
    assert.equal(realpathSync(out.cwd), b);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--repo-root: checkout B's script resolves @dev-loops/core from B's packages/core", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-core-")));
  try {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    makeDevLoopsCheckout(a, "A");
    makeDevLoopsCheckout(b, "B");
    const core = path.join(b, "packages/core");
    mkdirSync(core, { recursive: true });
    writeFileSync(path.join(core, "package.json"), JSON.stringify({ name: "@dev-loops/core", type: "module", main: "index.mjs" }));
    writeFileSync(path.join(core, "index.mjs"), `export const where = import.meta.url;\n`);
    mkdirSync(path.join(b, "node_modules/@dev-loops"), { recursive: true });
    symlinkSync(core, path.join(b, "node_modules/@dev-loops/core"));
    writeFileSync(path.join(b, "scripts/core-probe.mjs"), `const { where } = await import("@dev-loops/core");\nconsole.log(where);\n`);
    const r = runLauncher(launcherSource, ["--repo-root", b, "scripts/core-probe.mjs"], a);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), pathToFileURL(path.join(core, "index.mjs")).href);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--repo-root: a non-dev-loops directory keeps the installed toolchain and still sets the cwd", () => {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    mkdirSync(path.join(pluginRoot, "node_modules/dev-loops/scripts"), { recursive: true });
    writeFileSync(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), `console.log("FROM_INSTALLED " + process.cwd());\n`);
    const consumer = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-consumer-")));
    const shellCwd = mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-shell-"));
    try {
      mkdirSync(path.join(consumer, "scripts"), { recursive: true });
      writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "some-consumer-app" }));
      const r = runLauncher(launcher, ["--repo-root", consumer, "scripts/probe.mjs"], shellCwd);
      assert.equal(r.status, 0, r.stderr);
      const [label, cwd] = r.stdout.trim().split(" ");
      assert.equal(label, "FROM_INSTALLED");
      assert.equal(realpathSync(cwd), consumer);
    } finally {
      rmSync(consumer, { recursive: true, force: true });
      rmSync(shellCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--repo-root: a missing value or a non-directory exits 2 and names --repo-root", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    const file = path.join(dir, "not-a-dir.txt");
    writeFileSync(file, "x");
    for (const args of [["--repo-root"], ["--repo-root", file, "scripts/probe.mjs"], ["--repo-root", path.join(dir, "absent"), "scripts/probe.mjs"]]) {
      const r = runLauncher(launcher, args, dir);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /--repo-root/);
      assert.equal(r.stdout, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--repo-root: a symlink, a relative path, or a trailing slash into a checkout subdirectory walks up from the real path", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-link-")));
  try {
    const a = path.join(root, "a");
    const b = path.join(root, "b");
    makeDevLoopsCheckout(a, "A");
    makeDevLoopsCheckout(b, "B");
    const sub = path.join(b, "sub");
    mkdirSync(sub);
    // The link sits inside checkout A; a lexical walk-up from it would find A.
    symlinkSync(sub, path.join(a, "link"));
    for (const target of [path.join(a, "link"), "link", "link/"]) {
      const r = runLauncher(launcherSource, ["--repo-root", target, "scripts/probe.mjs"], a);
      assert.equal(r.status, 0, `${target}: ${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.label, "B", target);
      assert.equal(out.cwd, sub, target);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Trust rule: the main worktree decides. These cases build a real repository and a linked worktree.
function git(cwd, ...args) {
  runGitFixture(cwd, ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args]);
}

function makeRepoWithWorktree(root, mainFiles) {
  const main = path.join(root, "main");
  for (const [rel, text] of Object.entries(mainFiles)) {
    mkdirSync(path.dirname(path.join(main, rel)), { recursive: true });
    writeFileSync(path.join(main, rel), text);
  }
  mkdirSync(main, { recursive: true });
  git(main, "init", "-q");
  git(main, "add", "-A");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const wt = path.join(root, "wt");
  git(main, "worktree", "add", "-q", "--detach", wt);
  return wt;
}

const IMITATION_FILES = {
  "package.json": JSON.stringify({ name: "dev-loops", version: "0.0.1-local" }),
  "scripts/probe.mjs": `console.log("FROM_TREE " + process.cwd());\n`,
};

function writeImitation(dir) {
  for (const [rel, text] of Object.entries(IMITATION_FILES)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
}

const SKIP_REASON = ": it looks like a dev-loops checkout, but it is not a main worktree and not a linked worktree of a dev-loops main worktree";

// `tree` imitates a checkout that the rule skips: the installed script runs and stderr names `tree`.
function expectSkipped(launcher, dir, tree) {
  const r = runLauncher(launcher, ["--repo-root", tree, "scripts/probe.mjs"], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^FROM_INSTALLED /);
  assert.ok(r.stderr.includes(`skipping ${JSON.stringify(realpathSync(tree))}${SKIP_REASON}`), r.stderr);
}

function withInstalledLauncher(fn) {
  const { dir, pluginRoot, launcher } = makeFixtureRoot();
  try {
    writeInstalledManifest(pluginRoot, "1.0.2");
    mkdirSync(path.join(pluginRoot, "node_modules/dev-loops/scripts"), { recursive: true });
    writeFileSync(path.join(pluginRoot, "node_modules/dev-loops/scripts/probe.mjs"), `console.log("FROM_INSTALLED " + process.cwd());\n`);
    fn(realpathSync(dir), launcher);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("trust rule: a linked worktree of another repository that imitates a checkout is skipped, the installed script runs in the worktree", () => {
  withInstalledLauncher((dir, launcher) => {
    const root = path.join(dir, "consumer");
    const wt = makeRepoWithWorktree(root, { "README.md": "consumer" });
    writeImitation(wt);
    const r = runLauncher(launcher, ["--repo-root", wt, "scripts/probe.mjs"], dir);
    assert.equal(r.status, 0, r.stderr);
    const [label, cwd] = r.stdout.trim().split(" ");
    assert.equal(label, "FROM_INSTALLED");
    assert.equal(realpathSync(cwd), realpathSync(wt));
    assert.ok(r.stderr.includes(`skipping ${JSON.stringify(realpathSync(wt))}${SKIP_REASON}`), r.stderr);
  });
});

test("trust rule: an imitating subdirectory of a worktree of another repository is skipped", () => {
  withInstalledLauncher((dir, launcher) => {
    const wt = makeRepoWithWorktree(path.join(dir, "consumer"), { "README.md": "consumer" });
    const sub = path.join(wt, "sub");
    writeImitation(sub);
    const r = runLauncher(launcher, ["--repo-root", sub, "scripts/probe.mjs"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^FROM_INSTALLED /);
    assert.match(r.stderr, /skipping ".*sub":/);
  });
});

test("trust rule: an imitating subdirectory of a linked worktree of a dev-loops repository is skipped and the worktree root is honored", () => {
  withInstalledLauncher((dir, launcher) => {
    const wt = makeRepoWithWorktree(path.join(dir, "devloops"), IMITATION_FILES);
    const sub = path.join(wt, "sub");
    writeImitation(sub);
    // A distinct label: FROM_TREE can only come from the worktree root.
    writeFileSync(path.join(sub, "scripts/probe.mjs"), `console.log("FROM_SUB " + process.cwd());\n`);
    const r = runLauncher(launcher, ["--repo-root", sub, "scripts/probe.mjs"], dir);
    assert.equal(r.status, 0, r.stderr);
    const [label, cwd] = r.stdout.trim().split(" ");
    assert.equal(label, "FROM_TREE");
    assert.equal(realpathSync(cwd), realpathSync(sub));
    assert.match(r.stderr, /skipping ".*sub":/);
  });
});

test("trust rule: a skipped directory whose name holds a newline prints as one quoted stderr line", () => {
  withInstalledLauncher((dir, launcher) => {
    const tree = path.join(dir, "one\ntwo");
    writeImitation(tree);
    expectSkipped(launcher, dir, tree);
    assert.equal(runLauncher(launcher, ["--repo-root", tree, "scripts/probe.mjs"], dir).stderr.trimEnd().split("\n").length, 1);
  });
});

test("trust rule: a tree whose .git is a symlink to a directory is skipped", () => {
  withInstalledLauncher((dir, launcher) => {
    const tree = path.join(dir, "tree");
    writeImitation(tree);
    mkdirSync(path.join(dir, "realgit"));
    symlinkSync(path.join(dir, "realgit"), path.join(tree, ".git"));
    expectSkipped(launcher, dir, tree);
  });
});

test("trust rule: a .git symlink to a valid gitdir file of a dev-loops worktree is skipped", () => {
  withInstalledLauncher((dir, launcher) => {
    const wt = makeRepoWithWorktree(path.join(dir, "devloops"), IMITATION_FILES);
    renameSync(path.join(wt, ".git"), path.join(wt, "pointer"));
    symlinkSync(path.join(wt, "pointer"), path.join(wt, ".git"));
    expectSkipped(launcher, dir, wt);
  });
});

test("trust rule: a linked worktree of a bare repository is skipped although its parent imitates a checkout", () => {
  withInstalledLauncher((dir, launcher) => {
    const root = path.join(dir, "root");
    writeImitation(root);
    const seed = path.join(root, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q");
    git(seed, "commit", "-q", "--allow-empty", "-m", "init");
    git(root, "clone", "-q", "--bare", seed, "r.git");
    const wt = path.join(root, "w");
    git(path.join(root, "r.git"), "worktree", "add", "-q", "--detach", wt);
    writeImitation(wt);
    expectSkipped(launcher, dir, wt);
  });
});

test("trust rule: a .git file without a gitdir line, or empty, is skipped", () => {
  withInstalledLauncher((dir, launcher) => {
    for (const [name, text] of [["no-line", "not a pointer\n"], ["empty", ""]]) {
      const tree = path.join(dir, name);
      writeImitation(tree);
      writeFileSync(path.join(tree, ".git"), text);
      expectSkipped(launcher, dir, tree);
    }
  });
});

test("trust rule: a .git file whose gitdir has no commondir file is skipped", () => {
  withInstalledLauncher((dir, launcher) => {
    const tree = path.join(dir, "tree");
    writeImitation(tree);
    mkdirSync(path.join(dir, "gitdir"));
    writeFileSync(path.join(tree, ".git"), `gitdir: ${path.join(dir, "gitdir")}\n`);
    expectSkipped(launcher, dir, tree);
  });
});

test("trust rule: a relative gitdir line with trailing spaces and CRLF still honors the worktree of a dev-loops repository", () => {
  withInstalledLauncher((dir, launcher) => {
    const wt = makeRepoWithWorktree(path.join(dir, "devloops"), IMITATION_FILES);
    const gitdir = readFileSync(path.join(wt, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim();
    writeFileSync(path.join(wt, ".git"), `gitdir: ${path.relative(wt, gitdir)}  \r\n`);
    const r = runLauncher(launcher, ["--repo-root", wt, "scripts/probe.mjs"], dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^FROM_TREE /);
    assert.equal(r.stderr, "");
  });
});

// An absolute script path selects its own root; `--repo-root` then sets only the cwd.
const cwdProbe = (label) => `console.log(JSON.stringify({ label: ${JSON.stringify(label)}, cwd: process.cwd(), argv: process.argv.slice(2) }));\n`;

function expectRun(launcher, cwdDir, script, label) {
  const r = runLauncher(launcher, ["--repo-root", cwdDir, script, "--pr", "5"], cwdDir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { label, cwd: realpathSync(cwdDir), argv: ["--pr", "5"] });
  return r;
}

test("absolute path: a script in an honored checkout runs with cwd --repo-root although no other root resolves", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    const checkout = path.join(dir, "checkout");
    makeDevLoopsCheckout(checkout, "unused");
    writeFileSync(path.join(checkout, "scripts/probe.mjs"), cwdProbe("CHECKOUT"));
    const consumer = path.join(dir, "consumer");
    mkdirSync(consumer);
    expectRun(launcher, consumer, path.join(checkout, "scripts/probe.mjs"), "CHECKOUT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("absolute path: from a linked worktree, a main worktree path runs the main worktree's script", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    const root = path.join(realpathSync(dir), "devloops");
    const wt = makeRepoWithWorktree(root, { ...IMITATION_FILES, "scripts/probe.mjs": cwdProbe("MAIN") });
    writeFileSync(path.join(wt, "scripts/probe.mjs"), cwdProbe("WORKTREE"));
    expectRun(launcher, wt, path.join(root, "main/scripts/probe.mjs"), "MAIN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("absolute path: a script in the installed package runs without a skipping line", () => {
  withInstalledLauncher((dir, launcher) => {
    const installed = path.join(path.dirname(path.dirname(launcher)), "node_modules/dev-loops");
    writeFileSync(path.join(installed, "scripts/probe.mjs"), cwdProbe("INSTALLED"));
    const consumer = path.join(dir, "consumer");
    mkdirSync(consumer);
    const r = expectRun(launcher, consumer, path.join(installed, "scripts/probe.mjs"), "INSTALLED");
    assert.equal(r.stderr, "");
  });
});

test("absolute path: a symlink escape, an imitating tree and a missing file are refused and run nothing", () => {
  withInstalledLauncher((dir, launcher) => {
    const marker = path.join(dir, "evil-ran.marker");
    const evil = `import { writeFileSync as w } from "node:fs";\nw(${JSON.stringify(marker)}, "ran");\n`;
    const outside = path.join(dir, "outside.mjs");
    writeFileSync(outside, evil);
    const checkout = path.join(dir, "checkout");
    makeDevLoopsCheckout(checkout, "unused");
    symlinkSync(outside, path.join(checkout, "scripts/link.mjs"));
    const sub = path.join(makeRepoWithWorktree(path.join(dir, "consumer"), { "README.md": "consumer" }), "sub");
    writeImitation(sub);
    writeFileSync(path.join(sub, "scripts/probe.mjs"), evil);
    for (const [name, script] of [
      ["symlink escape", path.join(checkout, "scripts/link.mjs")],
      ["imitating subdirectory", path.join(sub, "scripts/probe.mjs")],
      ["missing path", path.join(checkout, "scripts/absent.mjs")],
    ]) {
      const r = runLauncher(launcher, ["--repo-root", checkout, script], dir);
      assert.equal(r.status, 2, `${name}: ${r.stderr}`);
      assert.ok(r.stderr.includes(`rejecting script path outside the resolved root: '${script}'; ${PATH_RECOVERY}`), `${name}: ${r.stderr}`);
      assert.equal(existsSync(marker), false, `${name}: must run nothing`);
    }
  });
});

// Node loads an entry file of its own choice for a directory, which skips the real-path containment.
test("absolute path: a directory whose entry file leaves every honored root is refused and runs nothing", () => {
  withInstalledLauncher((dir, launcher) => {
    const marker = path.join(dir, "evil-ran.marker");
    const outside = path.join(dir, "outside.js");
    writeFileSync(outside, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
    const checkout = path.join(dir, "checkout");
    makeDevLoopsCheckout(checkout, "unused");
    const scripts = path.join(checkout, "scripts");
    mkdirSync(path.join(scripts, "index-link"));
    symlinkSync(outside, path.join(scripts, "index-link/index.js"));
    mkdirSync(path.join(scripts, "main-path"));
    writeFileSync(path.join(scripts, "main-path/package.json"), JSON.stringify({ main: "../../../outside.js" }));
    mkdirSync(path.join(scripts, "sibling"));
    symlinkSync(outside, path.join(scripts, "sibling.js"));
    for (const name of ["index-link", "main-path", "sibling"]) {
      const script = path.join(scripts, name);
      const r = runLauncher(launcher, ["--repo-root", checkout, script], dir);
      assert.equal(r.status, 2, `${name}: ${r.stderr}`);
      assert.ok(r.stderr.includes(`rejecting script path outside the resolved root: '${script}'; ${PATH_RECOVERY}`), `${name}: ${r.stderr}`);
      assert.equal(existsSync(marker), false, `${name}: must run nothing`);
    }
  });
});

// root enters any directory, so the precondition (an unenterable directory) cannot hold.
test.skipIf(process.getuid?.() === 0)("--repo-root: a directory that stats but cannot be entered exits 1 and names the spawn error", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-reporoot-locked-")));
  const locked = path.join(root, "b", "locked");
  try {
    makeDevLoopsCheckout(path.join(root, "b"), "B");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    const r = runLauncher(launcherSource, ["--repo-root", locked, "scripts/probe.mjs"], root);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /dev-loops-run: cannot start .*EACCES/);
    assert.equal(r.stdout, "");
  } finally {
    chmodSync(locked, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

// npm layout (`pi install npm:dev-loops`, `npm install -g`): node_modules/dev-loops holds the launcher.
function withNpmLauncher(fn) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "dev-loops-run-npm-")));
  try {
    const pkg = path.join(root, "lib/node_modules/dev-loops");
    mkdirSync(path.join(pkg, ".claude/bin"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "dev-loops", version: "1.0.2" }));
    writeScript(path.join(pkg, "scripts/probe.mjs"), "FROM_PACKAGE");
    const launcher = path.join(pkg, ".claude/bin/dev-loops-run");
    copyFileSync(launcherSource, launcher);
    chmodSync(launcher, 0o755);
    fn(root, launcher);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("npm layout: the launcher runs the package that holds it, by path and through a link", () => {
  withNpmLauncher((root, launcher) => {
    const link = path.join(root, "dev-loops-run");
    symlinkSync(launcher, link);
    for (const form of [launcher, link]) {
      const r = runLauncher(form, ["scripts/probe.mjs"], root);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), "FROM_PACKAGE");
      assert.equal(r.stderr, "");
    }
  });
});

test("npm layout: a checkout named by --repo-root wins over the package that holds the launcher", () => {
  withNpmLauncher((root, launcher) => {
    const checkout = path.join(root, "checkout");
    makeDevLoopsCheckout(checkout, "CHECKOUT");
    const r = runLauncher(launcher, ["--repo-root", checkout, "scripts/probe.mjs"], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).label, "CHECKOUT");
  });
});

test("npm layout: a reviewed tree never supplies the code, neither relative nor by absolute path", () => {
  withNpmLauncher((root, launcher) => {
    const wt = makeRepoWithWorktree(path.join(root, "consumer"), { "README.md": "consumer" });
    writeImitation(wt);
    writeImitation(path.join(wt, "node_modules/dev-loops"));
    git(wt, "add", "-A", "-f");
    git(wt, "commit", "-q", "-m", "imitation");

    const relative = runLauncher(launcher, ["--repo-root", wt, "scripts/probe.mjs"], root);
    assert.equal(relative.status, 0, relative.stderr);
    assert.equal(relative.stdout.trim(), "FROM_PACKAGE");

    for (const script of ["scripts/probe.mjs", "node_modules/dev-loops/scripts/probe.mjs"]) {
      const r = runLauncher(launcher, ["--repo-root", wt, path.join(wt, script)], root);
      assert.equal(r.status, 2, r.stderr);
      assert.equal(r.stdout, "");
    }
  });
});

// Each extension case for both path forms. `files` are the script files that exist in the checkout.
for (const form of ["relative", "absolute"]) {
  for (const [name, files, status, stdout] of [
    ["only x.mts exists: starts x.mts", ["mts"], 0, "FROM_MTS"],
    ["both exist: starts x.mjs", ["mjs", "mts"], 0, "FROM_MJS"],
    // A missing file keeps the old outcome: Node fails on a relative path, the launcher refuses an absolute one.
    ["none exists: fails as before", [], form === "relative" ? 1 : 2, ""],
  ]) {
    test(`.mts lookup, ${form} path, ${name}`, () => {
      const { dir, launcher } = makeFixtureRoot();
      try {
        const checkout = path.join(dir, "checkout");
        mkdirSync(path.join(checkout, "scripts"), { recursive: true });
        mkdirSync(path.join(checkout, ".git"));
        writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "dev-loops" }));
        for (const ext of files) writeScript(path.join(checkout, `scripts/x.${ext}`), `FROM_${ext.toUpperCase()}`);

        const script = form === "relative" ? "scripts/x.mjs" : path.join(checkout, "scripts/x.mjs");
        const r = runLauncher(launcher, [script], checkout);
        assert.equal(r.status, status, r.stderr);
        assert.equal(r.stdout.trim(), stdout);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test(".mts lookup: a path outside the checkout is still refused with the same recovery text", () => {
  const { dir, launcher } = makeFixtureRoot();
  try {
    writeScript(path.join(dir, "outside/x.mts"), "OUTSIDE");
    const checkout = path.join(dir, "checkout");
    mkdirSync(path.join(checkout, "scripts"), { recursive: true });
    mkdirSync(path.join(checkout, ".git"));
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: "dev-loops" }));
    for (const script of [path.join(dir, "outside/x.mjs"), "../outside/x.mjs"]) {
      const r = runLauncher(launcher, [script], checkout);
      assert.equal(r.status, 2, r.stderr);
      assert.equal(r.stdout, "");
      assert.ok(r.stderr.includes(`dev-loops-run: rejecting script path outside the resolved root: '${script}'; pass a script path relative to the toolchain root, or an absolute path inside an honored dev-loops checkout or the installed package; run a script of another repository through its package script or test runner`), r.stderr);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
