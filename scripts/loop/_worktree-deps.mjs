// Dependency refresh for a worktree. Imports only node builtins so resolve-pr-conflicts works when node_modules is stale.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const NO_LOCKFILE = "no bun.lock or pnpm-lock.yaml";

// The first present lockfile decides the package manager.
function findLockfile(dir) {
  return ["bun.lock", "pnpm-lock.yaml"].find((name) => existsSync(path.join(dir, name)));
}

// pnpm writes through a linked node_modules into the link target, and a stamp there is not this worktree's.
function dropPnpmModulesLink(dir) {
  if (findLockfile(dir) !== "pnpm-lock.yaml") return;
  const modules = path.join(dir, "node_modules");
  if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);
}

// Fail-soft frozen install in a worktree without its own node_modules so it never resolves packages from the main
// checkout's stale node_modules. No lifecycle script and no .pnpmfile.cjs of the checked-out content runs.
export function defaultInstallDeps(cwd) {
  const pnpm = findLockfile(cwd) === "pnpm-lock.yaml";
  let bin = process.env.BUN_BIN || "bun";
  let args = ["install", "--frozen-lockfile", "--ignore-scripts"];
  let env = process.env;
  if (pnpm) {
    dropPnpmModulesLink(cwd);
    bin = "pnpm";
    args = ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts", "--ignore-pnpmfile"];
    // Without an own workspace file pnpm would install into an ancestor checkout's workspace.
    if (!existsSync(path.join(cwd, "pnpm-workspace.yaml"))) args.push("--ignore-workspace");
    // Without CI=true and a TTY, pnpm can prompt, install nothing and exit 0.
    // A Corepack shim would load .corepack.env of the checked-out content and could run a tarball it names.
    env = { ...process.env, CI: "true", COREPACK_ENV_FILE: "0" };
  }
  const r = spawnSync(bin, args, { cwd, env, timeout: 300000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status === null && r.signal) return { ok: false, reason: `${pnpm ? "pnpm" : "bun"} install terminated by ${r.signal}` };
  if (r.status === 0) return { ok: true };
  // pnpm prints its errors on stdout.
  const output = (r.stderr ?? "").trim() || (pnpm ? (r.stdout ?? "").trim() : "");
  return { ok: false, exitCode: r.status, reason: output.split("\n").slice(-3).join(" | ") };
}

// Fingerprint of everything that decides node_modules: the lockfile and each workspace package.json.
export function depsFingerprint(worktreePath) {
  const files = [path.join(worktreePath, findLockfile(worktreePath) ?? "bun.lock"), path.join(worktreePath, "package.json")];
  const packagesDir = path.join(worktreePath, "packages");
  if (existsSync(packagesDir)) {
    for (const name of readdirSync(packagesDir).sort()) files.push(path.join(packagesDir, name, "package.json"));
  }
  const hash = createHash("sha256");
  for (const file of files) if (existsSync(file)) hash.update(`${path.relative(worktreePath, file)}\0`).update(readFileSync(file)).update("\0");
  return hash.digest("hex");
}

export const DEPS_STAMP = path.join("node_modules", ".dev-loops-deps-stamp");

function warn(message) {
  process.stderr.write(`[worktree-deps] WARN ${message}\n`);
}

// Runs the install only when the lockfile or a workspace package.json differs from the stamp written by the last
// successful install here. A missing or unreadable stamp counts as changed, so a worktree that predates the stamp installs once.
export function refreshDepsIfChanged(worktreePath, installDeps = defaultInstallDeps) {
  if (!findLockfile(worktreePath)) return { ok: true, ran: false, reason: NO_LOCKFILE };
  try {
    dropPnpmModulesLink(worktreePath);
    if (readFileSync(path.join(worktreePath, DEPS_STAMP), "utf8") === depsFingerprint(worktreePath)) return { ok: true, ran: false, reason: "deps unchanged" };
  } catch {
    // unreadable stamp or fingerprint, or a link that stays: fall through to ensureDeps, which reports the failure
  }
  return ensureDeps(worktreePath, installDeps);
}

// Never throws: a filesystem error becomes a stderr WARN and `stampWritten: false`.
export function ensureDeps(worktreePath, installDeps = defaultInstallDeps) {
  try {
    const lockfile = findLockfile(worktreePath);
    if (!lockfile) return { ok: true, ran: false, reason: NO_LOCKFILE };
    let fingerprint;
    try {
      fingerprint = depsFingerprint(worktreePath);
    } catch (err) {
      warn(`deps fingerprint failed (continuing): ${err?.message ?? err}`);
    }
    dropPnpmModulesLink(worktreePath);
    try {
      rmSync(path.join(worktreePath, DEPS_STAMP), { force: true }); // only a completed install may leave a stamp
    } catch (err) {
      warn(`stale deps stamp not removed (continuing): ${err?.message ?? err}`); // the stamp write below then fails and reports stampWritten false
    }
    let result;
    try {
      result = installDeps(worktreePath) ?? { ok: false, reason: "installDeps returned nothing" };
    } catch (err) {
      result = { ok: false, reason: err?.message ?? String(err) };
    }
    if (!result.ok) {
      // The pnpm flags vary and isolate the install, so no copyable command is printed for pnpm.
      warn(`${lockfile === "pnpm-lock.yaml" ? "pnpm install" : "bun install --frozen-lockfile --ignore-scripts"} failed (continuing): ${result.reason ?? ""}`);
      return { ran: true, ...result };
    }
    if (result.ran === false) return { ran: true, ...result }; // a no-op installer leaves node_modules unchanged, so it earns no stamp
    if (fingerprint === undefined) return { ran: true, ...result, stampWritten: false };
    try {
      mkdirSync(path.join(worktreePath, "node_modules"), { recursive: true });
      writeFileSync(path.join(worktreePath, DEPS_STAMP), fingerprint);
    } catch (err) {
      warn(`deps stamp not written (continuing): ${err?.message ?? err}`);
      return { ran: true, ...result, stampWritten: false };
    }
    return { ran: true, ...result };
  } catch (err) {
    warn(`deps refresh failed (continuing): ${err?.message ?? err}`);
    return { ran: false, ok: false, reason: err?.message ?? String(err), stampWritten: false };
  }
}
