import assert from "node:assert/strict";
import { test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { defaultInstallDeps, ensureDeps, refreshDepsIfChanged } from "../../scripts/loop/_worktree-deps.mjs";

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "worktree-deps-"));
  mkdirSync(path.join(dir, "packages", "a"), { recursive: true });
  writeFileSync(path.join(dir, "bun.lock"), "lock-1");
  writeFileSync(path.join(dir, "package.json"), "{}");
  writeFileSync(path.join(dir, "packages", "a", "package.json"), '{"v":1}');
  return dir;
}

test("defaultInstallDeps: runs bun install --frozen-lockfile --ignore-scripts", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "worktree-deps-bin-"));
  const record = path.join(dir, "args.txt");
  const stub = path.join(dir, "stub-bun.sh");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s ' "$@" > "${record}"\n`);
  chmodSync(stub, 0o755);
  const realBin = process.env.BUN_BIN;
  process.env.BUN_BIN = stub;
  try {
    assert.deepEqual(defaultInstallDeps(dir), { ok: true });
    assert.equal(readFileSync(record, "utf8").trim(), "install --frozen-lockfile --ignore-scripts");
  } finally {
    if (realBin === undefined) delete process.env.BUN_BIN;
    else process.env.BUN_BIN = realBin;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshDepsIfChanged: editing only a workspace package.json triggers an install", () => {
  const dir = setup();
  try {
    assert.equal(refreshDepsIfChanged(dir, () => ({ ok: true })).ran, true);
    assert.equal(refreshDepsIfChanged(dir, () => assert.fail("unchanged fingerprint must not install")).ran, false);
    writeFileSync(path.join(dir, "packages", "a", "package.json"), '{"v":2}');
    let installs = 0;
    assert.equal(refreshDepsIfChanged(dir, () => { installs += 1; return { ok: true }; }).ran, true);
    assert.equal(installs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureDeps: a { ran: false, ok: true } installer leaves no stamp, so the next refresh installs", () => {
  const dir = setup();
  try {
    assert.equal(ensureDeps(dir, () => ({ ran: false, ok: true })).ran, false);
    assert.equal(existsSync(path.join(dir, "node_modules", ".dev-loops-deps-stamp")), false);
    let installs = 0;
    assert.equal(refreshDepsIfChanged(dir, () => { installs += 1; return { ok: true }; }).ran, true);
    assert.equal(installs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshDepsIfChanged: a failed install followed by the original lockfile still reinstalls", () => {
  const dir = setup();
  const realWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    refreshDepsIfChanged(dir, () => ({ ok: true }));
    writeFileSync(path.join(dir, "bun.lock"), "lock-2");
    assert.equal(refreshDepsIfChanged(dir, () => ({ ok: false, reason: "killed" })).ok, false);
    writeFileSync(path.join(dir, "bun.lock"), "lock-1");
    let installs = 0;
    assert.equal(refreshDepsIfChanged(dir, () => { installs += 1; return { ok: true }; }).ran, true);
    assert.equal(installs, 1);
  } finally {
    process.stderr.write = realWrite;
    rmSync(dir, { recursive: true, force: true });
  }
});
