#!/usr/bin/env bun
// Which cases of one test file detect a change that no other case detects. A person runs it; no CI job does.
// The last removal slice of the test cuts deletes this file.
import { spawn, spawnSync } from "node:child_process";
import { constants, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { ASYNC_CONTEXT_ENV_MARKERS, CLAUDE_HARNESS_MARKER } from "@dev-loops/core/loop/run-context";
import ts from "typescript";

import { scrubGitEnv } from "../../scripts/github/_patch-id.mjs";
import { checkCoreResolutionBeforeImport, resolveBunCommand } from "../../scripts/run-bun-test.mts";

const USAGE = `Usage: bun test/tools/case-value.mjs <test-file> <module> [--report] [--jobs <n>]
Run from the checkout root. Changes go to a temporary copy, never to the checkout.
  --report    run the held-out half of the changes. Use the default half while you edit cases.
  --jobs      parallel test runs (default 2; other work shares this computer)
`;

const SK = ts.SyntaxKind;
const SWAP = new Map([
  [SK.EqualsEqualsEqualsToken, "!=="], [SK.ExclamationEqualsEqualsToken, "==="],
  [SK.LessThanToken, "<="], [SK.LessThanEqualsToken, "<"], [SK.GreaterThanToken, ">="], [SK.GreaterThanEqualsToken, ">"],
  [SK.AmpersandAmpersandToken, "||"], [SK.BarBarToken, "&&"],
  [SK.PlusToken, "-"], [SK.MinusToken, "+"],
]);

function changesOf(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const changes = [];
  const add = (kind, node, to) => {
    const start = node.getStart(source);
    const at = source.getLineAndCharacterOfPosition(start);
    changes.push({ kind, start, end: node.end, to, where: `${at.line + 1}:${at.character + 1}`, from: text.slice(start, node.end).replaceAll(/\s+/g, " ").slice(0, 60) });
  };
  const visit = (node) => {
    const condition = ts.isIfStatement(node) ? node.expression : ts.isConditionalExpression(node) ? node.condition : null;
    if (condition) for (const to of ["true", "false"]) add("condition", condition, to);
    if (ts.isBinaryExpression(node) && SWAP.has(node.operatorToken.kind)) add("operator", node.operatorToken, SWAP.get(node.operatorToken.kind));
    // Swapping `??` for `||` inside a chain is a syntax error, so keep the left operand instead.
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === SK.QuestionQuestionToken) add("operator", node, node.left.getText(source));
    if (ts.isPrefixUnaryExpression(node) && node.operator === SK.ExclamationToken) add("operator", node, node.operand.getText(source));
    if (ts.isThrowStatement(node)) add("throw", node, ";");
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      for (const argument of node.arguments ?? []) if (argument.getText(source) !== "undefined") add("argument", argument, "undefined");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return changes;
}

const unescapeXml = (value) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

function parseCases(xml) {
  return [...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(([, attributes, body = ""]) => {
    const value = (name) => unescapeXml(attributes.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? "");
    return { name: `${[value("classname"), value("name")].filter(Boolean).join(" > ")} (line ${value("line")})`, failed: /<(failure|error)\b/.test(body) };
  });
}

const running = new Set();
const killGroup = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };

// One `bun test` run in a copy, in its own process group so that a time limit or a stop also ends its children.
function runCases(copy, testFile, limit, env) {
  const report = path.join(copy.scratch, "junit.xml");
  rmSync(copy.scratch, { recursive: true, force: true });
  mkdirSync(copy.scratch);
  return new Promise((resolve, reject) => {
    const child = spawn(resolveBunCommand(),
      ["test", `./${testFile}`, `--timeout=${Math.ceil(limit / 2)}`, "--reporter=junit", `--reporter-outfile=${report}`],
      { cwd: copy.root, env: { ...env, TMPDIR: copy.scratch }, stdio: "ignore", detached: true });
    running.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(child); }, limit);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      killGroup(child);
      running.delete(child);
      let cases = [];
      try { cases = parseCases(readFileSync(report, "utf8")); } catch (error) { if (error.code !== "ENOENT") return reject(error); }
      resolve({ code, timedOut, cases });
    });
  });
}

function makeCopy(root, work, index) {
  const copy = { root: path.join(work, `copy-${index}`), scratch: path.join(work, `scratch-${index}`) };
  const skipped = new Set([".git", "tmp", "worktrees", path.join(".claude", "worktrees")].map((name) => path.join(root, name)));
  // verbatimSymlinks keeps the relative workspace links inside the copy.
  cpSync(root, copy.root, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: (source) => !skipped.has(source) });
  const init = spawnSync("git", ["init", "--quiet", copy.root], { env: cleanEnv(), encoding: "utf8", timeout: 30_000 });
  if (init.status !== 0) throw new Error(`git init failed: ${init.error?.message ?? init.stderr}`);
  return copy;
}

