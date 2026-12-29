#!/usr/bin/env node
/**
 * Records the shell of every command before the first conversion to the runner (issue 4622): exit code and
 * output for --help, a wrong option, each option without its value, each boolean option with =false and each
 * missing required option. The slice that empties the runner's exception list deletes this script and record.
 *
 * Usage: node test/tools/record-command-shells.mjs [--out <file>]
 *
 * Safety: the commands run from a disposable copy of this checkout, each in a new empty repository, inside a
 * macOS sandbox that denies the network, Mach service lookups, reads below the real HOME, writes outside the
 * run directory and signals to other processes. No token variable is passed on. It is not part of CI.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { listHelpScripts, LIBRARY_MODULES } from "../../scripts/docs/lint-command-usage.mts";
import { isDirectCliRun } from "../../scripts/lib/direct-run.mts";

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
  "scripts/github/create-pr.mjs": "most calls stop at the pre-PR review record check, and past that check the command calls gh to create the PR",
  "scripts/loop/claude-launch.mjs": "passes a wrong option on to claude and starts it",
  "scripts/pages/build-state-atlas.mjs": "library, no command line entry",
  "scripts/pages/render-article.mjs": "on the record base, --help and a wrong option wrote the articles",
  "scripts/release/assemble-changelog-fragments.mjs": "library, no command line entry",
  "scripts/release/build-packages.mjs": "on the record base, --help built the packages",
});

/** Commands whose output follows the tree or the installed tools; only the exit code is recorded. */
export const CODE_ONLY = Object.freeze({
  "scripts/docs/validate-changelog-completeness.mjs": "reads the changelog and the history",
  "scripts/docs/validate-decision-records.mjs": "counts the decision records",
  "scripts/docs/validate-rule-ownership.mjs": "counts the rules",
  "scripts/github/lint-workflows.mjs": "reports tool and workflow state",
  "scripts/loop/print-gates.mjs": "prints the gate settings",
});

/** Single calls that do not run, with the reason. */
export const SKIPPED_CALLS = Object.freeze({
  "scripts/projects/reorder-queue-item.mjs": { "--repo o/r --project 1": "without --item the command calls gh for the board before it checks the option" },
});

const REPO = "--repo <owner/name>";
const PR = `${REPO} --pr <number>`;
const SUB_ISSUE = `${REPO} --issue <number>`;
const PROJECT = `${REPO} --project <number|id|board-uri>`;
/** Subcommand prefix to its required options. Each listed command also records its bare --help and wrong option. */
export const SUBCOMMANDS = Object.freeze({
  "scripts/github/gh-read.mjs": {
    "pr-list": REPO, "pr-diff": `${PR}`, "pr-commits": PR, comments: SUB_ISSUE, comment: `${REPO} --comment-id <n>`,
    timeline: SUB_ISSUE, runs: REPO, run: `${REPO} --run <id>`, "run-jobs": `${REPO} --run <id>`,
    "search-issues": `${REPO} --query <q>`, milestones: REPO, labels: REPO, release: `${REPO} --tag <tag>`, repo: REPO,
    collaborators: REPO, "branch-protection": `${REPO} --branch <b>`, rulesets: REPO, viewer: "", "rate-limit": "",
  },
  "scripts/github/manage-sub-issues.mjs": {
    list: SUB_ISSUE, add: `${SUB_ISSUE} --child <number>`, reorder: `${SUB_ISSUE} --order <n1,n2>`, verify: `${SUB_ISSUE} --expected <n1,n2>`,
  },
  "scripts/github/milestone.mjs": { create: `${REPO} --title <t>`, edit: `${REPO} --milestone <number>` },
  "scripts/loop/pr-runner-coordination.mjs": { status: PR, claim: PR, takeover: PR, assert: PR, release: PR, handoff: PR },
  "scripts/loop/spec-context.mjs": { "changed-paths": "--base <ref> --head <ref>" },
  "scripts/loop/steer-loop.mjs": {
    submit: `${PR} --kind stop_at_next_safe_gate --directive <text> --seq <n>`, status: PR, promote: `${PR} --loop-state no_pr`,
  },
  "scripts/loop/usability-judge.mjs": { brief: "--run-dir <p>", write: "--repo-root <p> --run-dir <p> --input <p> --costs <p> --pr <n>" },
  "scripts/loop/usability-report.mjs": { brief: "--repo-root <p> --flow <name> --goal <text>", write: "--run-dir <p> --persona <id> --input <p>" },
  "scripts/projects/reorder-queue-item.mjs": { "move-to-top 1": PROJECT, "move-after 1 2": PROJECT, "order 1 2": PROJECT, "by-priority": REPO },
});

