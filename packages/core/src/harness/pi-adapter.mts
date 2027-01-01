import { execFileSync } from "node:child_process";
import { createHarnessAdapter } from "./adapter.mts";
import { gitEnvNoDirOverrides } from "../loop/git-env.mts";

/** The env vars and values by which the Pi runtime marks its own processes. */
export const INSIDE_PI_ENV = Object.freeze({ PI_SESSION: "1", PI_CODING_AGENT: "true" });

/**
 * Create the concrete Pi harness adapter.
 *
 * This is the only active adapter for #765. Future harnesses (Claude, etc.)
 * can implement the same interface without changing call sites.
 *
 * @param [options.cwd] - Override cwd (default: process.cwd()).
 * @param [options.env] - Override env (default: process.env).
 */
export function createPiAdapter({ cwd = process.cwd(), env = process.env } = {}) {
  function getRepoRoot() {
    try {
      return execFileSync("git", ["rev-parse", "--show-toplevel"], {
        cwd,
        env: gitEnvNoDirOverrides(env),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return cwd;
    }
  }

  function isInteractive() {
    if (env.PI_INTERACTIVE === "0") return false;
    if (env.PI_INTERACTIVE === "1") return true;
    if (env.CI === "true" || env.CI === "1") return false;
    return true;
  }

  function isInsidePi() {
    return Object.entries(INSIDE_PI_ENV).some(([name, value]) => env[name] === value) || typeof (globalThis as { pi?: unknown }).pi !== "undefined"; // cast: the Pi host sets this global, which no type declares
  }

  return createHarnessAdapter({
    getCwd: () => cwd,
    getEnv: () => env,
    isInteractive,
    isInsidePi,
    getRepoRoot,
  });
}