function cleanEnv() {
  const env = scrubGitEnv(process.env);
  for (const name of [...ASYNC_CONTEXT_ENV_MARKERS, CLAUDE_HARNESS_MARKER]) delete env[name];
  // A changed module can reach the real `gh`; an invalid token beats a stored login, so no live request authenticates.
  env.GH_TOKEN = "invalid-case-value-token";
  return env;
}

function insideRoot(root, file) {
  const relative = path.relative(root, realpathSync(path.resolve(root, file)));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${file} must be a file inside the current directory`);
  return relative;
}

const positive = (value, name) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`--${name} must be a positive integer\n${USAGE}`);
  return number;
};

function report({ testFile, moduleFile, half, total, results, broken }) {
  const sole = new Map();
  const undetected = [];
  const unattributed = [];
  for (const { change, failed, timedOut, code } of results) {
    const line = `  ${moduleFile}:${change.where} ${change.kind} \`${change.from}\` -> \`${change.to}\``;
    if (failed.length === 1) sole.set(failed[0], [...(sole.get(failed[0]) ?? []), line]);
    else if (failed.length === 0 && !timedOut && code === 0) undetected.push(line);
    else if (failed.length === 0) unattributed.push(`${line} (${timedOut ? "time limit" : "run failed"})`);
  }
  const list = (lines) => lines.length ? lines.join("\n") : "  none";
  return [
    `${testFile} against ${moduleFile}: ${results.length} of ${total} changes (${half} half), ${results.length - undetected.length} detected`,
    `Cases that alone detect a change (${sole.size}):\n${list([...sole].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, lines]) => `  ${name}\n${lines.map((line) => `  ${line}`).join("\n")}`))}`,
    `Changes that no case detects (${undetected.length}):\n${list(undetected)}`,
    `Changes detected by no single case, the run ended first (${unattributed.length}):\n${list(unattributed)}`,
    ...(broken.length ? [`Ignored, fail without a change (${broken.length}):\n${list(broken.map((name) => `  ${name}`))}`] : []),
  ].join("\n\n");
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { report: { type: "boolean" }, jobs: { type: "string", default: "2" }, help: { type: "boolean" } } });
  if (values.help) return process.stdout.write(USAGE);
  if (positionals.length !== 2) throw new Error(USAGE);
  const jobs = positive(values.jobs, "jobs");
  const root = realpathSync(process.cwd());
  const [testFile, moduleFile] = positionals.map((file) => insideRoot(root, file));
  const original = readFileSync(path.join(root, moduleFile), "utf8");
  const all = changesOf(moduleFile, original);
  const changes = all.filter((_, index) => index % 2 === (values.report ? 1 : 0));

  const work = realpathSync(mkdtempSync(path.join(tmpdir(), "case-value-")));
  const cleanup = () => { for (const child of running) killGroup(child); rmSync(work, { recursive: true, force: true }); };
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => { cleanup(); process.exit(code); });
  try {
    const env = cleanEnv();
    const copies = Array.from({ length: Math.min(jobs, changes.length || 1) }, (_, index) => makeCopy(root, work, index));
    // A linked module would send the writes outside the copy.
    for (const copy of copies) insideRoot(copy.root, moduleFile);
    // An absolute node_modules link would load the original module.
    const core = checkCoreResolutionBeforeImport(copies[0].root);
    if (!core.ok) throw new Error(core.message);
    const started = Date.now();
    const baseline = await runCases(copies[0], testFile, 600_000, env);
    if (!baseline.cases.some((entry) => !entry.failed)) throw new Error(`no case of ${testFile} passes in the unchanged copy (exit ${baseline.code})`);
    const broken = baseline.cases.filter((entry) => entry.failed).map((entry) => entry.name);
    const limit = (Date.now() - started) * 3 + 5000;
    process.stderr.write(`${changes.length} changes to run, ${limit} ms each, ${copies.length} in parallel\n`);

    const results = [];
    let next = 0;
    await Promise.all(copies.map(async (copy) => {
      while (next < changes.length) {
        const index = next++;
        const change = changes[index];
        writeFileSync(path.join(copy.root, moduleFile), original.slice(0, change.start) + change.to + original.slice(change.end));
        const { code, timedOut, cases } = await runCases(copy, testFile, limit, env);
        const failed = [...new Set(cases.filter((entry) => entry.failed && !broken.includes(entry.name)).map((entry) => entry.name))];
        // With cases that fail anyway, a non-zero exit alone proves no detection.
        // A run without any case result has ended early, also at exit code 0. A run with fewer results keeps its exit code.
        const short = cases.length < baseline.cases.length;
        results[index] = { change, failed, timedOut, code: short ? code || (cases.length ? 0 : 1) : code === baseline.code && cases.length === baseline.cases.length ? 0 : code };
        process.stderr.write(".");
      }
    }));
    process.stderr.write("\n");
    process.stdout.write(`${report({ testFile, moduleFile, half: values.report ? "held-out" : "working", total: all.length, results, broken })}\n`);
  } finally {
    cleanup();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
