/**
 * Gives the fake GitHub to a command that a test starts as a process: `githubPreloadEnv` returns the
 * environment, and this module installs the fake there. The data is read from a JSON file at each request,
 * in the shape of `githubReadRoutes` or of the state of `installFakeGh`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { githubReadRoutes, installFakeGitHub } from "./_github-fake.mjs";

const DATA_ENV = "DEV_LOOPS_FAKE_GITHUB";

/**
 * The environment of a child process whose GitHub reads answer from `data`. `data` is written into `dir`,
 * or names an existing JSON file.
 */
export function githubPreloadEnv(data, { dir, env = process.env } = {}) {
  let file = data;
  if (typeof data !== "string") {
    file = path.join(dir, "github-reads.json");
    writeFileSync(file, JSON.stringify(data));
  }
  return { ...env, [DATA_ENV]: file, NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --import=${import.meta.url}`.trim() };
}

// The state of `installFakeGh` holds one pull request and its checks.
const fromState = (data) => (data.threads
  ? { repo: data.repo, pr: data.pr, checkRuns: data.checks, rollup: data.checks.map((check) => check.name), issues: data.issues ?? [] }
  : data);

if (process.env[DATA_ENV]) {
  installFakeGitHub(() => githubReadRoutes(fromState(JSON.parse(readFileSync(process.env[DATA_ENV], "utf8")))));
}
