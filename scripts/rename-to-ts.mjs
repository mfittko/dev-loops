#!/usr/bin/env node
// Renames the `.mjs` sources of a folder to `.mts` and lets the paths that open them follow.
// Temporary: it is deleted at the v2 cutover.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { shellQuote } from "./_cli-primitives.mts";
import { isDirectCliRun } from "./lib/direct-run.mts";
import { gitEnvNoDirOverrides } from "./loop/_repo-root-resolver.mts";

const EXCEPTIONS_FILE = "scripts/rename-to-ts-exceptions.json";
const USAGE = `Usage: rename-to-ts.mjs <folder>... [--root <repo>]
       rename-to-ts.mjs --check <base> [--root <repo>]
Renames each tracked .mjs source under <folder> to .mts, except tests, vendored files and the files in
${EXCEPTIONS_FILE}, and rewrites import paths, joined paths and direct calls. A second run changes nothing.
--check compares each renamed file with <base> without types and exits 1 on a difference or when it compares no file.`;

const REWRITABLE_RE = /\.(?:mjs|mts|js|ts|md)$|(?:^|\/)(?:package|tsconfig[^/]*)\.json$|^\.devloops$|^\.github\/workflows\/|^\.githooks\//u;
// Generated mirrors, history (decision records are superseded, never rewritten), the finding-the-flow notes (their paths
// are pinned to commit 9b5f988e), and the workflow that runs the default branch.
const NEVER_REWRITE_RE = /^\.claude\/|^CHANGELOG\.md$|^changes\/|^docs\/decisions\/|^docs\/presentations\/finding-the-flow-|^\.github\/workflows\/gate-evidence\.yml$|\/vendor\//u;
const COMMAND_FILE_RE = /(?:^|\/)package\.json$|^\.devloops$|^\.github\/workflows\/|^\.githooks\//u;

function git(root, args) {
  return execFileSync("git", args, { cwd: root, env: gitEnvNoDirOverrides(), encoding: "utf8",stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, timeout: 60_000 });
}
const lsFiles = (root, ...paths) => git(root, ["ls-files", "-z", "--", ...paths]).split("\0").filter(Boolean);
const toMts = (file) => file.replace(/\.mjs$/u, ".mts");

