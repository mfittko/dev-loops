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
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureWritableNpmCacheEnv } from "./_helpers.mjs";

const npmEnv = ensureWritableNpmCacheEnv(process.env);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CORE_DIR = path.join(REPO_ROOT, "packages/core");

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

test.skipIf(NPM_REGISTRY_TRANSIENTLY_UNAVAILABLE)("packaged install: every @dev-loops/core export resolves, the queue CLIs run and UI review provisions and tears down", { timeout: 180000 }, async () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), "dev-loops-pack-"));
  try {
    // 1. Pack both packages into the temp dir. `npm pack` prints the packed
    // tarball's filename as its last stdout line — use that directly rather
    // than globbing (a "dev-loops-*.tgz" glob would also match
    // "dev-loops-core-*.tgz").
    const packOne = (dir) => {
      const out = execFileSync("npm", ["pack", "--pack-destination", tmpRoot, dir], { cwd: REPO_ROOT, env: npmEnv }).toString().trim();
      const lines = out.split("\n");
      return path.join(tmpRoot, lines.at(-1).trim());
    };
    const coreTarball = packOne(CORE_DIR);
    const rootTarball = packOne(REPO_ROOT);

    // 2. Install both tarballs in a fresh subdir with no monorepo context.
    const installDir = path.join(tmpRoot, "install");
    mkdirSync(installDir);
    writeFileSync(path.join(installDir, "package.json"), JSON.stringify({ name: "packaged-install-smoke", version: "1.0.0", private: true }, null, 2));
    try {
      execFileSync("npm", ["install", "--loglevel=error", "--no-audit", "--no-fund", "--prefer-offline", rootTarball, coreTarball], { cwd: installDir, env: npmEnv });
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
      "for (const sub of subpaths) {",
      '  const specifier = "@dev-loops/core" + sub.slice(1);',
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
      'console.log("OK " + subpaths.length + " subpaths imported");',
    ].join("\n");
    writeFileSync(probePath, probeSource);
    const probeOutput = execFileSync("node", [probePath], { cwd: installDir }).toString();
    assert.match(probeOutput, /^OK \d+ subpaths imported/);

    // 4. Run the two affected CLIs from the installed tree; both must exit 0.
    for (const cli of ["move-queue-item.mjs", "list-queue-items.mjs"]) {
      const cliPath = path.join(installDir, "node_modules/dev-loops/scripts/projects", cli);
      const helpOutput = execFileSync("node", [cliPath, "--help"], { cwd: installDir }).toString();
      assert.match(helpOutput, /^Usage: dev-loops/);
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
      // -> ../projects/move-queue-item.mjs. The pre-#1243 import escaped to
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
    const emitted = JSON.parse(execFileSync("node", [path.join(installedPkg, "scripts/loop/emit-coordinator-work-order.mjs"), "--entry", "fresh", "--harness", "pi", "--repo", "o/r", "--issue", "5"], { cwd: pointerRepo, env: pointerEnv }).toString());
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
    const consumerEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", TMPDIR: tmpRoot };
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
