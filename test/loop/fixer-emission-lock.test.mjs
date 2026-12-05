// beginFixerEmission's lock owner record, dead-owner reclaim and the --reclaim-stale-lock refusals.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { beginFixerEmission } from "../../scripts/github/_fixer-emission-evidence.mjs";
import { withTempDir } from "../_helpers.mjs";

const ID = "f1790000000000-0000abcd";
const OLD_ID = "f1780000000000-1234abcd";
const hasLsof = spawnSync("lsof", ["-v"]).error === undefined;
const record = (over = {}) => ({ pid: process.pid, host: os.hostname(), startedAt: "2026-11-21T15:00:00.000Z", executionIdentity: OLD_ID, ...over });
const withLock = (content, fn) => withTempDir(async (dir) => {
  const lock = path.join(dir, ".fixer-emission.lock");
  await writeFile(lock, typeof content === "string" ? content : JSON.stringify(content));
  await fn(dir, lock);
}, { prefix: "fixer-lock-" });
// The pid of a child process that has exited.
const deadPid = () => new Promise((resolve) => { const child = spawn(process.execPath, ["-e", ""]); child.on("exit", () => resolve(child.pid)); });
const refusal = async (promise) => promise.then(() => assert.fail("expected a lock refusal"), (error) => (assert.equal(error.refusal, "emission_lock_held"), error));

test("the lock records the owner pid, host, start time and execution identity", async () => {
  await withTempDir(async (dir) => {
    const capture = await beginFixerEmission(dir, { executionIdentity: ID });
    const owner = JSON.parse(await readFile(path.join(dir, ".fixer-emission.lock"), "utf8"));
    assert.deepEqual(Object.keys(owner).sort(), ["executionIdentity", "host", "pid", "startedAt"]);
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.host, os.hostname());
    assert.equal(owner.executionIdentity, ID);
    assert.ok(!Number.isNaN(Date.parse(owner.startedAt)));
    assert.equal(capture.staleLockReclaimed, undefined);
    await capture.release();
  }, { prefix: "fixer-lock-" });
});

test("a lock whose pid is dead on this host is reclaimed with its temporary plan, without the flag", async () => {
  const old = record({ pid: await deadPid() });
  await withLock(old, async (dir, lock) => {
    const tmp = path.join(dir, `fixer-emit-plan.json.tmp-${OLD_ID}`);
    const other = path.join(dir, "fixer-emit-plan.json.tmp-f1-00000000");
    await writeFile(tmp, "x");
    await writeFile(other, "x");
    const capture = await beginFixerEmission(dir, { executionIdentity: ID });
    assert.deepEqual(capture.staleLockReclaimed, { owner: old });
    assert.equal(existsSync(tmp), false);
    assert.equal(existsSync(other), true);
    assert.equal(JSON.parse(await readFile(lock, "utf8")).executionIdentity, ID);
    await capture.release();
    assert.equal(existsSync(lock), false);
  });
});

test("two interleaved reclaimers of one dead lock yield exactly one owner", async () => {
  const dead = record({ pid: await deadPid() });
  await withLock(dead, async (dir, lock) => {
    // No capture stays reachable after this returns, so a leaked lock handle is collected below, in this test.
    // The leak needs a rare interleaving, so the race repeats a bounded number of rounds, each on a fresh dead lock.
    await (async () => {
     for (let round = 0; round < 40; round += 1) {
      if (round > 0) await writeFile(lock, JSON.stringify(dead));
      const ids = [ID, "f1790000000001-0000abce"];
      const results = await Promise.allSettled(ids.map((executionIdentity) => beginFixerEmission(dir, { executionIdentity })));
      const won = results.filter((r) => r.status === "fulfilled");
      const passed = [];
      let bodyThrew = false;
      try {
        for (const r of results) if (r.status === "rejected") assert.equal(r.reason.refusal, "emission_lock_held");
        for (const r of won) await r.value.recheck().then(() => passed.push(r), (error) => assert.match(error.message, /emission lock ownership changed/));
        assert.equal(passed.length, 1);
        assert.equal(JSON.parse(await readFile(lock, "utf8")).executionIdentity, ids[results.indexOf(passed[0])]);
      } catch (error) {
        bodyThrew = true;
        throw error;
      } finally {
        // Release every handle; a release error must not mask the body's assertion error.
        const released = await Promise.allSettled(won.map((r) => r.value.release()));
        const failed = released.find((r) => r.status === "rejected");
        if (failed && !bodyThrew) throw failed.reason;
      }
     }
    })();
    Bun.gc(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

test("a live pid on this host refuses without the flag",async () => {
  await withLock(record(), async (dir, lock) => {
    const bytes = await readFile(lock);
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.ok(error.message.includes(lock) && error.message.includes(String(process.pid)) && error.message.includes("2026-11-21T15:00:00.000Z"));
    assert.match(error.recovery, new RegExp(`wait for pid ${process.pid} to exit and re-run the same emit command.*--reclaim-stale-lock`));
    assert.deepEqual(await readFile(lock), bytes);
  });
});

test("another host's lock refuses with and without the flag", async () => {
  await withLock(record({ host: "other-host.invalid" }), async (dir, lock) => {
    const bytes = await readFile(lock);
    for (const reclaimStaleLock of [false, true]) {
      const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock }));
      assert.equal(error.recovery, `operator: on host other-host.invalid, confirm with lsof that no process holds ${lock}, delete it there and re-run the emit command`);
      assert.deepEqual(await readFile(lock), bytes);
    }
  });
});

test("an empty lock refuses without the flag and is reclaimed with it", async () => {
  await withLock("", async (dir, lock) => {
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.match(error.recovery, /--reclaim-stale-lock/);
    assert.equal(await readFile(lock, "utf8"), "");
    if (!hasLsof) return;
    const capture = await beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true });
    assert.deepEqual(capture.staleLockReclaimed, { owner: null });
    await capture.release();
  });
});