/** `text` of the tracked file `file`, with every path to a moved `.mjs` file pointing at its `.mts` file. */
function rewritePaths(root, file, text) {
  const dir = path.dirname(path.join(root, file));
  const moved = (base, target) => {
    const found = path.resolve(base, target);
    return !existsSync(found) && existsSync(toMts(found));
  };
  // Relative paths: imports, `new URL`, markdown links, package exports.
  let next = text.replace(/(?<=["'`(<])\.{1,2}\/[\w./-]*?\.mjs\b/gu, (spec) => (moved(dir, spec) ? toMts(spec) : spec));
  // Joined paths: the string segments at the end of a `join` or `resolve` call.
  next = next.replace(/\b(?:join|resolve)\((?:[^()]|\([^()]*\))*\)/gu, (call) =>
    call.replace(/(?:["'][^"'\n]*["']\s*,\s*)*["'][^"'\n]*\.mjs["']/gu, (run) => {
      const tail = path.posix.join(...[...run.matchAll(/["']([^"'\n]*)["']/gu)].map((part) => part[1]));
      return moved(root, tail) || moved(dir, tail) ? run.replace(/\.mjs(?=["']$)/u, ".mts") : run;
    }));
  // A source file of core is named by its real file.
  next = next.replace(/packages\/core\/(?:src|bin)\/[\w./-]*?\.mjs\b/gu, (name) => (moved(root, name) ? toMts(name) : name));
  // Direct calls in command files; in code and text the `.mjs` path stays the name of a command.
  if (COMMAND_FILE_RE.test(file)) {
    next = next.replace(/(?<=\b(?:node|bun)(?:\s+--?[\w=-]+)*\s+)[\w./-]+\.mjs\b/gu, (name) =>
      (moved(root, name) || moved(dir, name) ? toMts(name) : name));
  }
  return next;
}

export function renameFolders(root, folders) {
  const exceptions = new Set(JSON.parse(readFileSync(path.join(root, EXCEPTIONS_FILE), "utf8")));
  git(root, ["ls-files", "--error-unmatch", "--", ...folders]);
  const renamed = lsFiles(root, ...folders).filter((file) =>
    file.endsWith(".mjs") && !file.endsWith(".test.mjs") && !/(?:^|\/)(?:test|vendor)\//u.test(file) && !exceptions.has(file));
  for (const file of renamed) git(root, ["mv", "--", file, toMts(file)]);
  const rewritten = [];
  for (const file of lsFiles(root).filter((name) => REWRITABLE_RE.test(name) && !NEVER_REWRITE_RE.test(name))) {
    const target = path.join(root, file);
    if (!existsSync(target)) continue;
    const text = readFileSync(target, "utf8");
    const next = rewritePaths(root, file, text);
    if (next === text) continue;
    writeFileSync(target, next);
    rewritten.push(file);
  }
  return { renamed, rewritten };
}

/** The renamed files whose JavaScript differs from `base`, apart from the extension in path strings. */
export function checkRenames(root, base) {
  const ts = createRequire(import.meta.url)("typescript");
  const compilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true };
  // Both sides go through the same printer, so only a change of the JavaScript differs.
  // Only an extension after a file name is a rewritten path; a bare `.mts` filter or regex is a change of behavior.
  const javascript = (source) => ts.transpileModule(source, { fileName: "source.mts", compilerOptions }).outputText.replace(/(?<=[\w-])\.mts\b/gu, ".mjs");
  git(root, ["rev-parse", "--verify", `${base}^{commit}`]);
  const inBase = new Set(git(root, ["ls-tree", "-r", "-z", "--name-only", base]).split("\0"));
  let checked = 0;
  const changed = [];
  for (const file of lsFiles(root, "*.mts")) {
    const old = file.replace(/\.mts$/u, ".mjs");
    if (!inBase.has(old) || existsSync(path.join(root, old))) continue;
    checked += 1;
    if (javascript(git(root, ["show", `${base}:${old}`])) !== javascript(readFileSync(path.join(root, file), "utf8"))) changed.push({ file, old });
  }
  return { checked, changed };
}

export function runCli(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { help: { type: "boolean", short: "h" }, check: { type: "string" }, root: { type: "string" } },
    allowPositionals: true,
  });
  if (values.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if ((values.check === undefined) === (positionals.length === 0)) throw new Error(`pass folders or --check <base>\n${USAGE}`);
  const root = git(path.resolve(values.root ?? "."), ["rev-parse", "--show-toplevel"]).trim();
  if (values.check === undefined) {
    const folders = positionals.map((folder) => path.resolve(values.root ?? ".", folder));
    const { renamed, rewritten } = renameFolders(root, folders);
    stdout.write(`renamed ${renamed.length} file(s), rewrote paths in ${rewritten.length} file(s)\n`);
    return 0;
  }
  const { checked, changed } = checkRenames(root, values.check);
  // The printed commands name the compared checkout, so they act on it from any directory.
  const git$ = `git -C ${shellQuote(root)}`;
  const script = `node ${shellQuote(fileURLToPath(import.meta.url))}`;
  for (const { file, old } of changed) {
    stderr.write(`${file}: its JavaScript differs from ${values.check}:${old}. Recovery: restore the file from the base and run the script again: `
      + `${git$} checkout ${shellQuote(values.check)} -- ${shellQuote(old)} && ${git$} rm -f -- ${shellQuote(file)} && ${script} --root ${shellQuote(root)} ${shellQuote(path.join(root, old))}\n`);
  }
  stdout.write(`checked ${checked} renamed file(s), ${changed.length} differ\n`);
  if (checked === 0) {
    stderr.write(`no renamed file to compare against ${values.check}. Recovery: pass the commit before the rename: ${script} --check <commit> --root ${shellQuote(root)}\n`);
  }
  return checked === 0 || changed.length > 0 ? 1 : 0;
}

if (isDirectCliRun(import.meta.url)) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
