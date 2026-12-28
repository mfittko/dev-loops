#!/usr/bin/env node
/**
 * Records the shell of every command before the first conversion to the runner (issue 4622): exit code and
 * output for --help, a wrong option, each option without its value, each boolean option with =false and each
 * missing required option. The slice that empties the runner's exception list deletes this script and record.
 *
 * Usage: node test/tools/record-command-shells.mjs [--out <file>] [--only <substring>]
 *
 * Safety: the commands run from a disposable copy of this checkout, each in a new empty repository, inside a
 * macOS sandbox that denies the network, reads below the real HOME, writes outside the run directory and
 * signals to other processes. No token variable is passed on. It is not part of CI.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listHelpScripts, LIBRARY_MODULES } from "../../scripts/docs/lint-command-usage.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url)).replace(/\/$/u, "");
export const RECORD_PATH = "test/fixtures/recorded/command-shells.json";
// The runner slices outside the command catalog.
const OTHER_DIRS = ["scripts/claude", "scripts/docs", "scripts/efficiency", "scripts/pages", "scripts/release", "scripts/security"];
const WRONG_OPTION = "--no-such-option";
const TIMEOUT_MS = 20_000;
const JOBS = 6;

/** Commands that do not run, with the reason. */
export const EXCEPTIONS = Object.freeze({
  "scripts/docs/docs-validators.mjs": "--help runs all validators, among them the help sweep of every command",
  "scripts/docs/lint-command-usage.mjs": "--help runs every other command",
  "scripts/loop/claude-launch.mjs": "passes a wrong option on to claude and starts it",
  "scripts/pages/build-state-atlas.mjs": "library, no command line entry",
  "scripts/pages/render-article.mjs": "--help and a wrong option write the articles",
  "scripts/release/assemble-changelog-fragments.mjs": "library, no command line entry",
  "scripts/release/build-packages.mjs": "--help builds the packages",
});

/** Records each parseArgs call of the command: name and type of every declared option. */
const OPTION_PRELOAD = `import fs from "node:fs";
import util from "node:util";
import { syncBuiltinESMExports } from "node:module";
const { parseArgs } = util;
util.parseArgs = (config) => {
  for (const [name, { type }] of Object.entries(config?.options ?? {})) fs.appendFileSync(process.env.OPTION_LOG, name + " " + type + "\\n");
  return parseArgs(config);
};
syncBuiltinESMExports();`;

