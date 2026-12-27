import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test } from "bun:test";

import { runGitFixture } from "../../../test/_helpers.mjs";

import "../src/config/gh-settings.mjs";
import { acquireSlot, ghExecFileSync, resetThrottleCache, resolveIntervalMs, resolveMainRoot, takeGhSlot, takeGhSlotSync } from "../src/github/gh-throttle.mjs";
import { GH_STUB_ATTESTATION_ENV } from "../src/github/test-mode-write-guard.mjs";

let root;
let clock;
const sleep = async (ms) => { clock += ms; };
const now = () => clock;
const slotFile = () => path.join(root, "tmp", "gh-throttle", "next-slot");
const lockFile = () => path.join(root, "tmp", "gh-throttle", "lock");

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "issue-3340-throttle-"));
  clock = Date.now();
  resetThrottleCache();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("gh-throttle", () => {
  test("two concurrent callers start at least one interval apart", async () => {
    // A frozen clock with a recording sleep: the reservations, not wall time, carry the assertion.
    // Two slots one interval apart leave next-slot at t0 + 2 * interval, and the second caller waits one interval.
    const waits = [];
    const caller = () => acquireSlot({ root, intervalMs: 60, now, sleep: async (ms) => { waits.push(ms); } });
    const t0 = clock;
    await Promise.all([caller(), caller()]);
    assert.equal(Number(await readFile(slotFile(), "utf8")), t0 + 120);
    assert.ok(waits.includes(60), `waits ${waits}`);
  });

  test("release deletes only its own token: a lock another holder took is left in place", async () => {
    await acquireSlot({
      root,
      intervalMs: 500,
      sleep,
      // now() runs inside the critical section: swap the lock for another holder's.
      now: () => { if (existsSync(lockFile())) writeFileSync(lockFile(), "other-holder"); return clock; },
    });
    assert.equal(await readFile(lockFile(), "utf8"), "other-holder");
  });

  test("release removes the lock when the token still matches", async () => {
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    await assert.rejects(() => readFile(lockFile()), { code: "ENOENT" });
  });

  test("a stolen stale lock leaves no aside file behind", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), "dead-holder");
    const old = new Date(clock - 60_000);
    await utimes(lockFile(), old, old);
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    assert.deepEqual((await readdir(path.dirname(lockFile()))).sort(), ["next-slot"]);
  });

  test("a lock a creator replaced during the steal is left in place: one holder", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), "dead-holder");
    const base = clock;
    // now() calls: deadline, the steal's staleness check (a creator swaps in a fresh lock here), then past the deadline.
    let calls = 0;
    const racingNow = () => {
      calls += 1;
      if (calls === 2) { writeFileSync(lockFile(), "fresh-holder"); return base + 60_000; }
      return calls === 1 ? base : base + 1000;
    };
    await assert.rejects(
      () => acquireSlot({ root, intervalMs: 500, now: racingNow, sleep, lockTimeoutMs: 100 }),
      { code: "GH_THROTTLE_UNAVAILABLE" },
    );
    assert.equal(await readFile(lockFile(), "utf8"), "fresh-holder");
    assert.deepEqual((await readdir(path.dirname(lockFile()))).sort(), ["lock"]);
  });

  test("a stale-mtime lock whose holder pid is alive is not stolen", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), `${process.pid}:paused-holder`);
    const old = new Date(clock - 30_000);
    await utimes(lockFile(), old, old);
    await assert.rejects(
      () => acquireSlot({ root, intervalMs: 500, now, sleep, lockTimeoutMs: 100 }),
      { code: "GH_THROTTLE_UNAVAILABLE" },
    );
    assert.equal(await readFile(lockFile(), "utf8"), `${process.pid}:paused-holder`);
  });

  test("a lock whose holder pid is alive but whose mtime is past the hard bound is stolen", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), `${process.pid}:reused-pid-holder`);
    const old = new Date(clock - 61_000);
    await utimes(lockFile(), old, old);
    await acquireSlot({ root, intervalMs: 500, now, sleep, lockTimeoutMs: 100 });
    assert.ok(Number(await readFile(slotFile(), "utf8")) > 0);
  });

  test("a next-slot an hour ahead (clock stepped back) is treated as no reservation", async () => {
    await mkdir(path.dirname(slotFile()), { recursive: true });
    await writeFile(slotFile(), String(clock + 3_600_000));
    const before = clock;
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    assert.ok(clock - before <= 500, `waited ${clock - before}`);
    assert.equal(Number(await readFile(slotFile(), "utf8")), before + 500);
  });

  test("a queue of callers at the maximum interval all get distinct slots", async () => {
    const waits = [];
    const caller = () => acquireSlot({ root, intervalMs: 10_000, now, sleep: async (ms) => { waits.push(ms); } });
    for (let i = 0; i < 30; i += 1) await caller();
    assert.deepEqual(waits, Array.from({ length: 29 }, (_, i) => (i + 1) * 10_000));
  });

  test("interval 0 skips the lock and the state dir", async () => {
    await acquireSlot({ root, intervalMs: 0, now, sleep });
    await assert.rejects(() => readFile(slotFile()), { code: "ENOENT" });
  });

  test("a missing next-slot file starts immediately and records the next slot", async () => {
    const before = clock;
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    assert.equal(clock, before);
    assert.equal(Number(await readFile(slotFile(), "utf8")), before + 500);
  });

  test("a garbage next-slot file is treated as no reservation", async () => {
    await mkdir(path.dirname(slotFile()), { recursive: true });
    await writeFile(slotFile(), "not a number");
    const before = clock;
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    assert.equal(clock, before);
  });

  test("an unreadable next-slot file is an error, never a skipped lock", async () => {
    await mkdir(slotFile(), { recursive: true });
    await assert.rejects(() => acquireSlot({ root, intervalMs: 500, now, sleep }), { code: "GH_THROTTLE_UNAVAILABLE" });
    await assert.rejects(() => readFile(lockFile()), { code: "ENOENT" });
  });

  test("a stale lock is stolen", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), "");
    const old = new Date(clock - 60_000);
    await utimes(lockFile(), old, old);
    await acquireSlot({ root, intervalMs: 500, now, sleep });
    assert.ok(Number(await readFile(slotFile(), "utf8")) > 0);
  });

  test("a fresh lock held past the timeout throws GH_THROTTLE_UNAVAILABLE", async () => {
    await mkdir(path.dirname(lockFile()), { recursive: true });
    await writeFile(lockFile(), "");
    await assert.rejects(
      () => acquireSlot({ root, intervalMs: 500, now, sleep, lockTimeoutMs: 100, staleLockMs: 10 * 60_000 }),
      { code: "GH_THROTTLE_UNAVAILABLE" },
    );
  });

  test("a failing root resolution throws GH_THROTTLE_UNAVAILABLE", () => {
    const execFile = () => { throw new Error("not a git repository"); };
    assert.throws(() => resolveMainRoot({ execFile }), { code: "GH_THROTTLE_UNAVAILABLE", message: /not a git repository/ });
  });

  test("the root resolution git call carries a timeout", () => {
    let options;
    resolveMainRoot({ execFile: (_cmd, _args, opts) => { options = opts; return "/repo/.git"; } });
    assert.ok(options.timeout > 0);
  });

  test("takeGhSlot composes root and configured interval into a reserved slot", async () => {
    await writeFile(path.join(root, ".devloops"), "version: 1\nqueue:\n  ghMinIntervalMs: 120\n");
    await takeGhSlot({ execFile: () => `${path.join(root, ".git")}\n`, now, sleep });
    assert.equal(Number(await readFile(slotFile(), "utf8")), clock + 120);
  });

  test("takeGhSlot is unpaced only for an attested gh stub; NODE_ENV=test without the stub is paced", async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, stub: process.env[GH_STUB_ATTESTATION_ENV] };
    delete process.env[GH_STUB_ATTESTATION_ENV];
    process.env.NODE_ENV = "test";
    try {
      const execFile = () => { throw new Error("must not resolve a root"); };
      await takeGhSlot({ execFile, env: { [GH_STUB_ATTESTATION_ENV]: "1" } });
      await assert.rejects(() => takeGhSlot({ execFile }), { code: "GH_THROTTLE_UNAVAILABLE" });
      await takeGhSlot({ execFile: () => `${path.join(root, ".git")}\n`, intervalMs: 120, now, sleep });
      assert.equal(Number(await readFile(slotFile(), "utf8")), clock + 120);
    } finally {
      process.env.NODE_ENV = saved.NODE_ENV;
      if (saved.stub === undefined) delete process.env[GH_STUB_ATTESTATION_ENV];
      else process.env[GH_STUB_ATTESTATION_ENV] = saved.stub;
    }
  });

  test("takeGhSlotSync fails closed: a failing slot child becomes GH_THROTTLE_UNAVAILABLE with its stderr", () => {
    const execFile = () => { throw Object.assign(new Error("x"), { stderr: "boom" }); };
    assert.throws(() => takeGhSlotSync({ execFile }), { code: "GH_THROTTLE_UNAVAILABLE", message: /boom/ });
  });

  test("the slot child preloads a settings module in a folder whose name has a space", async () => {
    const dir = path.join(root, "with space");
    await mkdir(dir);
    const settingsFile = path.join(dir, "settings.mjs");
    const marker = path.join(root, "preloaded");
    await writeFile(settingsFile, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "");\n`);
    // A separate throttle instance: registering here leaves the shared settings untouched.
    const throttle = await import("../../gh-wire/src/gh-throttle.ts?settings-with-space");
    throttle.configureGhThrottle({ settingsModule: pathToFileURL(settingsFile).href });
    throttle.takeGhSlotSync({ env: { ...process.env, [GH_STUB_ATTESTATION_ENV]: "1" } });
    assert.ok(existsSync(marker));
  });

  test("under Node, the slot child preloads the settings module and applies the configured interval", async () => {
    // The CLI runs on Node, which gets the module URL for --import; the Bun test process takes the path form.
    runGitFixture(root, ["init", "-q"]);
    await writeFile(path.join(root, ".devloops.json"), JSON.stringify({ version: 1, queue: { ghMinIntervalMs: 0 } }));
    const script = path.join(root, "take.mjs");
    const source = (name) => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
    await writeFile(script, `import ${source("config/gh-settings.mjs")};\nimport { takeGhSlotSync } from ${source("github/gh-throttle.mjs")};\ntakeGhSlotSync();\n`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && key !== GH_STUB_ATTESTATION_ENV));
    execFileSync(Bun.which("node"), [script], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
    assert.equal(existsSync(slotFile()), false);
  });

  test("ghExecFileSync forwards the call env and cwd to the slot child", () => {
    let seen;
    const takeSlotSync = (opts) => { seen = opts; };
    ghExecFileSync("gh", ["x"], { env: { A: "1" }, cwd: "/some/repo" }, { execFile: () => "ok", takeSlotSync });
    assert.deepEqual(seen, { env: { A: "1" }, cwd: "/some/repo" });
  });

  test("ghExecFileSync backs off once on a secondary rate limit, then throws RATE_LIMITED", () => {
    const limited = () => { throw Object.assign(new Error("failed"), { stderr: "You have exceeded a secondary rate limit" }); };
    const backoffs = [];
    let runs = 0;
    const deps = (impl) => ({ execFile: () => { runs += 1; return impl(runs); }, takeSlotSync: () => {}, backoff: (ms) => backoffs.push(ms) });
    assert.equal(ghExecFileSync("gh", ["x"], {}, deps((n) => (n === 1 ? limited() : "ok"))), "ok");
    assert.deepEqual(backoffs, [30000]);
    runs = 0;
    assert.throws(() => ghExecFileSync("gh", ["x"], {}, deps(limited)), { code: "RATE_LIMITED", message: /secondary rate limit/ });
    assert.equal(runs, 2);
  });

  test("ghExecFileSync retries once on a pre-send transport failure", () => {
    const backoffs = [];
    let runs = 0;
    const execFile = () => { runs += 1; if (runs === 1) throw Object.assign(new Error("failed"), { stderr: "net/http: TLS handshake timeout" }); return "ok"; };
    assert.equal(ghExecFileSync("gh", ["x"], {}, { execFile, takeSlotSync: () => {}, backoff: (ms) => backoffs.push(ms) }), "ok");
    assert.equal(runs, 2);
    assert.deepEqual(backoffs, [30000]);
  });

  test("ghExecFileSync rethrows the second error after two transport failures", () => {
    const errors = [1, 2].map(() => Object.assign(new Error("failed"), { stderr: "dial tcp 1.2.3.4:443: i/o timeout" }));
    let runs = 0;
    const execFile = () => { throw errors[runs++]; };
    assert.throws(() => ghExecFileSync("gh", ["x"], {}, { execFile, takeSlotSync: () => {}, backoff: () => {} }), (error) => error === errors[1] && error.code !== "RATE_LIMITED");
    assert.equal(runs, 2);
  });

  test("ghExecFileSync classifies a limit on stderr only: accepted and rejected forms", () => {
    const run = (error) => {
      let runs = 0;
      const backoffs = [];
      const deps = { execFile: () => { runs += 1; throw error; }, takeSlotSync: () => {}, backoff: (ms) => backoffs.push(ms) };
      let thrown;
      try { ghExecFileSync("gh", ["x"], {}, deps); } catch (e) { thrown = e; }
      return { runs, backoffs, thrown };
    };
    for (const stderr of ["You have exceeded a secondary rate limit. Please wait a few minutes before you try again.", "HTTP 403: secondary rate limit"]) {
      const out = run(Object.assign(new Error("Command failed: gh x"), { stderr }));
      assert.equal(out.runs, 2);
      assert.equal(out.thrown.code, "RATE_LIMITED");
    }
    const rejected = [
      Object.assign(new Error("Command failed: gh label create x --description secondary rate limit backoff"), { stderr: "label already exists" }),
      Object.assign(new Error("Command failed: gh issue create --title secondary rate limit"), { stderr: "" }),
    ];
    for (const error of rejected) {
      const out = run(error);
      assert.equal(out.runs, 1);
      assert.deepEqual(out.backoffs, []);
      assert.equal(out.thrown, error);
    }
  });

  test("a config load failure warns exactly once per process", async () => {
    const warnings = [];
    const warn = (message) => warnings.push(message);
    const loadIntervalMs = async () => { throw new Error("boom"); };
    assert.equal(await resolveIntervalMs(root, { warn, loadIntervalMs }), 500);
    await resolveIntervalMs(root, { warn, loadIntervalMs });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /config load failed/);
  });

  test("the main root is the parent of the git common dir and is cached", () => {
    let calls = 0;
    const execFile = () => { calls += 1; return "/repo/main/.git\n"; };
    assert.equal(resolveMainRoot({ execFile }), "/repo/main");
    assert.equal(resolveMainRoot({ execFile }), "/repo/main");
    assert.equal(calls, 1);
  });

  test("the root resolves from the call cwd, cached per cwd", () => {
    const seen = [];
    const execFile = (_cmd, _args, opts) => { seen.push(opts.cwd); return `${opts.cwd}/.git\n`; };
    assert.equal(resolveMainRoot({ execFile, cwd: "/repo/a" }), "/repo/a");
    assert.equal(resolveMainRoot({ execFile, cwd: "/repo/b" }), "/repo/b");
    assert.equal(resolveMainRoot({ execFile, cwd: "/repo/a" }), "/repo/a");
    assert.deepEqual(seen, ["/repo/a", "/repo/b"]);
  });

  test("takeGhSlot passes its call cwd to the root resolution", async () => {
    let cwd;
    const execFile = (_cmd, _args, opts) => { cwd = opts.cwd; return `${root}/.git\n`; };
    await takeGhSlot({ execFile, cwd: "/elsewhere", intervalMs: 0 });
    assert.equal(cwd, "/elsewhere");
  });

  test("the interval reads the .devloops override from the root", async () => {
    await writeFile(path.join(root, ".devloops"), "version: 1\nqueue:\n  ghMinIntervalMs: 120\n");
    assert.equal(await resolveIntervalMs(root), 120);
  });

  test("a root without a config file uses the default 500", async () => {
    assert.equal(await resolveIntervalMs(path.join(root, "does-not-exist")), 500);
  });
});
