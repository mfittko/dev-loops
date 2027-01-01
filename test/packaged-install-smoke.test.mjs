// Packaged-install smoke test (issue #1241).
//
// The published @dev-loops/core tarball ships only src/**+bin/** (per its
// "files" field) — NOT the monorepo's node_modules or sibling packages/ dir.
// A package-escaping import (e.g. "../../../../scripts/...") resolves fine in
// the monorepo checkout (the path exists on disk) but ERR_MODULE_NOT_FOUNDs
// the instant the package is packed, published, and installed standalone.
// Unit tests that import monorepo-relative paths can't catch this class of
// bug; this test builds the actual packed artifacts with `npm pack`, installs
// them in a throwaway directory (no monorepo context at all), and exercises
// every export-map entry + the two affected CLIs against that installed tree.
import { test } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGhWireDist, ensureWritableNpmCacheEnv, runGitFixture } from "./_helpers.mjs";

const npmEnv = ensureWritableNpmCacheEnv(process.env);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts/release/build-packages.mts");
// The loader release of the supported Pi release (Pi 1.11.0).
const JITI_VERSION = "2.7.0";

const trackedFiles = (cwd) => execFileSync("git", ["ls-files", "-z"], { cwd, env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined }, encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter(Boolean);
const build = (out, repo, env) => execFileSync("node", [BUILD_SCRIPT, out, ...(repo ? [repo] : [])], { env: { ...process.env, ...env }, stdio: "pipe", timeout: 120_000 });

// The tracked files of a package's published folders, under the names they must have in the tarball.
function expectedPackList(dir) {
  const from = path.join(REPO_ROOT, dir);
  const entries = JSON.parse(readFileSync(path.join(from, "package.json"), "utf8")).files;
  const tops = entries.filter((entry) => !entry.startsWith("!")).map((entry) => entry.replace(/\/?\*.*$|\/$/, ""));
  // npm pack drops what a `!` entry names.
  const excluded = entries.filter((entry) => entry.startsWith("!")).map((entry) => entry.slice(1));
  const tracked = trackedFiles(from);
  const under = (file, top) => file === top || file.startsWith(`${top}/`);
  // The build reduces entries with the same expression, so an unmatched one would be missing on both sides.
  for (const top of tops) assert.ok(tracked.some((file) => under(file, top)), `${dir}/package.json files entry reduced to "${top}" matches no tracked file`);
  return tracked
    .filter((file) => file === "package.json" || tops.some((top) => under(file, top)))
    .filter((file) => !excluded.some((top) => under(file, top)))
    .filter((file) => !file.endsWith(".d.mts")) // a repo-only declaration, which no `files` glob packs
    .map((file) => file.replace(/\.mts$/, ".mjs"))
    .sort();
}

test("build: `.mts` sources become `.mjs`, paths to them follow, and a tree without them is copied unchanged", { timeout: 60_000 }, () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "dev-loops-build-"));
  try {
    const repo = path.join(tmp, "repo");
    const write = (file, text) => {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    };
    const read = (file) => readFileSync(path.join(tmp, file), "utf8");
    const git = (...args) => runGitFixture(repo, args);
    const pattern = 'export const list = [".mts", "elsewhere.mts"];\n';
    write("package.json", '{ "type": "module", "files": ["scripts/"] }\n');
    write("packages/core/package.json", '{ "type": "module", "files": ["src/**/*.mjs"] }\n');
    write("scripts/list.mjs", pattern);
    write("packages/core/src/list.mjs", pattern);
    git("init", "--quiet");
    git("add", ".");
    build(path.join(tmp, "plain"), repo);
    for (const [built, source] of [
      ["plain/dev-loops/scripts/list.mjs", "scripts/list.mjs"],
      ["plain/dev-loops/package.json", "package.json"],
      ["plain/core/src/list.mjs", "packages/core/src/list.mjs"],
      ["plain/core/package.json", "packages/core/package.json"],
    ]) assert.equal(read(built), readFileSync(path.join(repo, source), "utf8"), built);

    write("scripts/a.mts", 'import { b } from "./b.mts";\nexport const a: string = b;\n');
    write("scripts/b.mts", 'export const b: string = "b";\n');
    write("scripts/paths.ts", "export const p = `${root}/scripts/a.mts` + new URL('../scripts/b.mts', import.meta.url) + path.join(dir, \"b.mts\");\n");
    write("packages/core/src/c.mts", "export const c: number = 1;\n");
    write("packages/core/package.json", '{ "type": "module", "files": ["src/**/*.mjs"], "exports": { "./c": "./src/c.mts" } }\n');
    git("add", ".");
    build(path.join(tmp, "moved"), repo);
    assert.equal(read("moved/dev-loops/scripts/a.mjs"), 'import { b } from "./b.mjs";\nexport const a = b;\n');
    assert.ok(!existsSync(path.join(tmp, "moved/dev-loops/scripts/a.mts")));
    assert.equal(read("moved/dev-loops/scripts/paths.ts"), "export const p = `${root}/scripts/a.mjs` + new URL('../scripts/b.mjs', import.meta.url) + path.join(dir, \"b.mjs\");\n");
    assert.match(read("moved/core/package.json"), /"\.\/c": "\.\/src\/c\.mjs"/);
    assert.equal(read("moved/core/src/c.mjs"), "export const c = 1;\n");
    assert.equal(read("moved/dev-loops/scripts/list.mjs"), pattern);
    assert.throws(() => build(path.join(tmp, "moved"), repo), /EEXIST/, "an old output is not reused");

    const other = path.join(tmp, "other");
    mkdirSync(other);
    runGitFixture(other, ["init", "--quiet"]);
    build(path.join(tmp, "foreign"), repo, { GIT_DIR: path.join(other, ".git"), GIT_INDEX_FILE: path.join(other, ".git/index") });
    assert.equal(read("foreign/dev-loops/scripts/list.mjs"), pattern, "inherited git variables do not change the file list");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// Local offline work may skip this boundary; CI fails closed so the required
// packed-consumer proof cannot silently disappear during a registry outage.
const NETWORK_FAILURE_RE = /ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|socket hang up|network|ERR_SOCKET|registry\.npmjs\.org.*(unreachable|timeout)/i;
const npmRegistryProbe = spawnSync("npm", ["view", "yaml", "version"], {
  env: npmEnv,
  encoding: "utf8",
  timeout: 15_000,
});
const npmRegistryProbeDetail = `${npmRegistryProbe.stderr ?? ""}${npmRegistryProbe.stdout ?? ""}${npmRegistryProbe.error?.message ?? ""}`;
export const shouldSkipForRegistryOutage = ({ ci, status, detail }) => !ci && status !== 0 && NETWORK_FAILURE_RE.test(detail);
const NPM_REGISTRY_TRANSIENTLY_UNAVAILABLE = shouldSkipForRegistryOutage({ ci: process.env.CI, status: npmRegistryProbe.status, detail: npmRegistryProbeDetail });

test("registry outages skip locally but fail closed in CI", () => {
  assert.equal(shouldSkipForRegistryOutage({ ci: "true", status: 1, detail: "ETIMEDOUT" }), false);
  assert.equal(shouldSkipForRegistryOutage({ ci: "", status: 1, detail: "ETIMEDOUT" }), true);
});

test.skipIf(NPM_REGISTRY_TRANSIENTLY_UNAVAILABLE)("packaged install: every @dev-loops/core export resolves, the queue CLIs run and UI review provisions and tears down", { timeout: 300000 }, async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "dev-loops-pack-"));
  try {
    // 1. Pack the three packages into the temp dir, the first two from the folders the publish workflow builds.
    const packOne = (dir) => {
      const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", tmpRoot, dir], { cwd: REPO_ROOT, env: npmEnv, maxBuffer: 1 << 26 }).toString());
      // npm reports a scoped tarball name with `@` and `/`; the file on disk has neither.
      return { tarball: path.join(tmpRoot, packed.filename.replace("@", "").replace("/", "-")), files: packed.files.map((file) => file.path).sort() };
    };
    const packages = path.join(tmpRoot, "packages");
    build(packages);
    const core = packOne(path.join(packages, "core"));
    const root = packOne(path.join(packages, "dev-loops"));
    assert.deepEqual(core.files, expectedPackList("packages/core"));
    assert.deepEqual(root.files, expectedPackList("."));
    const ghWireCopy = path.join(tmpRoot, "gh-wire");
    mkdirSync(ghWireCopy);
    const coreTarball = core.tarball;
    const rootTarball = root.tarball;
    const ghWireTarball = packOne(buildGhWireDist(ghWireCopy)).tarball;

    // 2. Install the tarballs in a fresh subdir with no monorepo context.
    const installDir = path.join(tmpRoot, "install");
    mkdirSync(installDir);
    writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "packaged-install-smoke", version: "1.0.0", private: true }, null, 2));
    try {
      execFileSync("npm", ["install", "--loglevel=error", "--no-audit", "--no-fund", "--prefer-offline", rootTarball, coreTarball, ghWireTarball],{ cwd: installDir, env: npmEnv });
    } catch (err) {
      const detail = `${err.stderr?.toString() ?? ""}${err.stdout?.toString() ?? ""}${err.message ?? ""}`;
      if (NETWORK_FAILURE_RE.test(detail)) throw new Error(`npm registry became unreachable during packaged-install smoke: ${detail.split("\n")[0]}`);
      throw err;
    }

    // Only the public-site build reads the diagram library, so the package leaves it out.
    assert.ok(!existsSync(path.join(installDir, "node_modules/dev-loops/scripts/loop/inspect-run-viewer/vendor")), "the packed package must not hold the diagram library");

    // 3. Import every @dev-loops/core export-map entry from a probe script run
    // with cwd inside the install dir, so bare-specifier resolution happens
    // against the INSTALLED tree, not the monorepo.
    const corePkgPath = path.join(installDir, "node_modules/@dev-loops/core/package.json");
    const corePkg = JSON.parse(readFileSync(corePkgPath, "utf-8"));
    const subpaths = Object.keys(corePkg.exports);
    assert.ok(subpaths.length > 0, "installed @dev-loops/core package.json has no exports map entries");

    const probePath = path.join(installDir, "probe.mjs");
    const probeSource = [
      "const subpaths = " + JSON.stringify(subpaths) + ";",
      "const failures = [];",
      'for (const specifier of [...subpaths.map((sub) => "@dev-loops/core" + sub.slice(1)), "@dev-loops/gh-wire"]) {',
      "  try {",
      "    await import(specifier);",
      "  } catch (err) {",
      "    failures.push({ specifier, message: err.message });",
      "  }",
      "}",
      "if (failures.length) {",
      "  console.error(JSON.stringify(failures, null, 2));",
      "  process.exit(1);",
      "}",
      // The installed core takes repo-slug from the installed gh-wire.
      'const wire = await import("@dev-loops/gh-wire");',
      'const slug = await import("@dev-loops/core/github/repo-slug");',
      'for (const name of Object.keys(slug)) if (slug[name] !== wire[name]) { console.error("not from gh-wire: " + name); process.exit(1); }',
      // One runChild in the installed tree, and the built package starts its synchronous slot child.
      'const primitives = await import("@dev-loops/core/cli/primitives");',
      'if (primitives.runChild !== wire.runChild || !wire.isLiveExecutor(primitives.runChild)) { console.error("runChild has two instances"); process.exit(1); }',
      'const { execFileSync } = await import("node:child_process");',
      'const { existsSync } = await import("node:fs");',
      'execFileSync("git", ["init", "--quiet"], { timeout: 30_000 });',
      "wire.takeGhSlotSync({ env: { ...process.env, DEV_LOOPS_GH_STUB: \"\" } });",
      'if (!existsSync("tmp/gh-throttle/next-slot")) { console.error("no next-slot file"); process.exit(1); }',
      'console.log("OK " + subpaths.length + " subpaths imported");',
    ].join("\n");
    writeFileSync(probePath, probeSource);
    // An inherited git location would send the probe's `git init` and slot file to another repository.
    const noGitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const probeOutput = execFileSync("node", [probePath], { cwd: installDir, env: noGitEnv }).toString();
    assert.match(probeOutput, /^OK \d+ subpaths imported/);

    // 4. Run the two affected CLIs from the installed tree; both must exit 0.
    for (const cli of ["move-queue-item.mjs", "list-queue-items.mjs"]) {
      const cliPath = path.join(installDir, "node_modules/dev-loops/scripts/projects", cli);
      const helpOutput = execFileSync("node", [cliPath, "--help"], { cwd: installDir }).toString();
      assert.match(helpOutput, /^Usage: dev-loops/);
    }

    // No packed code or manifest names a moved file, and the packed size classifier reads both extensions.
    // Base names only: a check looser than the build's path match can catch what the build misses.
    const moved = new Set(trackedFiles(REPO_ROOT).filter((file) => file.endsWith(".mts")).map((file) => path.basename(file)));
    for (const [name, packed] of [["@dev-loops/core", core], ["dev-loops", root]]) {
      for (const file of packed.files.filter((f) => /\.(mjs|cjs|js|ts|json)$/.test(f))) {
        // `cli/index.mjs` stays JavaScript, and the Bash guard names its refused `.mts` spelling.
        const text = readFileSync(path.join(installDir, "node_modules", name, file), "utf8").replaceAll("cli/index.mts", "");
        const named = (text.match(/[\w.-]*[\w-]\.mts\b/g) ?? []).filter((found) => moved.has(found));
        assert.deepEqual(named, [], `${name}/${file} names a moved file`);
      }
    }
    writeFileSync(path.join(installDir, "classify.mjs"), `
      import { classifyFile } from "@dev-loops/core/analysis/diff-analyzer";
      console.log(JSON.stringify(["a.mjs", "a.mts"].map((file) => classifyFile("scripts/" + file))));
    `);
    const [asMjs, asMts] = JSON.parse(execFileSync("node", ["classify.mjs"], { cwd: installDir }).toString());
    assert.equal(asMjs, "code");
    assert.equal(asMts, "code");

    // The packed Bash guard decides a script command alike under both extensions.
    writeFileSync(path.join(installDir, "guard.mjs"), `
      import { decideBashGate } from "./node_modules/dev-loops/.claude/hooks/_hook-decisions.mjs";
      // The judge may run only its pull line, so both decisions depend on the script name.
      const commands = ["dev-loops-run scripts/github/pull-work-order.mjs j1-0123abcd", "dev-loops-run scripts/github/view-pr.mjs --pr 5"];
      console.log(JSON.stringify([".mjs", ".mts"].map((ext) => commands.map((command) => decideBashGate({ command: command.replace(".mjs", ext), agentType: "judge" }).decision))));
    `);
    const guarded = JSON.parse(execFileSync("node", ["guard.mjs"], { cwd: installDir, timeout: 60_000 }).toString());
    assert.deepEqual(guarded, [["allow", "deny"], ["allow", "deny"]]);

    // The Pi extension loads with Pi's loader from the packed install and from a git-style install.
    const jitiDir = path.join(tmpRoot, "jiti");
    mkdirSync(jitiDir);
    writeFileSync(path.join(jitiDir, "package.json"), "{}");
    execFileSync("npm", ["install", "--loglevel=error", "--no-audit", "--no-fund", "--prefer-offline", `jiti@${JITI_VERSION}`], { cwd: jitiDir, env: npmEnv });
    writeFileSync(path.join(jitiDir, "load.mjs"), `
      import { readdirSync, realpathSync } from "node:fs";
      import { registerHooks } from "node:module";
      import { fileURLToPath } from "node:url";
      import { createJiti } from "jiti";
      // jiti hands .mjs files to Node and keeps the files it loads itself in its cache: record both.
      const native = [];
      registerHooks({ load: (url, context, nextLoad) => {
        if (url.startsWith("file:")) native.push(fileURLToPath(url));
        return nextLoad(url, context);
      } });
      const jiti = createJiti(import.meta.url, { tryNative: false });
      const tree = process.argv[2];
      const names = { commands: [], events: [] };
      const handlers = {};
      const approvals = process.argv[4];
      const extension = await jiti.import(tree + "/extension/index.ts", { default: true });
      await extension(new Proxy({}, { get: (_, key) => (name, handler) => {
        if (key === "registerCommand") names.commands.push(name);
        if (key === "on") { names.events.push(name); handlers[name] = handler; }
      } }), { approvalEnv: { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: approvals } });
      // The packed entry answers the merge calls like the Claude Code hook: the wrapper call gets one grant, a raw merge none.
      const call = async (command) => (await handlers.tool_call({ toolName: "bash", input: { command } }, { cwd: process.argv[3] })).block;
      const answers = [await call("dev-loops-run scripts/github/merge-pr.mjs --repo o/n --pr 5 --human-approved-by u"), await call("gh pr merge 5")];
      const grants = readdirSync(approvals + "/merge-owner").length;
      const { PRE_PR_READY_GATE_SCRIPT } = await jiti.import(tree + "/extension/post-merge-update.ts");
      const root = realpathSync(tree);
      const modules = [...new Set([...native, ...Object.keys(jiti.cache)])].filter((file) => file.startsWith(root + "/"))
        .map((file) => file.slice(root.length + 1)).filter((file) => !file.startsWith("node_modules/")).sort();
      console.log(JSON.stringify({ ...names, events: names.events.sort(), answers, grants, gate: PRE_PR_READY_GATE_SCRIPT, modules }));
    `);
    const piManaged = path.join(tmpRoot, "pi-managed");
    mkdirSync(path.join(piManaged, ".git"), { recursive: true });
    writeFileSync(path.join(piManaged, ".devloops"), "version: 1\n");
    const gitTree = path.join(tmpRoot, "git-tree");
    for (const file of trackedFiles(REPO_ROOT)) cpSync(path.join(REPO_ROOT, file), path.join(gitTree, file), { recursive: true, verbatimSymlinks: true });
    execFileSync("npm", ["install", "--omit=dev", "--loglevel=error", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: gitTree, env: npmEnv });
    for (const tree of [path.join(installDir, "node_modules/dev-loops"), gitTree]) {
      const env = { ...process.env, HOME: jitiDir };
      const approvals = mkdtempSync(path.join(tmpRoot, "approvals-"));
      const loaded = JSON.parse(execFileSync("node", [path.join(jitiDir, "load.mjs"), tree, piManaged, approvals], { cwd: jitiDir, env, timeout: 60_000 }).toString());
      assert.deepEqual([loaded.answers, loaded.grants], [[false, true], 1], tree);
      assert.deepEqual(loaded.commands, ["dev-loops"], tree);
      assert.deepEqual(loaded.events, ["agent_end", "session_shutdown", "session_start", "tool_call", "tool_result", "user_bash"], tree);
      // Of the run viewer, the extension loads the lifecycle manager and its leaves, never the server.
      // A git install runs the source; the packed install holds the built names.
      const ext = tree === gitTree ? "mts" : "mjs";
      assert.deepEqual(loaded.modules.filter((file) => file.includes("inspect-run") || file.startsWith("cli/")), [
        `scripts/loop/inspect-run-viewer/constants.${ext}`,
        `scripts/loop/inspect-run-viewer/listener.${ext}`,
        `scripts/loop/inspect-run-viewer/managed-instance.${ext}`,
      ], `${tree}:${loaded.modules.join(" ")}`);
      assert.match(execFileSync("bash", ["-c", `${loaded.gate} --help`], { cwd: jitiDir, env, timeout: 60_000 }).toString(), /pre-pr-ready-gate/, tree);
    }

    // Exercise real native model transitions from the installed npm tree.
    const simulatorProbe = path.join(installDir, 'simulator-consumer.mjs');
    writeFileSync(simulatorProbe, `
      import assert from 'node:assert/strict';
      import { createModel as detailed } from './node_modules/dev-loops/docs/articles/assets/simulator-model.mjs';
      import { createModel as overview } from './node_modules/dev-loops/docs/articles/assets/simulator-overview-model.mjs';
      const d = detailed(), conditions = {};
      d.defaults(conditions);
      conditions.findings = 'one medium, not fixed';
      const state = { gate:'draft_gate', headSha:'A' }, facts = { g:{ draft_gate:{ round:3 } }, gr:{} };
      assert.equal(d.H.gate.G12(state, conditions, facts).set.actList, '1 medium');
      facts.g.draft_gate.round = 4;
      assert.equal(d.H.gate.G12(state, conditions, facts).set.actList, 'empty');
      const o = overview(), world = {}, run = o.fresh();
      o.defaults(world);
      world.headmove = true;
      for (let i=0; i<100 && !run.done; i++) {
        const previous = structuredClone(run);
        run.prev = structuredClone(run.st); run.n++; run.read = [];
        o.advance(run, world, previous);
      }
      assert.equal(run.st.status, 'merged');
      assert.equal(run.st.head, 'B');
      assert.equal(run.st.verdict_head, 'B · spec v1');
    `);
    execFileSync('node', [simulatorProbe], { cwd:installDir });

    // 5. Run the newly-routed `dev-loops` CLI subcommands (issue #1369) from
    // the installed tree — the same deps-less consumer context that broke
    // on raw `node scripts/*.mjs` — and assert exit 0 + `@dev-loops/core`
    // resolves (no ERR_MODULE_NOT_FOUND).
    const devLoopsBin = path.join(installDir, "node_modules/dev-loops/cli/index.mjs");

    // Playwright and Pi are OPTIONAL peers, so a consumer install must not pull them in.
    // Asserted rather than assumed: if it were ever made non-optional (or moved
    // to dependencies) the stage --help runs below would still pass, and the
    // dynamic-import regression guard they provide would quietly stop guarding.
    for (const peer of ["@playwright/test", "@axe-core/playwright", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
      assert.ok(
        !existsSync(path.join(installDir, "node_modules", peer)),
        `${peer} must not be installed by a consumer — it is an optional peer`,
      );
    }

    for (const args of [
      ["loop", "pre-flight-gate", "--help"],
      ["loop", "ensure-worktree", "--help"],
      // Loads the viewer's static import graph without the diagram library.
      ["inspect", "viewer", "--help"],
      ["issue", "edit", "--help"],
      ["issue", "create", "--help"],
      // Every ui-review stage plus the visual-grill capture, not a sampled
      // pair: each --help resolves that entrypoint's full static import graph
      // from the installed tarball, so a module left unshipped fails here.
      ["loop", "ui-review-provision", "--help"],
      ["loop", "ui-review-drive", "--help"],
      ["loop", "ui-review-diagnose", "--help"],
      ["loop", "ui-review-report", "--help"],
      ["loop", "ui-review-submit", "--help"],
      ["loop", "ui-review-teardown", "--help"],
      ["loop", "visual-grill-capture", "--help"],
      // Resolves the new scripts/loop -> scripts/github cross-module import
      // this CLI added (consolidate-fanin.mjs imports
      // normalizeStructuredFindings/renderStructuredFindings from
      // upsert-checkpoint-verdict.mjs) from the installed tarball — no other
      // entry above loads that import graph.
      ["gate", "consolidate-fanin", "--help"],
      // Regression for issue #1555: `queue sync-status` loads
      // scripts/projects/sync-item-status.mjs -> @dev-loops/core/loop/queue-board-sync
      // -> ../projects/move-queue-item.mts. The pre-#1243 import escaped to
      // ../../../../scripts/projects/move-queue-item.mjs and ERR_MODULE_NOT_FOUND'd
      // from the installed tarball; this --help resolves that full chain from the
      // installed tree so a re-escape is caught here, not in a published release.
      ["queue", "sync-status", "--help"],
    ]) {
      // execFileSync throws on a non-zero exit, so reaching here already means
      // the command succeeded; additionally assert it printed real help (a
      // command exiting 0 with empty/wrong output would otherwise slip past the
      // ERR_MODULE_NOT_FOUND-only check).
      const output = execFileSync("node", [devLoopsBin, ...args], { cwd: installDir }).toString();
      assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND/, `dev-loops ${args.join(" ")} failed to resolve @dev-loops/core`);
      assert.match(output, /Usage/i, `dev-loops ${args.join(" ")} printed no Usage/help output`);
    }

    // A Pi or Codex install has no `dev-loops-run` of its own, so each child gets a PATH without any launcher.
    const nodeBin = path.join(tmpRoot, "node-bin");
    mkdirSync(nodeBin);
    symlinkSync(execFileSync("node", ["-p", "process.execPath"]).toString().trim(), path.join(nodeBin, "node"));
    const installedPkg = realpathSync(path.join(installDir, "node_modules/dev-loops"));
    const barePath = [nodeBin, "/usr/bin", "/bin"].join(path.delimiter);
    // The installed viewer serves its page without the diagram library; PATH holds no `gh`, so no GitHub call leaves the test.
    const viewerProbe = path.join(installDir, "viewer-probe.mjs");
    writeFileSync(viewerProbe, `
      import { createInspectRunViewerServer } from "./node_modules/dev-loops/scripts/loop/inspect-run-viewer.mjs";
      const server = createInspectRunViewerServer({});
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { status } = await fetch("http://127.0.0.1:" + server.address().port + "/");
      server.closeAllConnections();
      server.close();
      if (status !== 200) throw new Error("viewer page status " + status);
    `);
    execFileSync("node", [viewerProbe], { cwd: installDir, env: { ...process.env, PATH: nodeBin }, timeout: 60_000 });
    const pointerRepo = path.join(tmpRoot, "pointer-consumer");
    mkdirSync(pointerRepo);
    const pointerEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", PATH: barePath };
    execFileSync("git", ["init", "--quiet"], { cwd: pointerRepo, env: pointerEnv });
    const emitted = JSON.parse(execFileSync("node", [path.join(installedPkg, `scripts/loop/emit-coordinator-work-order.mjs`), "--entry", "fresh", "--harness", "pi", "--repo", "o/r", "--issue", "5"], { cwd: pointerRepo, env: pointerEnv }).toString());
    const [, pointer] = /^Run `(dev-loops-run [^`]+)`/.exec(emitted.dispatchPrompt);

    // Load the installed extension, then run the pointer in a child shell that inherits only its PATH.
    const piProbe = path.join(installDir, "pi-probe.mjs");
    writeFileSync(piProbe, `
      import { spawnSync } from "node:child_process";
      import register from "./node_modules/dev-loops/extension/index.ts";
      register({ on() {}, registerCommand() {} });
      const res = spawnSync("sh", ["-c", process.argv[2]], { cwd: process.argv[3], encoding: "utf8", timeout: 60000 });
      process.stdout.write(res.stdout);
      process.stderr.write(res.stderr);
      process.exit(res.status ?? 1);
    `);
    const pulled = spawnSync(process.execPath, [piProbe, pointer, pointerRepo], { cwd: installDir, env: pointerEnv, encoding: "utf8", timeout: 90_000 });
    assert.equal(pulled.status, 0, `${pointer}: ${pulled.stderr}${pulled.stdout}`);
    assert.match(pulled.stdout, /# Coordinator work order/);

    // The documented Codex setup: the installed `.claude/bin` on PATH, `dev-loops-run` by name.
    const byName = spawnSync("dev-loops-run", ["scripts/github/pull-work-order.mjs", "--role", "developer"], { cwd: pointerRepo, env: { ...pointerEnv, PATH: [path.join(installedPkg, ".claude/bin"), barePath].join(path.delimiter) }, encoding: "utf8", timeout: 60_000 });
    assert.equal(byName.status, 0, `${byName.error?.message ?? ""}${byName.stderr}${byName.stdout}`);
    assert.ok(byName.stdout.split("\n").includes(`toolchainRoot: ${installedPkg}`), byName.stdout.slice(0, 500));

    // 6. Run UI review provision (server start included) and teardown from the
    // installed tree against a throwaway consumer repo that is its own origin.
    const consumer = path.join(tmpRoot, "consumer");
    mkdirSync(consumer);
    const port = await new Promise((resolve, reject) => {
      const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
    const readyUrl = `http://127.0.0.1:${port}/`;
    writeFileSync(path.join(consumer, "server.mjs"), `import http from "node:http";\nhttp.createServer((req, res) => res.end("ok")).listen(${port}, "127.0.0.1");\n`);
    writeFileSync(path.join(consumer, ".devloops"), `version: 1\nuiReview:\n  run:\n    command: node server.mjs\n    readyUrl: ${readyUrl}\n    readyTimeoutMs: 20000\n`);
    // Inherited GIT_* would retarget the consumer's git calls; TMPDIR keeps boot.log inside tmpRoot.
    // Host git config (hooks, signing, URL rewrites) stays out of the fixture.
    const consumerEnv = { ...noGitEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", TMPDIR: tmpRoot };
    const run = (bin, args) => {
      const res = spawnSync(bin, args, { cwd: consumer, env: consumerEnv, encoding: "utf8", timeout: 60_000 });
      assert.equal(res.status, 0, `${bin} ${args.join(" ")} failed: ${res.error?.message ?? ""}${res.stderr}${res.stdout}`);
    };
    for (const args of [
      ["init", "--quiet", "--initial-branch=main"],
      ["add", "server.mjs", ".devloops"],
      ["-c", "user.name=smoke", "-c", "user.email=smoke@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"],
      ["remote", "add", "origin", consumer],
      ["update-ref", "refs/pull/1/head", "HEAD"],
    ]) run("git", args);

    const provisionFile = path.join(tmpRoot, "provision.json");
    const readProvision = () => JSON.parse(readFileSync(provisionFile, "utf8"));
    const getReadyUrl = () => fetch(readyUrl, { signal: AbortSignal.timeout(5000) });
    try {
      run("node", [devLoopsBin, "loop", "ui-review-provision", "--repo-root", consumer, "--pr", "1", "--out", provisionFile, "--silent"]);
      const provision = readProvision();
      assert.equal(provision.ok, true);
      assert.equal(provision.boot.ready, true);
      assert.equal(typeof provision.boot.pid, "number");
      assert.equal((await getReadyUrl()).status, 200);

      run("node", [devLoopsBin, "loop", "ui-review-teardown", "--repo-root", consumer, "--provision-result", provisionFile, "--confirm", "--silent"]);
      await assert.rejects(getReadyUrl(), "teardown must stop the booted app");
      assert.ok(!existsSync(provision.worktreePath), "teardown must remove the provisioned worktree");
    } finally {
      try {
        const pid = readProvision().boot?.pid;
        if (Number.isInteger(pid) && pid > 0) process.kill(-pid, "SIGKILL");
      } catch { /* no or truncated provision file, or already stopped */ }
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
