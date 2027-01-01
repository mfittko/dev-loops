/**
 * Gives the fake GitHub to a command that a test starts as a process. `githubPreloadEnv` returns the
 * environment of that process, and this module installs the fake there. The CI and issue reads answer
 * from the `gh` stub at `ghPath`, never from a `gh` found on PATH.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { installGhBridge } from "./_github-fake.mjs";

const STUB_ENV = "DEV_LOOPS_FAKE_GH";

const added = (options, flag) => `${(options ?? "").replace(` ${flag}`, "")} ${flag}`;

// shortcut: Bun splits BUN_OPTIONS at spaces; quote the path when a checkout path has one.
export const githubPreloadEnv = (ghPath, env = process.env) => ({
  ...env,
  // The client uses a fake `fetch` only in test mode.
  NODE_ENV: "test",
  [STUB_ENV]: ghPath,
  NODE_OPTIONS: added(env.NODE_OPTIONS, `--import=${import.meta.url}`),
  BUN_OPTIONS: added(env.BUN_OPTIONS, `--preload=${fileURLToPath(import.meta.url)}`),
});

/** A `runChild` of the `gh` stub at `ghPath`; `env` is the environment of a stub that reads one. */
export const runGhStub = (ghPath, env) => async (_command, args, _env, input) => {
  const { status, stdout, stderr } = spawnSync(ghPath, args, { env, input, encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  return { code: status, stdout, stderr };
};

if (process.env[STUB_ENV]) installGhBridge(runGhStub(process.env[STUB_ENV]));