/** `{ name: value placeholder or null }` of the options in the first synopsis form of a help text, outside `[...]`. */
export function requiredOptions(help) {
  const lines = help.split("\n");
  const start = lines.findIndex((line) => line.startsWith("Usage:"));
  if (start < 0) return {};
  let form = lines[start].slice("Usage:".length).trim();
  for (const line of lines.slice(start + 1)) {
    const next = line.trim();
    if (!form) form = next;
    // A continuation line is indented and starts with an option, a group or a pipe.
    else if (/^\s/u.test(line) && /^(?:-|\[|\(|\|)/u.test(next)) form += ` ${next}`;
    else break;
  }
  for (let previous; previous !== form;) {
    previous = form;
    form = form.replace(/\[[^[\]]*\]/gu, " ");
  }
  // Of an alternative group, the first member is the required one.
  form = form.replace(/\(([^()|]*)\|[^()]*\)/gu, "$1");
  return Object.fromEntries([...form.matchAll(/--([A-Za-z0-9][\w-]*)(?:[ =](<[^>]*>|[^\s<>()|-][^\s()]*))?/gu)].map(([, name, value]) => [name, value ?? null]));
}

/** A value that passes a shape check: the point of a call is the missing option, not the value. */
function dummyValue(placeholder) {
  const text = placeholder.replace(/[<>]/gu, "");
  if (/owner|repo.*\//u.test(text)) return "o/r";
  if (/^(?:n|number|pr|pr-number|issue|ms|seconds)$/iu.test(text)) return "1";
  if (text.includes("|")) return text.split("|")[0];
  return "missing-value";
}

/** The argument lists to record for one command. `options` holds `[name, type]` pairs. */
export function callsOf(help, options) {
  const required = requiredOptions(help);
  const calls = [["--help"], [WRONG_OPTION]];
  for (const [name, type] of options) {
    if (name === "help") continue;
    if (type === "string") calls.push([`--${name}`]);
    // Without a required option, `=false` could start the real operation.
    else if (Object.keys(required).length) calls.push([`--${name}=false`]);
  }
  for (const missing of Object.keys(required)) {
    calls.push(Object.entries(required).filter(([name]) => name !== missing).flatMap(([name, value]) => (value === null ? [`--${name}`] : [`--${name}`, dummyValue(value)])));
  }
  return [...new Map(calls.map((args) => [args.join(" "), args])).values()];
}

/** Replaces run-specific and private values, longest first. */
export function scrub(text, replacements) {
  let out = text;
  for (const [value, placeholder] of [...replacements].sort((a, b) => b[0].length - a[0].length)) out = out.replaceAll(value, placeholder);
  return out
    .replace(/\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d(?:[.-]\d+)?Z/gu, "<time>")
    .replace(/Node\.js v\d+\.\d+\.\d+/gu, "Node.js <version>");
}

function listCommands() {
  const other = OTHER_DIRS.flatMap((dir) => readdirSync(path.join(ROOT, dir))
    .filter((name) => /\.m[jt]s$/u.test(name) && !name.startsWith("_"))
    .map((name) => `${dir}/${name}`));
  return [...listHelpScripts({ root: ROOT }), ...other].filter((rel) => !LIBRARY_MODULES.includes(rel.replace(/\.mts$/u, ".mjs"))).sort();
}

/** Path to content hash of every file below `dir`. */
function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().map((name) => {
    const file = path.join(dir, name);
    return `${name} ${statSync(file, { throwIfNoEntry: false })?.isFile() ? createHash("sha256").update(readFileSync(file)).digest("hex") : ""}`;
  }).join("\n");
}

function sandboxProfile(runDir, toolchain) {
  const quote = (value) => JSON.stringify(value);
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(deny file-read-data (subpath ${quote(realpathSync(os.homedir()))}))`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${quote(runDir)}) (literal "/dev/null"))`,
    // All commands share the copy, so no command may change what the next one reads.
    `(deny file-write* (subpath ${quote(toolchain)}))`,
    "(deny signal)",
    "(allow signal (target same-sandbox))",
  ].join("");
}

/** Refuses to record when the sandbox lets a write, a read of HOME or a connection through. */
function assertIsolated(profile, outsideFile) {
  const denied = (command, args) => {
    try {
      execFileSync("/usr/bin/sandbox-exec", ["-p", profile, command, ...args], { stdio: "ignore", timeout: TIMEOUT_MS });
      return false;
    } catch {
      return true;
    }
  };
  execFileSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/true"], { timeout: TIMEOUT_MS });
  if (!denied("/usr/bin/touch", [outsideFile]) || existsSync(outsideFile)) throw new Error("the sandbox allows a write outside the run directory");
  if (!denied("/bin/ls", [os.homedir()])) throw new Error("the sandbox allows a read of HOME");
  if (!denied("/usr/bin/nc", ["-z", "-G", "2", "1.1.1.1", "443"])) throw new Error("the sandbox allows a connection");
}

/** A run directory with the copied checkout and a PATH that holds node, git and a `gh` that only records. */
function prepare() {
  const runDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "command-shells-")));
  const toolchain = path.join(runDir, "toolchain");
  const skipped = new Set([".git", "tmp", ".pi"].map((name) => path.join(ROOT, name)));
  cpSync(ROOT, toolchain, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: (source) => !skipped.has(source) });
  const bin = path.join(runDir, "bin");
  mkdirSync(bin);
  for (const tool of ["node", "git"]) symlinkSync(realpathSync(execFileSync("/usr/bin/which", [tool], { encoding: "utf8", timeout: TIMEOUT_MS }).trim()), path.join(bin, tool));
  writeFileSync(path.join(bin, "gh"), '#!/bin/sh\necho "gh $*" >> "$GH_STUB_LOG"\nexit 1\n', { mode: 0o755 });
  return { runDir, toolchain, bin };
}

/** The environment is built from nothing, so no token and no setting of this shell reaches a command. */
function childEnv(dir, bin) {
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: path.join(dir, "home"),
    TMPDIR: path.join(dir, "tmp"),
    GH_CONFIG_DIR: path.join(dir, "home", "gh"),
    LANG: "en_US.UTF-8",
    TZ: "UTC",
    // Turns the GitHub write guard on.
    NODE_ENV: "test",
    GIT_CONFIG_NOSYSTEM: "1",
    // A fixed date gives the empty commit the same hash in every run.
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    GH_STUB_LOG: path.join(dir, "gh-stub.log"),
    DEVLOOPS_GH_CALL_LOG: path.join(dir, "gh-calls.jsonl"),
    OPTION_LOG: path.join(dir, "options.log"),
  };
}

const readOr = (file, fallback = "") => (existsSync(file) ? readFileSync(file, "utf8") : fallback);

