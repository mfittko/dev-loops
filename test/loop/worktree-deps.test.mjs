import assert from "node:assert/strict";
import { test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { INSTALL_ENV_HINT, defaultInstallDeps, depsFingerprint, ensureDeps, refreshDepsIfChanged } from "../../scripts/loop/_worktree-deps.mjs";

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

// Runs the default install with a stub bun that records its environment, under extra process variables.
function installWithEnv(extra, stubExit = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "worktree-deps-env-"));
  const record = path.join(dir, "env.txt");
  const stub = path.join(dir, "stub-bun.sh");
  writeFileSync(stub, `#!/bin/sh\nenv > "${record}"\necho boom >&2\nexit ${stubExit}\n`);
  chmodSync(stub, 0o755);
  const vars = { BUN_BIN: stub, DEV_LOOPS_INSTALL_ENV: undefined, ...extra };
  const saved = Object.keys(vars).map((key) => [key, process.env[key]]);
  const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  try {
    for (const [key, value] of Object.entries(vars)) set(key, value);
    const result = defaultInstallDeps(dir);
    return { result, env: readFileSync(record, "utf8") };
  } finally {
    for (const [key, value] of saved) set(key, value);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("defaultInstallDeps: the package manager gets PATH and HOME and no secret-named variable", () => {
  const { env } = installWithEnv({ NPM_TOKEN: "leak-marker" });
  assert.match(env, /^PATH=/m);
  assert.match(env, /^HOME=/m);
  assert.doesNotMatch(env, /^NPM_TOKEN=/m);
});

test("defaultInstallDeps: DEV_LOOPS_INSTALL_ENV keeps only the named filtered variable", () => {
  const { env } = installWithEnv({ NPM_TOKEN: "keep", OTHER_SECRET: "drop", DEV_LOOPS_INSTALL_ENV: " NPM_TOKEN , ,UNSET_NAME,constructor" });
  assert.match(env, /^NPM_TOKEN=keep$/m);
  assert.doesNotMatch(env, /^OTHER_SECRET=/m);
  assert.doesNotMatch(env, /^(UNSET_NAME|constructor)=/m);
});

test("defaultInstallDeps: a failed install names DEV_LOOPS_INSTALL_ENV", () => {
  const { result } = installWithEnv({}, 1);
  assert.equal(result.ok, false);
  assert.match(result.reason, /^boom .*DEV_LOOPS_INSTALL_ENV/);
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

for (const lockfile of ["bun.lock", "pnpm-lock.yaml"]) {
  test(`refreshDepsIfChanged (${lockfile}): a failed install followed by the original lockfile still reinstalls`, () => {
    const dir = setup();
    const realWrite = process.stderr.write;
    process.stderr.write = () => true;
    try {
      if (lockfile !== "bun.lock") rmSync(path.join(dir, "bun.lock"));
      writeFileSync(path.join(dir, lockfile), "lock-1");
      refreshDepsIfChanged(dir, () => ({ ok: true }));
      assert.equal(refreshDepsIfChanged(dir, () => assert.fail("unchanged fingerprint must not install")).ran, false);
      writeFileSync(path.join(dir, lockfile), "lock-2");
      assert.equal(refreshDepsIfChanged(dir, () => ({ ok: false, reason: "killed" })).ok, false);
      writeFileSync(path.join(dir, lockfile), "lock-1");
      let installs = 0;
      assert.equal(refreshDepsIfChanged(dir, () => { installs += 1; return { ok: true }; }).ran, true);
      assert.equal(installs, 1);
    } finally {
      process.stderr.write = realWrite;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

// Puts an executable `pnpm` first on PATH for the duration of `run`.
function withStubPnpm(script, run) {
  const dir = mkdtempSync(path.join(tmpdir(), "worktree-deps-pnpm-"));
  writeFileSync(path.join(dir, "pnpm"), `#!/bin/sh\n${script}\n`);
  chmodSync(path.join(dir, "pnpm"), 0o755);
  const realPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  try {
    run(dir);
  } finally {
    process.env.PATH = realPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("defaultInstallDeps: a pnpm lockfile runs a frozen script-free install, adds --ignore-workspace without an own workspace file and drops a node_modules link", () => {
  withStubPnpm(`{ printf '%s\\n' "$*"; pwd -P; printf '%s\\n' "$CI"; printf '%s\\n' "$COREPACK_ENV_FILE"; printf 'token=%s\\n' "$NPM_TOKEN"; } > "$(dirname "$0")/record"`, (stubDir) => {
    const worktree = path.join(stubDir, "worktree");
    const other = path.join(stubDir, "other");
    mkdirSync(worktree);
    mkdirSync(other);
    writeFileSync(path.join(other, "marker"), "");
    writeFileSync(path.join(worktree, "pnpm-lock.yaml"), "lock-1");
    symlinkSync(other, path.join(worktree, "node_modules"));
    const record = () => readFileSync(path.join(stubDir, "record"), "utf8").trim().split("\n");
    const args = "install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile";

    // The helper must set CI itself, also on a runner that already exports CI=true.
    const realCi = process.env.CI;
    const realToken = process.env.NPM_TOKEN;
    const realInstallEnv = process.env.DEV_LOOPS_INSTALL_ENV;
    process.env.CI = "0";
    process.env.NPM_TOKEN = "leak-marker";
    delete process.env.DEV_LOOPS_INSTALL_ENV;
    try {
      assert.deepEqual(defaultInstallDeps(worktree), { ok: true });
    } finally {
      if (realCi === undefined) delete process.env.CI;
      else process.env.CI = realCi;
      if (realToken === undefined) delete process.env.NPM_TOKEN;
      else process.env.NPM_TOKEN = realToken;
      if (realInstallEnv !== undefined) process.env.DEV_LOOPS_INSTALL_ENV = realInstallEnv;
    }
    assert.deepEqual(record(), [`${args} --ignore-workspace`, realpathSync(worktree), "true", "0", "token="]);
    assert.equal(existsSync(path.join(worktree, "node_modules")), false);
    assert.equal(existsSync(path.join(other, "marker")), true);

    writeFileSync(path.join(worktree, "pnpm-workspace.yaml"), "packages: []\n");
    assert.deepEqual(defaultInstallDeps(worktree), { ok: true });
    assert.equal(record()[0], args);
  });
});

test("ensureDeps: a failed pnpm install reports the stdout tail when stderr is empty and warns naming pnpm", () => {
  withStubPnpm("echo 'ERR_PNPM_OUTDATED_LOCKFILE  Cannot install'; exit 1", (stubDir) => {
    writeFileSync(path.join(stubDir, "pnpm-lock.yaml"), "lock-1");
    const realWrite = process.stderr.write;
    let stderr = "";
    process.stderr.write = (chunk) => { stderr += chunk; return true; };
    try {
      assert.deepEqual(ensureDeps(stubDir), { ran: true, ok: false, exitCode: 1, reason: `ERR_PNPM_OUTDATED_LOCKFILE  Cannot install${INSTALL_ENV_HINT}` });
    } finally {
      process.stderr.write = realWrite;
    }
    assert.equal(stderr, `[worktree-deps] WARN pnpm install failed (continuing): ERR_PNPM_OUTDATED_LOCKFILE  Cannot install${INSTALL_ENV_HINT}\n`);
  });
});

test("pnpm: a matching stamp behind a node_modules link neither skips the install nor gets deleted", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "worktree-deps-link-"));
  try {
    const worktree = path.join(dir, "worktree");
    const other = path.join(dir, "other");
    mkdirSync(worktree);
    mkdirSync(other);
    writeFileSync(path.join(worktree, "pnpm-lock.yaml"), "lock-1");
    const stamp = path.join(other, ".dev-loops-deps-stamp");
    writeFileSync(stamp, depsFingerprint(worktree));
    for (const run of [refreshDepsIfChanged, ensureDeps]) {
      rmSync(path.join(worktree, "node_modules"), { recursive: true, force: true });
      symlinkSync(other, path.join(worktree, "node_modules"));
      let installs = 0;
      assert.equal(run(worktree, () => { installs += 1; return { ok: true }; }).ran, true);
      assert.equal(installs, 1);
      // The stamp content alone cannot show a delete that was written back through the link.
      assert.equal(lstatSync(path.join(worktree, "node_modules")).isSymbolicLink(), false);
      assert.equal(readFileSync(stamp, "utf8"), depsFingerprint(worktree));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("both lockfiles: bun wins and a changed pnpm-lock.yaml triggers no install", () => {
  const dir = setup();
  const record = path.join(dir, "args.txt");
  const stub = path.join(dir, "stub-bun.sh");
  writeFileSync(stub, `#!/bin/sh\nprintf '%s ' "$@" > "${record}"\n`);
  chmodSync(stub, 0o755);
  writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lock-1");
  const realBin = process.env.BUN_BIN;
  process.env.BUN_BIN = stub;
  try {
    assert.equal(ensureDeps(dir).ok, true);
    assert.equal(readFileSync(record, "utf8").trim(), "install --frozen-lockfile --ignore-scripts");
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "lock-2");
    assert.equal(refreshDepsIfChanged(dir, () => assert.fail("pnpm-lock.yaml is not in the bun fingerprint")).ran, false);
  } finally {
    if (realBin === undefined) delete process.env.BUN_BIN;
    else process.env.BUN_BIN = realBin;
    rmSync(dir, { recursive: true, force: true });
  }
});