test("a record with an unsafe execution identity refuses without the flag and removes no file", async () => {
  await withLock(record({ pid: await deadPid(), executionIdentity: "../x" }), async (dir, lock) => {
    const victim = path.join(dir, "fixer-emit-plan.json.tmp-..", "x");
    await mkdir(path.dirname(victim), { recursive: true });
    await writeFile(victim, "keep");
    await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.ok(existsSync(lock) && existsSync(victim));
    if (!hasLsof) return;
    const capture = await beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true });
    assert.equal(capture.staleLockReclaimed.owner.executionIdentity, "../x");
    assert.ok(existsSync(victim));
    await capture.release();
  });
});

test("a directory at the lock path refuses with a typed refusal and recovery", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, ".fixer-emission.lock"));
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.equal(error.recovery, `operator: remove the non-file at ${path.join(dir, ".fixer-emission.lock")} and re-run the emit command`);
  }, { prefix: "fixer-lock-" });
});

test("a FIFO at the lock path refuses without blocking", { skip: process.platform === "win32" || spawnSync("mkfifo", ["--help"]).error !== undefined }, async () => {
  await withTempDir(async (dir) => {
    const lock = path.join(dir, ".fixer-emission.lock");
    assert.equal(spawnSync("mkfifo", [lock]).status, 0);
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.equal(error.recovery, `operator: remove the non-file at ${lock} and re-run the emit command`);
  }, { prefix: "fixer-lock-" });
});

test("an empty host takes the invalid-record flag path", async () => {
  await withLock(record({ host: "", pid: await deadPid() }), async (dir) => {
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID }));
    assert.match(error.recovery, /--reclaim-stale-lock/);
    if (!hasLsof) return;
    const capture = await beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true });
    assert.equal(capture.staleLockReclaimed.owner.host, "");
    await capture.release();
  });
});

test("a live-pid lock with no holder is reclaimed with the flag", { skip: !hasLsof }, async () => {
  await withLock(record(), async (dir) => {
    const capture = await beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true });
    assert.equal(capture.staleLockReclaimed.owner.pid, process.pid);
    await capture.release();
  });
});

test("a lock another process holds open refuses with the flag", { skip: !hasLsof }, async () => {
  await withLock(record(), async (dir, lock) => {
    const holder = spawn("tail", ["-f", lock], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && !spawnSync("lsof", ["-t", "--", lock], { encoding: "utf8" }).stdout.trim(); i++) await new Promise((r) => setTimeout(r, 50));
      const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true }));
      assert.match(error.recovery, new RegExp(`wait for pid .*${holder.pid}.* to exit`));
      assert.ok(existsSync(lock));
    } finally { holder.kill(); }
  });
});

test("an lsof status error (exit 1 with stderr) refuses with the flag and leaves the lock unchanged", { skip: process.platform === "win32" }, async () => {
  await withLock(record(), async (dir, lock) => {
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await writeFile(path.join(bin, "lsof"), "#!/bin/sh\necho 'lsof: status error on lock: Permission denied' >&2\nexit 1\n", { mode: 0o755 });
    const before = await readFile(lock, "utf8");
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true, env: { PATH: bin } }));
    assert.equal(error.recovery, `operator: install lsof, or confirm no emitter holds ${lock}, delete it and re-run the emit command`);
    assert.equal(await readFile(lock, "utf8"), before);
  });
});

test("without lsof the flag refuses and leaves the lock unchanged", async () => {
  await withLock("", async (dir, lock) => {
    const error = await refusal(beginFixerEmission(dir, { executionIdentity: ID, reclaimStaleLock: true, env: { PATH: dir } }));
    assert.equal(error.recovery, `operator: install lsof, or confirm no emitter holds ${lock}, delete it and re-run the emit command`);
    assert.equal(await readFile(lock, "utf8"), "");
  });
});