/**
 * Required options of calls without a subcommand that the help text does not show: commands that also run
 * without a subcommand, and commands whose help is missing or shows the required input in brackets. Every
 * other command of SUBCOMMANDS refuses a call without a subcommand, so that pass records no option.
 */
export const BARE_FORMS = Object.freeze({
  "scripts/github/merge-pr.mjs": `${PR} --human-approved-by <login>`,
  "scripts/github/verify-fresh-review-context.mjs": "--prefix-hash <sha256>",
  "scripts/loop/detect-refinement-grill-state.mjs": "--input <path>",
  "scripts/loop/detect-reviewer-loop-state.mjs": "--input <path>",
  "scripts/loop/spec-context.mjs": `${REPO} --issue <number> --content-file <path>`,
  "scripts/projects/add-queue-item.mjs": `${PROJECT} --item <number>`,
  "scripts/projects/sync-item-status.mjs": `${REPO} --item <number> --to-column <name>`,
  "scripts/projects/reorder-queue-item.mjs": `${PROJECT} --item <number>`,
  "scripts/release/resolve-npm-dist-tag.mjs": "--version <v>",
});

/** Options of the commands that neither call parseArgs nor print a help text. */
const EXPLICIT_OPTIONS = Object.freeze({
  "scripts/release/assert-core-dependency-version.mjs": [["release-version", "string"], ["manifest", "string"], ["lockfile", "string"]],
  "scripts/release/resolve-npm-dist-tag.mjs": [["version", "string"]],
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

const OPTION = /--([A-Za-z0-9][\w-]*)(?:[ =](<[^>]*>(?: <number>)?|[^\s<>()[\]|-][^\s()[\]]*))?/gu;
// Stands for `|` inside `<...>`, so a placeholder is not read as an alternative group.
const PIPE = "\u0001";

/** The synopsis forms of a help text, without prose groups. */
export function usageForms(help) {
  const lines = help.split("\n");
  const start = lines.findIndex((line) => line.startsWith("Usage:"));
  if (start < 0) return [];
  const forms = [lines[start].slice("Usage:".length).trim()].filter(Boolean);
  for (const line of lines.slice(start + 1)) {
    const next = line.trim().replace(/^or: /u, "");
    if (!forms.length) {
      if (next) forms.push(next);
      continue;
    }
    if (!next || !/^\s/u.test(line)) break;
    if (next.startsWith(`${forms[0].split(" ")[0]} `)) forms.push(next);
    // A continuation starts with an option, a group or a pipe; an option followed by two words is a sentence.
    else if (/^(?:-|\[|\(|\|)/u.test(next) && !/^--[\w-]+(?: +[a-z]+){2}/u.test(next)) forms[forms.length - 1] += ` ${next}`;
    else break;
  }
  // A further synopsis can follow prose, directly under its own unindented heading.
  const command = `${forms[0]?.split(" ")[0]} `;
  for (let i = start + 2; i < lines.length; i++) {
    const next = lines[i].trim();
    if (/^\S.*:$/u.test(lines[i - 1]) && /^\s/u.test(lines[i]) && next.startsWith(command) && !forms.includes(next)) forms.push(next);
  }
  return forms.map((form) => form.replace(/<[^>]*>/gu, (value) => value.replaceAll("|", PIPE)).replace(/\([^()]*[,:;] [^()]*\)/gu, " "));
}

/** `{ name: value placeholder or null }` of the options in the first synopsis form of a help text, outside `[...]`. */
export function requiredOptions(help) {
  let form = usageForms(help)[0] ?? "";
  for (let previous; previous !== form;) {
    previous = form;
    // Of an alternative group, the first member is the required one. A group without a pipe only loses its parentheses.
    form = form.replace(/\[[^[\]]*\]/gu, " ").replace(/\(([^()|]*)(?:\|[^()]*)?\)/gu, "$1");
  }
  const required = {};
  for (const [, name, value] of form.matchAll(OPTION)) {
    if (!Object.hasOwn(required, name)) required[name] = value?.replaceAll(PIPE, "|") ?? null;
  }
  return required;
}

/** `[name, type]` of every option that the synopsis forms and the option lines of a help text name. */
export function helpOptions(help) {
  const optionLines = help.split("\n").map((line) => /^\s+(?:-\w, )?(--[\w-]+(?: <[^>]*>)?)/u.exec(line)?.[1] ?? "");
  const options = new Map();
  for (const [, name, value] of [...usageForms(help), ...optionLines].join("\n").matchAll(OPTION)) {
    if (!options.has(name)) options.set(name, value ? "string" : "boolean");
  }
  return [...options];
}

/** A value that passes a shape check: the point of a call is the missing option, not the value. */
export function dummyValue(name, placeholder) {
  if (name === "gate") return "draft_gate";
  // wait-for-gate-units refuses a relative --artifact before it checks for --after.
  if (name === "artifact") return "/missing-artifact";
  if (name === "head" || /sha|40-hex/iu.test(`${name} ${placeholder}`)) return "0".repeat(40);
  if (!placeholder.startsWith("<")) return placeholder.split("|")[0];
  // Two arguments, separated by a space.
  if (placeholder === "<pr|issue> <number>") return "pr 1";
  if (placeholder === "<iso>") return "2026-01-01T00:00:00Z";
  if (/owner|repo.*\//u.test(placeholder)) return "o/r";
  const [first] = placeholder.slice(1, -1).split("|");
  if (/^(?:n\d*(?:,.*)?|number|pr|pr-number|issue|id|ms|seconds)$/iu.test(first)) return "1";
  // The option name keeps two path values apart.
  return placeholder.includes("|") ? first : `missing-${name}`;
}

/** The argument lists to record for one command or subcommand. `options` holds `[name, type]` pairs. */
export function callsOf(help, options, { prefix = [], synopsis } = {}) {
  const forms = synopsis === undefined ? usageForms(help) : [synopsis];
  const requiredSets = forms.map((form) => requiredOptions(`Usage: x ${form}`));
  // Without a required option, `=false` could start the real operation. With several usage forms no option is surely required.
  const refusable = forms.length === 1 && Object.keys(requiredSets[0]).length > 0;
  const calls = [["--help"], [WRONG_OPTION]];
  for (const [name, type] of options) {
    if (name === "help") continue;
    if (type === "string") calls.push([`--${name}`]);
    else if (refusable) calls.push([`--${name}=false`]);
  }
  for (const required of requiredSets) {
    for (const missing of Object.keys(required)) {
      calls.push(Object.entries(required).filter(([name]) => name !== missing).flatMap(([name, value]) => (value === null ? [`--${name}`] : [`--${name}`, ...dummyValue(name, value).split(" ")])));
    }
  }
  return [...new Map(calls.map((args) => [args.join(" "), [...prefix, ...args]])).values()];
}

/** Replaces run-specific and private values, longest first, then the user name as a whole word. */
export function scrub(text, replacements, user) {
  let out = text;
  for (const [value, placeholder] of [...replacements].sort((a, b) => b[0].length - a[0].length)) out = out.replaceAll(value, placeholder);
  return out
    .replace(new RegExp(`\\b${user.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`, "gu"), "<user>")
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
    // No command reaches the keychain or another system service.
    "(deny mach-lookup)",
    `(deny file-read-data (subpath ${quote(realpathSync(os.userInfo().homedir))}))`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${quote(runDir)}) (literal "/dev/null"))`,
    // All commands share the copy, so no command may change what the next one reads.
    `(deny file-write* (subpath ${quote(toolchain)}))`,
    "(deny signal)",
    "(allow signal (target same-sandbox))",
  ].join("");
}

/** Refuses to record when the sandbox lets a write, a read of HOME or a connection through. */
async function assertIsolated(profile, outsideFile) {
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
  if (!denied("/bin/ls", [os.userInfo().homedir])) throw new Error("the sandbox allows a read of HOME");
  // A local listener, so that an offline host cannot pass the probe.
  const server = net.createServer().listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const connect = ["-z", "-G", "2", "127.0.0.1", String(server.address().port)];
    execFileSync("/usr/bin/nc", connect, { stdio: "ignore", timeout: TIMEOUT_MS });
    if (!denied("/usr/bin/nc", connect)) throw new Error("the sandbox allows a connection");
  } finally {
    server.close();
  }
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
  const name = rel.replace(/\.mts$/u, ".mjs");
  const dir = path.join(runDir, String(index));
  const repo = path.join(dir, "repo");
  for (const sub of ["repo", "home", "tmp"]) mkdirSync(path.join(dir, sub), { recursive: true });
  const env = childEnv(dir, bin);
  const git = (...args) => execFileSync(path.join(bin, "git"), args, { cwd: repo, env, timeout: TIMEOUT_MS });
  git("init", "--quiet", "--initial-branch=main");
  // Many commands read the trust settings of the default branch before they parse, so it must resolve. It holds no file.
  git("-c", "user.name=record", "-c", "user.email=record@example.invalid", "commit", "--quiet", "--allow-empty", "--message=empty");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const before = snapshot(repo);
  const user = os.userInfo();
  const replacements = [[toolchain, "<root>"], [dir, "<run>"], [runDir, "<run>"], [user.homedir, "<home>"], [os.hostname(), "<host>"]];
  const run = (args) => new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, path.join(bin, "node"), `--import=data:text/javascript,${encodeURIComponent(OPTION_PRELOAD)}`, path.join(toolchain, rel), ...args],
      { cwd: repo, env, timeout: TIMEOUT_MS, killSignal: "SIGKILL", detached: true });
    const output = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"]) child[stream].setEncoding("utf8").on("data", (chunk) => { output[stream] += chunk; });
    child.on("error", reject);
    // A command can leave a process of its own behind.
    child.on("exit", () => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ } });
    child.on("close", (code, signal) => resolve({ code: code ?? signal, stdout: scrub(output.stdout, replacements, user.username), stderr: scrub(output.stderr, replacements, user.username) }));
    child.stdin.end();
  });
  const calls = {};
  const subcommands = SUBCOMMANDS[name];
  const bare = BARE_FORMS[name];
  const passes = [{ prefix: [], synopsis: bare },...Object.entries(subcommands ?? {}).map(([sub, synopsis]) => ({ prefix: sub.split(" "), synopsis }))];
  for (const pass of passes) {
    rmSync(env.OPTION_LOG, { force: true });
    const help = await run([...pass.prefix, "--help"]);
    const wrong = await run([...pass.prefix, WRONG_OPTION]);
    const logged = readOr(env.OPTION_LOG).split("\n").filter(Boolean).map((line) => line.split(" "));
    // A parser without parseArgs declares nothing, so the help text is always merged in. The declared type wins.
    // A command that refuses to run without a subcommand has no options of its own.
    const options = subcommands && !pass.prefix.length && !bare ? []: [...new Map([...helpOptions(help.stdout), ...(EXPLICIT_OPTIONS[name] ?? []), ...logged])];
    const text = help.stdout.trimEnd();
    for (const args of callsOf(help.stdout, options, pass)) {
      if (Object.hasOwn(SKIPPED_CALLS[name] ?? {}, args.join(" "))) continue;
      const own = args.slice(pass.prefix.length).join(" ");
      const result = own === "--help" ? help : own === WRONG_OPTION ? wrong : await run(args);
      // The help text is stored once.
      if (result !== help && text) for (const stream of ["stdout", "stderr"]) result[stream] = result[stream].replaceAll(text, "<help>").replaceAll(JSON.stringify(text).slice(1, -1), "<help>");
      calls[args.join(" ")] = result;
    }
  }
  const problems = [];
  if (snapshot(repo) !== before) problems.push("changed the repository");
  if (readOr(env.GH_STUB_LOG)) problems.push(`called ${readOr(env.GH_STUB_LOG).trim()}`);
  if (readOr(env.DEVLOOPS_GH_CALL_LOG)) problems.push(`logged ${readOr(env.DEVLOOPS_GH_CALL_LOG).trim()}`);
  for (const [args, { code, stdout, stderr }] of Object.entries(calls)) {
    if (typeof code !== "number") problems.push(`${args}: no exit code (${code})`);
    if (/EPERM|operation not permitted|ENOTFOUND/iu.test(`${stdout}${stderr}`)) problems.push(`${args}: the sandbox stopped it`);
    if (Object.hasOwn(CODE_ONLY, name)) calls[args] = { code };
  }
  return { name, calls, problems };
}

async function record() {
  if (process.platform !== "darwin") throw new Error("recording needs sandbox-exec of macOS");
  const setup = prepare();
  try {
    const profile = sandboxProfile(setup.runDir, setup.toolchain);
    await assertIsolated(profile, `${setup.runDir}-outside`);
    const commands = listCommands().filter((rel) => !Object.hasOwn(EXCEPTIONS, rel.replace(/\.mts$/u, ".mjs")));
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

if (isDirectCliRun(import.meta.url)) {
  // Strict: an unknown option or a missing value must not replace the committed record.
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const results = await record();
  const problems = results.flatMap(({ name, problems }) => problems.map((problem) => `${name}: ${problem}`));
  if (problems.length) {
    process.stderr.write(`No record written. Fix the isolation or add a named exception:\n${problems.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    // A command keeps its `.mjs` name; the file that ran may be the `.mts` source.
    const commands = Object.fromEntries(results.map(({ name, calls }) => [name, calls]));
    const out = path.resolve(values.out ??path.join(ROOT, RECORD_PATH));
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify({ exceptions: EXCEPTIONS, libraries: LIBRARY_MODULES, codeOnly: CODE_ONLY, skippedCalls: SKIPPED_CALLS, commands }, null, 1)}\n`);
    process.stdout.write(`Recorded ${results.length} commands, ${results.reduce((sum, { calls }) => sum + Object.keys(calls).length, 0)} calls, ${Object.keys(EXCEPTIONS).length} exceptions.\n`);
  }
}