async function recordCommand(rel, index, { runDir, toolchain, bin, profile }) {
  const dir = path.join(runDir, String(index));
  const repo = path.join(dir, "repo");
  for (const name of ["repo", "home", "tmp"]) mkdirSync(path.join(dir, name), { recursive: true });
  const env = childEnv(dir, bin);
  const git = (...args) => execFileSync(path.join(bin, "git"), args, { cwd: repo, env, timeout: TIMEOUT_MS });
  git("init", "--quiet", "--initial-branch=main");
  // Many commands read the trust settings of the default branch before they parse, so it must resolve. It holds no file.
  git("-c", "user.name=record", "-c", "user.email=record@example.invalid", "commit", "--quiet", "--allow-empty", "--message=empty");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const before = snapshot(repo);
  const replacements = [[toolchain, "<root>"], [dir, "<run>"], [runDir, "<run>"], [os.homedir(), "<home>"], [os.userInfo().username, "<user>"], [os.hostname(), "<host>"]];
  const run = (args) => new Promise((resolve) => {
    const child = execFile("/usr/bin/sandbox-exec", ["-p", profile, path.join(bin, "node"), `--import=data:text/javascript,${encodeURIComponent(OPTION_PRELOAD)}`, path.join(toolchain, rel), ...args],
      { cwd: repo, env, encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL", detached: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // A command can leave a process of its own behind.
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
        resolve({ code: error ? error.code ?? error.signal : 0, stdout: scrub(stdout, replacements), stderr: scrub(stderr, replacements) });
      });
    child.stdin.end();
  });
  const help = await run(["--help"]);
  await run([WRONG_OPTION]);
  const options = [...new Set(readOr(env.OPTION_LOG).split("\n").filter(Boolean))].map((line) => line.split(" "));
  // A parser without parseArgs declares nothing; its help text names the options.
  if (!options.length) {
    for (const [, name, value] of help.stdout.matchAll(/^\s+(?:-\w, )?--([A-Za-z0-9][\w-]*)( <[^>]*>)?/gmu)) options.push([name, value ? "string" : "boolean"]);
  }
  const calls = {};
  for (const args of callsOf(help.stdout, options)) {
    const result = args[0] === "--help" ? help : await run(args);
    // The help text is stored once.
    if (result !== help && help.stdout) for (const stream of ["stdout", "stderr"]) result[stream] = result[stream].replaceAll(help.stdout.trimEnd(), "<help>").replaceAll(JSON.stringify(help.stdout.trimEnd()).slice(1, -1), "<help>");
    calls[args.join(" ")] = result;
  }
  const problems = [];
  if (snapshot(repo) !== before) problems.push("changed the repository");
  if (readOr(env.GH_STUB_LOG)) problems.push(`called ${readOr(env.GH_STUB_LOG).trim()}`);
  if (readOr(env.DEVLOOPS_GH_CALL_LOG)) problems.push(`logged ${readOr(env.DEVLOOPS_GH_CALL_LOG).trim()}`);
  for (const [args, { code, stdout, stderr }] of Object.entries(calls)) {
    if (typeof code !== "number") problems.push(`${args}: no exit code (${code})`);
    if (/EPERM|operation not permitted|ENOTFOUND/iu.test(`${stdout}${stderr}`)) problems.push(`${args}: the sandbox stopped it`);
  }
  return { rel, calls, problems };
}

async function record({ only = "" } = {}) {
  if (process.platform !== "darwin") throw new Error("recording needs sandbox-exec of macOS");
  const setup = prepare();
  try {
    const profile = sandboxProfile(setup.runDir, setup.toolchain);
    assertIsolated(profile, `${setup.runDir}-outside`);
    const commands = listCommands().filter((rel) => rel.includes(only) && !Object.hasOwn(EXCEPTIONS, rel.replace(/\.mts$/u, ".mjs")));
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: JOBS }, async () => {
      while (next < commands.length) {
        const index = next++;
        results[index] = await recordCommand(commands[index], index, { ...setup, profile });
      }
    }));
    return results;
  } finally {
    rmSync(setup.runDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const flag = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
  const results = await record({ only: flag("--only") });
  const problems = results.flatMap(({ rel, problems }) => problems.map((problem) => `${rel}: ${problem}`));
  if (problems.length) {
    process.stderr.write(`No record written. Fix the isolation or add a named exception:\n${problems.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    // A command keeps its `.mjs` name; the file that ran may be the `.mts` source.
    const commands = Object.fromEntries(results.map(({ rel, calls }) => [rel.replace(/\.mts$/u, ".mjs"), calls]));
    const out = path.resolve(flag("--out") ?? path.join(ROOT, RECORD_PATH));
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ exceptions: EXCEPTIONS, commands }, null, 1)}\n`);
    process.stdout.write(`Recorded ${results.length} commands, ${Object.keys(EXCEPTIONS).length} exceptions.\n`);
  }
}
