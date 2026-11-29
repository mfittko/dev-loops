import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import { withSequenceLock } from "../../scripts/loop/_gate-delta-record.mjs";
import { withTempDir } from "../_helpers.mjs";

const HEAD = "a".repeat(40);

const plantLock = (tmpRoot, token, ageMs) => {
  const lock = path.join(tmpRoot, "gate-delta", `${HEAD}.sequence-lock`);
  rmSync(lock, { recursive: true, force: true });
  mkdirSync(lock, { recursive: true });
  writeFileSync(path.join(lock, "owner"), token);
  const when = new Date(Date.now() - ageMs);
  utimesSync(lock, when, when);
  return lock;
};

test("withSequenceLock steals a stale lock whose owner token is unchanged", async () => {
  await withTempDir(async (tmpRoot) => {
    plantLock(tmpRoot, "dead", 120_000);
    let ran = false;
    await withSequenceLock(tmpRoot, [HEAD], () => { ran = true; });
    assert.equal(ran, true);
  });
});

test("withSequenceLock never removes a fresh lock a holder took between the stale read and the steal", async () => {
  await withTempDir(async (tmpRoot) => {
    const lock = plantLock(tmpRoot, "dead", 120_000);
    // The old holder releases and a fresh holder takes the lock right after the stealer read the stale token.
    const beforeStealRename = () => { plantLock(tmpRoot, "fresh", 0); };
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150, beforeStealRename }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.equal(readFileSync(path.join(lock, "owner"), "utf8"), "fresh");
  });
});

test("withSequenceLock never removes a fresh lock a holder took before the stealer held the steal lock", async () => {
  await withTempDir(async (tmpRoot) => {
    const lock = plantLock(tmpRoot, "dead", 120_000);
    // The stale holder releases and a fresh holder takes the lock after the stealer's age read, before the age re-check.
    const afterStealLock = () => { plantLock(tmpRoot, "fresh", 0); };
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150, afterStealLock }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.equal(readFileSync(path.join(lock, "owner"), "utf8"), "fresh");
  });
});

const plantSteal = (tmpRoot, ageMs) => {
  const steal = path.join(tmpRoot, "gate-delta", `${HEAD}.sequence-lock.steal`);
  mkdirSync(steal, { recursive: true });
  const when = new Date(Date.now() - ageMs);
  utimesSync(steal, when, when);
  return steal;
};

test("withSequenceLock removes a steal directory left by a dead stealer and acquires the stale lock", async () => {
  await withTempDir(async (tmpRoot) => {
    plantLock(tmpRoot, "dead", 120_000);
    const steal = plantSteal(tmpRoot, 120_000);
    let ran = false;
    await withSequenceLock(tmpRoot, [HEAD], () => { ran = true; });
    assert.equal(ran, true);
    assert.equal(existsSync(steal), false);
  });
});

test("withSequenceLock leaves a fresh steal directory in place and refuses SEQUENCE_LOCK_BUSY", async () => {
  await withTempDir(async (tmpRoot) => {
    const lock = plantLock(tmpRoot, "dead", 120_000);
    const steal = plantSteal(tmpRoot, 0);
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150 }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.equal(existsSync(steal), true);
    assert.equal(readFileSync(path.join(lock, "owner"), "utf8"), "dead");
  });
});

test("withSequenceLock refuses SEQUENCE_LOCK_BUSY, without spinning, when a stale steal directory cannot be removed", async () => {
  if (process.getuid?.() === 0) return; // root ignores directory permissions
  await withTempDir(async (tmpRoot) => {
    plantLock(tmpRoot, "dead", 120_000);
    plantSteal(tmpRoot, 120_000);
    const dir = path.join(tmpRoot, "gate-delta");
    chmodSync(dir, 0o500);
    try {
      await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150 }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    } finally { chmodSync(dir, 0o700); }
  });
});

test("withSequenceLock refuses SEQUENCE_LOCK_BUSY within waitMs when the lock path is a dangling symlink", async () => {
  await withTempDir(async (tmpRoot) => {
    mkdirSync(path.join(tmpRoot, "gate-delta"), { recursive: true });
    symlinkSync(path.join(tmpRoot, "nowhere"), path.join(tmpRoot, "gate-delta", `${HEAD}.sequence-lock`));
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150 }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
  });
});

test("withSequenceLock refuses SEQUENCE_LOCK_BUSY within waitMs when the steal directory cannot be created next to a stale lock", async () => {
  if (process.getuid?.() === 0) return; // root ignores directory permissions
  await withTempDir(async (tmpRoot) => {
    plantLock(tmpRoot, "dead", 120_000);
    const dir = path.join(tmpRoot, "gate-delta");
    chmodSync(dir, 0o500);
    try {
      await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150 }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    } finally { chmodSync(dir, 0o700); }
  });
});

test("withSequenceLock does not delete a fresh steal directory that replaced a stale one between the read and the rename", async () => {
  await withTempDir(async (tmpRoot) => {
    plantLock(tmpRoot, "dead", 120_000);
    const steal = plantSteal(tmpRoot, 120_000);
    // The other stealer reclaims the stale steal directory and takes a fresh one.
    const beforeStealLockRename = () => { rmSync(steal, { recursive: true, force: true }); mkdirSync(steal); writeFileSync(path.join(steal, "owner"), "other-stealer"); };
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150, beforeStealLockRename }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.equal(readFileSync(path.join(steal, "owner"), "utf8"), "other-stealer");
  });
});

test("withSequenceLock does not delete a fresh no-owner lock that replaced a stale no-owner lock before the rename", async () => {
  await withTempDir(async (tmpRoot) => {
    const lock = plantLock(tmpRoot, "dead", 120_000);
    rmSync(path.join(lock, "owner"));
    const when = new Date(Date.now() - 120_000);
    utimesSync(lock, when, when);
    // A fresh contender took the path and has not written its owner file yet.
    const beforeStealRename = () => { rmSync(lock, { recursive: true, force: true }); mkdirSync(lock); };
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 150, beforeStealRename }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.equal(existsSync(lock), true);
  });
});

test("withSequenceLock sleeps between retries when the lock cannot be stat-ed", async () => {
  await withTempDir(async (tmpRoot) => {
    mkdirSync(path.join(tmpRoot, "gate-delta"), { recursive: true });
    symlinkSync(path.join(tmpRoot, "nowhere"), path.join(tmpRoot, "gate-delta", `${HEAD}.sequence-lock`));
    let clock = 1_000_000;
    const sleeps = [];
    const sleep = async (ms) => { sleeps.push(ms); clock += ms; };
    await assert.rejects(withSequenceLock(tmpRoot, [HEAD], () => { throw new Error("must not run"); }, { waitMs: 100, sleep, now: () => clock }), (error) => error.code === "SEQUENCE_LOCK_BUSY");
    assert.deepEqual(sleeps, [25, 25, 25, 25]);
  });
});
