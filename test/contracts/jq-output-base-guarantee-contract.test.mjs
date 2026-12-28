// #1071: --jq/--silent is a BASE-CLI GUARANTEE for every JSON-emitting
// dev-loops command, enforced via the single shared emit path in
// scripts/lib/jq-output.mjs (emitResult).
//
// This contract has two layers:
//
//   1. Structural, fully automatic discovery (fails closed on omission): glob
//      every script under scripts/ for the shape of a JSON-emitting direct-CLI
//      command (a direct-run guard + a JSON.stringify usage) and assert each
//      discovered file routes its output through the shared jq-output module —
//      directly, or transitively through scripts/refine/_refine-helpers.mjs's
//      shared writeCheckerOutput/parseCheckerCliArgs (used by the six refine
//      checker scripts). A file that is neither wired nor in the reasoned
//      EXCLUDED allowlist below fails the test — the omission is loud, not
//      silent. This is what would have caught the original gap
//      (sync-item-status.mjs rejecting --jq).
//
//   2. Behavioral spot-check: a handful of scripts that need no gh/network
//      access are actually invoked with `--jq .`, an invalid filter, and
//      `--silent`, asserting the exact exit-code contract documented in
//      scripts/lib/jq-output.mjs. This proves the wiring works end to end,
//      not just that the import is present.
//
// The jq-subset's own behavior (evaluateJqFilter, emitResult) is exhaustively
// unit-tested in test/loop/jq-output.test.mjs; this file only enforces that
// every command *uses* that shared contract.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "bun:test";

import { resolveScriptPath } from "../../scripts/lib/command-routes.mts";
import { commandName, isSourceModule, runNode, withFiles, withTempDir } from "../_helpers.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptsRoot = path.join(repoRoot, "scripts");

// A file is a "direct-CLI-run" script if it either guards its top-level side
// effect behind a direct-run-detection idiom (the shared isDirectCliRun
// helper, or an equivalent inline `process.argv[1] === ...` / `.includes(...)`
// check for older scripts) OR invokes an entrypoint UNCONDITIONALLY at the top
// level (`process.exit(main(...))`, `main().catch(...)`, `await main(...)`).
// The unconditional forms have no guard to key on, so an earlier guard-only
// heuristic silently missed them (#1071 draft-gate coverage finding: three
// JSON-to-stdout CLIs — headless-dev-loop, headless-info-smoke, run-queue —
// evaded discovery entirely). Under-inclusion is the real risk here (a
// regression sailing through), so we match both shapes.
const DIRECT_RUN_GUARD_RE =
  /isDirectCliRun\(import\.meta\.url\)|process\.argv\[1\][^\n]*fileURLToPath\(import\.meta\.url\)|process\.argv\[1\][^\n]*\.includes\(|process\.exit\(\s*main\(|^\s*(?:await\s+)?main\([^\n]*\)\s*\.\s*catch\(|^\s*(?:await\s+)?main\(process\.argv/m;

// A file is "JSON-emitting" if it constructs a JSON.stringify payload
// anywhere — broad and deliberately over-inclusive (a few false positives are
// fine; they just need a reasoned EXCLUDED entry below). Under-inclusion is
// the real risk (a regression sailing through silently), so this stays loose.
const JSON_STRINGIFY_RE = /JSON\.stringify/;

// A file is ALSO JSON-emitting if it delegates its whole CLI to the command
// shell `runCommandCli` in scripts/lib/jq-output.mjs: the shell prints the
// result and the error line, so such a file holds no literal `JSON.stringify`.
// Without this signal it would silently disappear from discovery.
const RUN_COMMAND_SHELL_RE = /runCommandCli/;

// Accepted "routes through the shared emit path" evidence: a direct import of
// jq-output.mjs (emitResult), or the refine checkers' shared
// _refine-helpers.mjs wrapper (which itself imports jq-output.mjs — verified
// below as its own assertion so that indirection can't silently rot).
const JQ_OUTPUT_REFERENCE_RE = /jq-output\.m[jt]s/;
const REFINE_HELPERS_REFERENCE_RE = /_refine-helpers\.m[jt]s/;

// Reasoned exclusions: JSON-emitting direct-CLI scripts that are
// intentionally NOT wired to the shared --jq/--silent contract. Every entry
// must name a concrete reason a maintainer can evaluate on sight — an empty
// or vague reason defeats the point of an explicit allowlist.
const EXCLUDED = new Map([
  [
    "github/pull-work-order.mjs",
    "Reviewer-facing pull: success prints the raw work-order text the reviewer executes, not a JSON result; only the refusal envelope is JSON, so a --jq filter has no success payload to apply to.",
  ],
  [
    "claude/generate-claude-assets.mjs",
    "Build tool for the Claude asset pipeline (npm run build:claude), not a dev-loop operator-facing command surfaced via the SKILL/agent verb set.",
  ],
  [
    "loop/inspect-run-viewer.mjs",
    "Long-running read-only dashboard server; its one startup JSON line is informational for a human opening a browser URL, not a \"read tool output\" result consumed by the loop/skill.",
  ],
  [
    "loop/pi-intercom-listener.mjs",
    "Long-running listener; stdout is a stream of JSON lines the orchestrator follows with its monitor tool, so there is no single tool result to filter with --jq.",
  ],
  [
    "repo-wiki.mjs",
    "Writes its JSON to a local stamp file (fs write), never to stdout — nothing for a caller to filter with --jq.",
  ],
  [
    "claude/headless-dev-loop.mjs",
    "Build/smoke harness for the Claude asset pipeline (dry-run command echo / spawn wrapper), not a dev-loop operator-facing command in the SKILL/agent verb set — same class as generate-claude-assets.mjs.",
  ],
  [
    "claude/headless-info-smoke.mjs",
    "CI smoke test that emits a single pass/fail status line for `dev-loops status`/`loop info`; not a loop-consumed 'read tool output' result surfaced via the skill.",
  ],
  [
    "loop/run-queue.mjs",
    "No-op command: it prints one constant pretty-printed result, not a --jq-consumed tool result. The live pickup path is `scripts/projects/resolve-active-board-item.mjs`.",
  ],
  [
    "github/create-pr.mjs",
    "Thin passthrough wrapper around `gh pr create`; its stdout IS gh's own PR URL, never a JSON tool-result to filter with --jq. The optional trailing board-enqueue line is an advisory side note appended for the issue-less lightweight path, not the command's queryable output.",
  ],
  [
    "generate-config-schema.mjs",
    "Derived-artifact checker (npm run schema:check): runs the generator with --check, which reads schemas/dev-loop-config.schema.json and compares it to the rendered content, exiting non-zero when stale; stdout is a one-line human status, never a JSON tool-result to filter with --jq — same class as claude/generate-claude-assets.mjs.",
  ],
  [
    "github/fetch-head-declared-keys.mjs",
    "Step of gate-evidence.yml: the workflow reads its one JSON line as data and writes it to $GITHUB_OUTPUT; no operator or agent calls it.",
  ],
  [
    "github/report-head-declared-keys.mjs",
    "Step of gate-evidence.yml, run without an install: the workflow reads its one JSON line as data and pipes it to jq; no operator or agent calls it.",
  ],
  [
    "loop/check-refusal-recovery.mjs",
    "CI checker: its contract is the exit code with a stderr violation list and a one-line stdout status; JSON.stringify only formats the committed baseline file under --write-baseline, so --jq/--silent have no tool-result payload to apply to.",
  ],
  [
    "pages/render-article.mjs",
    "Derived-artifact generator (npm run articles:render): emits HTML files; JSON.stringify appears only inside thrown error messages, and stdout is a one-line human status — nothing for a caller to filter with --jq.",
  ],
]);

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full)));
    } else if (isSourceModule(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

async function discoverJsonEmittingCliScripts(root = scriptsRoot) {
  const files = await walk(root);
  const candidates = [];
  for (const absPath of files) {
    const source = await readFile(absPath, "utf8");
    if (
      DIRECT_RUN_GUARD_RE.test(source) &&
      (JSON_STRINGIFY_RE.test(source) || RUN_COMMAND_SHELL_RE.test(source))
    ) {
      candidates.push({ absPath, relPath: commandName(path.relative(root, absPath)), source });
    }
  }
  return candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

test("discovery reports a JSON-emitting .mts script under its .mjs name", () =>
  withFiles({ "loop/x.mts": "if (isDirectCliRun(import.meta.url)) console.log(JSON.stringify({}));\n" }, async (root) => {
    assert.deepEqual((await discoverJsonEmittingCliScripts(root)).map(({ relPath }) => relPath), ["loop/x.mjs"]);
  }));

function routesThroughSharedEmitPath(source) {
  return JQ_OUTPUT_REFERENCE_RE.test(source) || REFINE_HELPERS_REFERENCE_RE.test(source);
}

test("discovery recognizes UNCONDITIONAL entrypoint idioms, not just guarded ones (#1071 coverage finding)", () => {
  // Guarded idioms (already covered) must still match.
  assert.match("if (isDirectCliRun(import.meta.url)) main();", DIRECT_RUN_GUARD_RE);
  // Unconditional idioms: these have no guard to key on and were the blind spot.
  assert.match("process.exit(main(process.argv.slice(2)));", DIRECT_RUN_GUARD_RE); // headless-*
  assert.match("main().catch((err) => { process.exit(1); });", DIRECT_RUN_GUARD_RE); // run-queue
  assert.match("await main(process.argv.slice(2));", DIRECT_RUN_GUARD_RE);
  // A pure library (function defs, no top-level entrypoint) must NOT match, so
  // the heuristic doesn't over-discover non-CLI modules.
  assert.doesNotMatch("export function main(argv) { return 0; }\n", DIRECT_RUN_GUARD_RE);
});

test("an import of a .mts output module counts as the shared emit path", () => {
  for (const source of ['import "../lib/jq-output.mts";', 'import "./_refine-helpers.mts";']) assert.ok(routesThroughSharedEmitPath(source), source);
});

test("_refine-helpers.mjs (the refine checkers' shared output wrapper) itself routes through jq-output.mjs", async () => {
  const helperSource = await readFile(
    resolveScriptPath("refine/_refine-helpers.mjs", scriptsRoot),
    "utf8",
  );
  assert.match(
    helperSource,
    JQ_OUTPUT_REFERENCE_RE,
    "_refine-helpers.mjs must import the shared jq-output module so every checker built on writeCheckerOutput inherits --jq/--silent",
  );
});

test("every JSON-emitting direct-CLI script routes through the shared jq-output emit path (or is a reasoned exclusion)", async () => {
  const candidates = await discoverJsonEmittingCliScripts();
  assert.ok(candidates.length > 20, `expected a substantial discovered set, got ${candidates.length} — discovery heuristic may be broken`);

  const missing = [];
  for (const { relPath, source } of candidates) {
    if (EXCLUDED.has(relPath)) continue;
    if (!routesThroughSharedEmitPath(source)) {
      missing.push(relPath);
    }
  }

  assert.deepEqual(
    missing,
    [],
    `JSON-emitting direct-CLI script(s) do not route through scripts/lib/jq-output.mjs and are not in the` +
      ` EXCLUDED allowlist (with a reason) in this test:\n  ${missing.join("\n  ")}\n` +
      `Fix: wire --jq/--silent via emitResult (see scripts/projects/list-queue-items.mjs), or add a` +
      ` reasoned EXCLUDED entry if this script is genuinely out of scope.`,
  );
});

test("the shared read-command shell keeps the migrated commands discovered (#2037: extraction cannot pass vacuously)", async () => {
  // view-issue/view-pr/list-issues delegate to runCommandCli and no longer
  // contain a literal JSON.stringify. This asserts the discovery signal above
  // still finds all three AND that each routes through the shared emit path —
  // so the consolidation cannot silently drop them from the base-guarantee set.
  const candidates = await discoverJsonEmittingCliScripts();
  const discovered = new Map(candidates.map((c) => [c.relPath, c.source]));
  for (const relPath of ["github/view-issue.mjs", "github/view-pr.mjs", "github/list-issues.mjs"]) {
    assert.ok(discovered.has(relPath), `${relPath} must still be discovered as a JSON-emitting direct-CLI command after the shared-shell extraction`);
    assert.ok(routesThroughSharedEmitPath(discovered.get(relPath)), `${relPath} must still route through the shared jq-output emit path`);
  }
});

test("every EXCLUDED entry is still a real, currently-discovered file (no stale allowlist entries)", async () => {
  const candidates = await discoverJsonEmittingCliScripts();
  const discovered = new Set(candidates.map((c) => c.relPath));
  const stale = [...EXCLUDED.keys()].filter((rel) => !discovered.has(rel));
  assert.deepEqual(stale, [], `stale EXCLUDED entries (no longer discovered as JSON-emitting direct-CLI scripts): ${stale.join(", ")}`);
});

// A command on the runner does no work before the output check, because its entry only calls
// runCommandCli. unconverted-commands.json lists the commands that are not on the runner yet;
// each conversion removes its files from it.
const UNCONVERTED = JSON.parse(readFileSync(path.join(repoRoot, "test/fixtures/recorded/unconverted-commands.json"), "utf8"));
const DECLARATIONS = [ts.isImportDeclaration, ts.isExportDeclaration, ts.isVariableStatement, ts.isFunctionDeclaration, ts.isInterfaceDeclaration, ts.isTypeAliasDeclaration];

// A top-level initializer runs on import, before the runner, so it may call only Object.*, new Map,
// new Set, the trim of a literal and the join of a named list (the usage texts). A function body
// does not run on import.
// Writes inside `parse` stay unchecked.
function callsOnImport(node) {
  if (ts.isFunctionLike(node)) return false;
  if (ts.isTaggedTemplateExpression(node)) return true;
  if (ts.isNewExpression(node) && !/^(?:Map|Set)$/u.test(node.expression.getText())) return true;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const allowed = ts.isPropertyAccessExpression(callee) && (callee.expression.getText() === "Object"
      || (callee.name.text === "trim" && (ts.isStringLiteralLike(callee.expression) || ts.isTemplateExpression(callee.expression)))
      || (callee.name.text === "join" && ts.isIdentifier(callee.expression)));
    if (!allowed) return true;
  }
  return ts.forEachChild(node, callsOnImport) ?? false;
}

function runnerProblems(source) {
  const file = ts.createSourceFile("command.mts", source, ts.ScriptTarget.Latest, true);
  const problems = [];
  let entry;
  for (const statement of file.statements) {
    if (ts.isIfStatement(statement) && statement.expression.getText() === "isDirectCliRun(import.meta.url)"
      && statement.thenStatement.getText() === "void runCli(process.argv.slice(2));" && !statement.elseStatement) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === "runCli") entry = statement;
    if (!DECLARATIONS.some((is) => is(statement))) problems.push("a statement outside the entry runs without the runner runCommandCli");
    if (ts.isVariableStatement(statement) && callsOnImport(statement)) problems.push("a top-level initializer calls code before the runner runCommandCli");
  }
  // A default value or a pattern of a parameter runs before the runner call.
  if (entry?.parameters.some((parameter) => parameter.initializer || !ts.isIdentifier(parameter.name))) {
    problems.push("runCli must take plain parameters, so nothing runs before the runner runCommandCli");
  }
  const body = entry?.body?.statements;
  if (body?.length !== 1 || !/^process\.exitCode = await runCommandCli\(\w+, argv, io\);$/u.test(body[0].getText())) {
    problems.push("runCli must only call the runner: process.exitCode = await runCommandCli(SHELL, argv, io);");
  }
  if (/\bemitResult\(|process\.stdout|console\.(?:log|info)\(/u.test(source)) problems.push("the result must be written by the runner runCommandCli only");
  return problems;
}

test("every command outside the unconverted list only calls the runner, and the list holds no stale entry", async () => {
  const commands = [];
  for (const absPath of await walk(scriptsRoot)) {
    const source = await readFile(absPath, "utf8");
    // A bare `main();` also starts a command.
    if (DIRECT_RUN_GUARD_RE.test(source) || /^main\(\);$/mu.test(source)) commands.push({ relPath: commandName(path.relative(scriptsRoot, absPath)), source });
  }
  assert.deepEqual(UNCONVERTED.filter((rel) => !commands.some((command) => command.relPath === rel)), []);
  const problems = commands.filter(({ relPath }) => !UNCONVERTED.includes(relPath))
    .flatMap(({ relPath, source }) => runnerProblems(source).map((problem) => `${relPath}: ${problem}`));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("a command that writes its result itself or changes a file before the runner call fails the check, which names the runner", () => {
  const command = (entry, operation = "") => `${operation}\nasync function runCli(argv, io) {\n  ${entry}\n}\nif (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));\n`;
  const call = "process.exitCode = await runCommandCli(SHELL, argv, io);";
  assert.deepEqual(runnerProblems(command(call)), []);
  for (const planted of [
    command(call, "function operate(result) { process.stdout.write(JSON.stringify(result)); }"),
    command(`writeFileSync("state", "1");\n  ${call}`),
    command(call, 'writeFileSync("state", "1");'),
    command(call, 'const state = writeFileSync("state", "1");'),
    command(call).replace("runCli(argv, io)", 'runCli(argv, io = writeFileSync("state", "1"))'),
  ]) {
    const problems = runnerProblems(planted);
    assert.equal(problems.length, 1, planted);
    assert.match(problems[0], /runner.*runCommandCli|runCommandCli/u);
  }
});

// --fields is part of the base guarantee: a script that accepts it through
// JQ_OUTPUT_PARSE_OPTIONS or matchJqOutputToken must pass it to every emitResult
// call, or the flag is parsed and then ignored (full JSON prints instead).
const FIELDS_FILE_RE = /JQ_OUTPUT_PARSE_OPTIONS|matchJqOutputToken/;

// Returns the argument text of each `emitResult(` call, by balanced-paren scan.
function emitResultCallTexts(source) {
  const calls = [];
  const callRe = /\bemitResult\(/g;
  let match;
  while ((match = callRe.exec(source)) !== null) {
    const lineStart = source.lastIndexOf("\n", match.index) + 1;
    if (/^\s*(\/\/|\*)/.test(source.slice(lineStart, match.index)) || /import\b/.test(source.slice(lineStart, match.index))) continue;
    let depth = 1;
    let i = match.index + match[0].length;
    let quote = null;
    for (; i < source.length && depth > 0; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
    }
    calls.push(source.slice(match.index, i));
  }
  return calls;
}

test("every emitResult call in a --fields-accepting script passes fields (or the file is a reasoned exclusion)", async () => {
  const files = (await walk(scriptsRoot)).filter((f) => commandName(path.relative(scriptsRoot, f)) !== "lib/jq-output.mjs");
  const missing = [];
  let checkedCalls = 0;
  for (const absPath of files) {
    const relPath = path.relative(scriptsRoot, absPath);
    const source = await readFile(absPath, "utf8");
    if (!FIELDS_FILE_RE.test(source)) continue;
    for (const call of emitResultCallTexts(source)) {
      checkedCalls += 1;
      if (/\bfields\b/.test(call)) continue;
      // An options object held in a variable counts when that variable carries fields.
      const ident = /,\s*(\w+)\s*\)$/.exec(call)?.[1];
      if (ident && new RegExp(`\\b${ident}\\s*=\\s*\\{[^}]*\\bfields\\b`).test(source)) continue;
      missing.push(`${relPath}: ${call.replace(/\s+/g, " ").slice(0, 100)}`);
    }
  }
  assert.ok(checkedCalls > 100, `expected over 100 discovered emitResult calls, got ${checkedCalls}`);
  assert.deepEqual(missing, [], `emitResult call(s) drop options.fields; add fields: options.fields:\n  ${missing.join("\n  ")}`);
});

test("runCommandCli passes fields", async () => {
  const shell = await readFile(path.join(scriptsRoot, "lib/jq-output.mts"), "utf8");
  const readShellCall = emitResultCallTexts(shell).find((call) => call.includes("jqRoot, strictPaths"));
  assert.match(readShellCall ?? "", /fields: options\.fields/);
});

// --- Behavioral spot-check: real subprocess invocations, no gh/network needed ---

describe("sync-item-status.mjs (the originally observed gap): --jq/--silent/invalid-filter map to the documented exit codes", () => {
  const scriptPath = path.join(scriptsRoot, "projects/sync-item-status.mjs");
  const argv = ["--repo", "owner/repo", "--item", "5", "--to-column", "Done"];
  // Empty child cwd skips board sync; the sentinel catches accidental gh calls
  // that the best-effort result's ok flag would otherwise hide.

  test("--help documents the shared flags (closes the observed gap)", async () => {
    const { code, stdout } = await runNode(scriptPath, ["--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /--jq <filter>/);
    assert.match(stdout, /--silent, -s/);
  });

  test("--jq filters the result and exits 0", async () => {
    await withTempDir(async (fixtureDir) => {
      const cwd = path.join(fixtureDir, "cwd");
      const marker = path.join(fixtureDir, "gh-called");
      await mkdir(cwd);
      await writeFile(path.join(fixtureDir, "gh"), '#!/bin/sh\n: > "$DEVLOOPS_GH_CALL_MARKER"\nexit 97\n', { mode: 0o755 });
      const env = { ...process.env, PATH: `${fixtureDir}${path.delimiter}${process.env.PATH ?? ""}`, DEVLOOPS_GH_CALL_MARKER: marker };
      const { code, stdout, stderr } = await runNode(scriptPath, [...argv, "--jq", ".ok"], { cwd, env });
      assert.equal(code, 0, stderr);
      assert.equal(stdout.trim(), "true");
      assert.equal(existsSync(marker), false, "unconfigured board sync must not invoke gh");
    });
  });

  test("--silent suppresses stdout and maps to exit code only", async () => {
    await withTempDir(async (fixtureDir) => {
      const cwd = path.join(fixtureDir, "cwd");
      const marker = path.join(fixtureDir, "gh-called");
      await mkdir(cwd);
      await writeFile(path.join(fixtureDir, "gh"), '#!/bin/sh\n: > "$DEVLOOPS_GH_CALL_MARKER"\nexit 97\n', { mode: 0o755 });
      const env = { ...process.env, PATH: `${fixtureDir}${path.delimiter}${process.env.PATH ?? ""}`, DEVLOOPS_GH_CALL_MARKER: marker };
      const { code, stdout } = await runNode(scriptPath, [...argv, "--silent"], { cwd, env });
      assert.equal(code, 0);
      assert.equal(stdout, "");
      assert.equal(existsSync(marker), false, "unconfigured board sync must not invoke gh");
    });
  });

  test("an invalid --jq filter fails closed: stderr + exit 2", async () => {
    await withTempDir(async (fixtureDir) => {
      const cwd = path.join(fixtureDir, "cwd");
      const marker = path.join(fixtureDir, "gh-called");
      await mkdir(cwd);
      await writeFile(path.join(fixtureDir, "gh"), '#!/bin/sh\n: > "$DEVLOOPS_GH_CALL_MARKER"\nexit 97\n', { mode: 0o755 });
      const env = { ...process.env, PATH: `${fixtureDir}${path.delimiter}${process.env.PATH ?? ""}`, DEVLOOPS_GH_CALL_MARKER: marker };
      const { code, stdout, stderr } = await runNode(scriptPath, [...argv, "--jq", "bogus!!"], { cwd, env });
      assert.equal(code, 2);
      assert.equal(stdout, "");
      assert.match(stderr, /--jq/);
      assert.equal(existsSync(marker), false, "unconfigured board sync must not invoke gh");
    });
  });
});

// --fields reaches the output for a read shell, a loop script and a projects script.
test("github/view-issue.mjs: --fields number prints only the number", async () => {
  const { runCli } = await import("../../scripts/github/view-issue.mjs");
  const { makeJsonGhStub } = await import("../_helpers.mjs");
  const { run } = makeJsonGhStub({ number: 1354, title: "t", body: "b", state: "OPEN" });
  const out = [];
  const code = await runCli(["--repo", "o/n", "--issue", "1354", "--fields", "number"], { run, stdout: { write: (s) => out.push(s) } });
  assert.equal(code, 0);
  assert.equal(out.join(""), "1354\n");
});

test("loop/checkpoint-contract.mjs and projects/sync-item-status.mjs: --fields prints only the requested field", async () => {
  await withTempDir(async (fixtureDir) => {
    const loop = await runNode(path.join(scriptsRoot, "loop/checkpoint-contract.mjs"), ["--state", "none", "--fields", "ok"], { cwd: fixtureDir });
    assert.equal(loop.code, 0, loop.stderr);
    assert.equal(loop.stdout, "true\n");
    const projects = await runNode(
      path.join(scriptsRoot, "projects/sync-item-status.mjs"),
      ["--repo", "owner/repo", "--item", "5", "--to-column", "Done", "--fields", "ok"],
      { cwd: fixtureDir },
    );
    assert.equal(projects.code, 0, projects.stderr);
    assert.equal(projects.stdout, "true\n");
  });
});

// A mutation wrapper must reject a bad --jq or --fields before its first gh call,
// so a late output error cannot make a caller retry a post that already happened.
const MUTATION_WRAPPERS = [
  ["github/create-issue.mjs", () => ["--repo", "o/n", "--title", "t", "--body", "b"]],
  ["github/comment-issue.mjs", () => ["--repo", "o/n", "--issue", "1", "--body", "b"]],
  ["github/reply-resolve-review-thread.mjs", (dir) => ["--repo", "o/n", "--pr", "1", "--comment-id", "1", "--thread-id", "T", "--body-file", path.join(dir, "body.md"), "--disposition", "rejected"]],
  ["github/reply-resolve-review-threads.mjs", () => ["--repo", "o/n", "--pr", "1", "--message", "m", "--disposition", "rejected"]],
  ["github/post-gate-findings.mjs", () => ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", "abc1234", "--findings", "[]"]],
  ["github/close-gate-findings.mjs", (dir) => ["--ledger", path.join(dir, "ledger.json")]],
  ["github/tick-verified-checkboxes.mjs", () => ["--repo", "o/n", "--pr", "1", "--verified", "x"]],
  ["github/edit-pr.mjs", () => ["--repo", "o/n", "--pr", "1", "--title", "t"]],
  ["github/merge-pr.mjs", () => ["--repo", "o/n", "--pr", "1", "--check"]],
  ["github/ready-for-review.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/request-copilot-review.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/convert-to-draft.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/upsert-checkpoint-verdict.mjs", () => ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", "a".repeat(40), "--verdict", "clean", "--findings-summary", "s", "--next-action", "n", "--inline-reason", "r"]],
  // Each of these mutation wrappers must also refuse a bad --jq or --fields
  // before its first gh call, not only after the gh write completes.
  ["github/edit-comment.mjs", () => ["--repo", "o/n", "--comment-id", "1", "--body", "b"]],
  ["github/create-label.mjs", () => ["--repo", "o/n", "--name", "test-label"]],
  ["github/rerun-failed-ci.mjs", () => ["--repo", "o/n", "--pr", "1", "--head-sha", "a".repeat(40)]],
  ["github/restore-ready.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/withdraw-copilot-review-request.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/edit-issue.mjs", () => ["--repo", "o/n", "--issue", "1", "--title", "t"]],
  ["github/manage-sub-issues.mjs", () => ["list", "--repo", "o/n", "--issue", "1"]],
  // Needs the confirmed --assign action flag to reach the gh pr edit call
  // (without --assign/--request-review the command stays in no-op offer mode).
  ["github/offer-human-handoff.mjs", () => ["--repo", "o/n", "--pr", "1", "--assign", "octocat"]],
  ["github/reconcile-draft-gate.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/reconcile-gate-evidence-status.mjs", () => ["--repo", "o/n", "--pr", "1"]],
  ["github/stage-reviewer-draft.mjs", (dir) => ["--repo", "o/n", "--pr", "1", "--review-file", path.join(dir, "review.json")]],
  // verify-fixer-disposition.mjs's main() runs preflightFieldsSpec/preflightJqFilter before
  // the only await that reads --fixer-plan (verifyFixerDisposition), so no fixer-plan.json
  // fixture is needed here: a bad --jq/--fields never reaches that read.
  ["github/verify-fixer-disposition.mjs", (dir) => ["--repo", "o/n", "--pr", "1", "--head-sha", "a".repeat(40), "--fixer-plan", path.join(dir, "fixer-plan.json")]],
  ["projects/add-queue-item.mjs", () => ["--repo", "o/n", "--item", "1"]],
  ["projects/move-queue-item.mjs", () => ["--repo", "o/n", "--item", "1", "--to-column", "Done"]],
  ["loop/copilot-pr-handoff.mjs", () => ["--pr", "1", "--repo", "o/n"]],
  // judge-pass.mjs's main() runs preflightFieldsSpec/preflightJqFilter before judgePassCli is
  // ever called, and --judge-plan is enforced only inside judgePassCli (verifyJudgeDelivery), so
  // this row needs no --judge-plan flag or findings/verdict-file fixtures.
  ["loop/judge-pass.mjs", () => ["--repo", "o/n", "--pr", "1", "--gate", "review", "--head-sha", "a".repeat(40), "--findings-file", "findings.json", "--judge-verdict", "verdict.json"]],
  ["loop/resolve-dev-loop-startup.mjs", () => ["--issue", "1"]],
  // ui-review-submit.mjs's main() runs preflightFieldsSpec/preflightJqFilter before the only
  // readFileSync of --summary-file, so no summary.md fixture is needed here.
  ["loop/ui-review-submit.mjs", (dir) => ["--pr", "1", "--head", "a".repeat(40), "--review-id", "1", "--author", "octocat", "--repo", "o/n", "--summary-file", path.join(dir, "summary.md")]],
];

for (const [relPath, buildArgs] of MUTATION_WRAPPERS) {
  for (const [label, extra] of [["an invalid --jq", ["--jq", "bogus!!"]], ["--fields a.b", ["--fields", "a.b"]]]) {
    test(`${relPath}: ${label} exits 2 before any gh call`, async () => {
      await withTempDir(async (fixtureDir) => {
        const marker = path.join(fixtureDir, "gh-called");
        await writeFile(path.join(fixtureDir, "gh"), '#!/bin/sh\n: > "$DEVLOOPS_GH_CALL_MARKER"\nexit 97\n', { mode: 0o755 });
        await writeFile(path.join(fixtureDir, "body.md"), "body\n");
        await writeFile(path.join(fixtureDir, "ledger.json"), "{}\n");
        // A board command resolves --project from .devloops tracker.board.number when
        // --project is absent, so it reaches gh instead of refusing INVALID_PROJECT first.
        await writeFile(path.join(fixtureDir, ".devloops"), "version: 1\ntracker:\n  board:\n    number: 3\n");
        await writeFile(path.join(fixtureDir, "review.json"), JSON.stringify({ event: "COMMENT", body: "b", headSha: "a".repeat(40) }));
        // The stub attestation lets a gh call reach the marker; every row must exit 2
        // before the stub is reached. For verify-fixer-disposition.mjs, judge-pass.mjs and
        // ui-review-submit.mjs, main's entry function fails at its --fixer-plan file read,
        // its --judge-plan requirement (verifyJudgeDelivery), or its --summary-file read,
        // each exiting 1 before the stub, so the exit-2 assertion still detects a missing
        // preflight for a different reason.
        const env = {
          ...process.env,
          PATH: `${fixtureDir}${path.delimiter}${process.env.PATH ?? ""}`,
          DEVLOOPS_GH_CALL_MARKER: marker,
          DEV_LOOPS_GH_STUB: "1",
        };
        const { code, stderr } = await runNode(path.join(scriptsRoot, relPath), [...buildArgs(fixtureDir), ...extra], { cwd: fixtureDir, env });
        assert.equal(code, 2, stderr);
        assert.equal(existsSync(marker), false, "the preflight must run before the first gh call");
      });
    });
  }
}

// A broader (but shallower) spot-check: --help documents the shared flags for
// a handful of scripts spanning different subsystems and argv styles
// (single-flag file input, git-backed, multi-subcommand). Deeper behavioral
// coverage (actual --jq/--silent invocation) lives in the dedicated tests
// below for a representative subset of these.
const HELP_DOCUMENTS_JQ_FLAGS_SCRIPTS = [
  "loop/checkpoint-contract.mjs",
  "loop/detect-tracker-first-loop-state.mjs",
  "loop/detect-tracker-pr-state.mjs",
  "loop/cleanup-worktree.mjs",
  "loop/inspect-run-viewer-ci-changes.mjs",
  "refine/validate-plan-file.mjs",
  "github/close-gate-findings.mjs",
];

for (const scriptRelPath of HELP_DOCUMENTS_JQ_FLAGS_SCRIPTS) {
  test(`${scriptRelPath}: --help documents the shared --jq/--silent flags`, async () => {
    const scriptPath = path.join(scriptsRoot, scriptRelPath);
    const { code, stdout } = await runNode(scriptPath, ["--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /--jq <filter>/);
    assert.match(stdout, /--silent, -s/);
  });
}

test("loop/checkpoint-contract.mjs: --jq filters the result and --silent maps to exit code, in a scratch cwd", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const scriptPath = path.join(scriptsRoot, "loop/checkpoint-contract.mjs");
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "checkpoint-contract-jq-"));
  try {
    const { code, stdout, stderr } = await runNode(scriptPath, ["--state", "none", "--jq", ".ok"], { cwd: tempDir });
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), "true");

    const silentResult = await runNode(scriptPath, ["--state", "none", "--silent"], { cwd: tempDir });
    assert.equal(silentResult.code, 0);
    assert.equal(silentResult.stdout, "");

    const invalidResult = await runNode(scriptPath, ["--state", "none", "--jq", "bogus!!"], { cwd: tempDir });
    assert.equal(invalidResult.code, 2);
    assert.match(invalidResult.stderr, /--jq/);
    // The --jq error names the rule ID so operators can trace it to the registry.
    assert.match(invalidResult.stderr, /BASE-JQ-OUTPUT-GUARANTEE/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("refine/validate-plan-file.mjs (a shared _refine-helpers.mjs checker): --json + --jq/--silent compose per the documented contract", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const scriptPath = path.join(scriptsRoot, "refine/validate-plan-file.mjs");
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "validate-plan-file-jq-"));
  try {
    const planPath = path.join(tempDir, "bad-plan.md");
    await writeFile(planPath, "# incomplete plan\n", "utf8");

    // Documented contract: --json alone always exits 0 (the verdict lives in
    // the payload), even though this plan is invalid.
    const jsonOnly = await runNode(scriptPath, ["--input", planPath, "--json"]);
    assert.equal(jsonOnly.code, 0);
    assert.equal(JSON.parse(jsonOnly.stdout.trim()).ok, false);

    // --jq .ok + --silent turns the real verdict into the exit code (1 = false).
    const jqSilent = await runNode(scriptPath, ["--input", planPath, "--json", "--jq", ".ok", "--silent"]);
    assert.equal(jqSilent.code, 1);
    assert.equal(jqSilent.stdout, "");

    const invalid = await runNode(scriptPath, ["--input", planPath, "--json", "--jq", "bogus!!"]);
    assert.equal(invalid.code, 2);
    assert.match(invalid.stderr, /--jq/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

// The commands that change files, branches or GitHub state outside a single gh write. Each row
// builds a state that the command changes when the output flags are valid (the control test).
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv, encoding: "utf8" });

async function initRepo(dir) {
  const origin = path.join(dir, "origin.git");
  const repo = path.join(dir, "repo");
  git(dir, "init", "--bare", "-b", "main", origin);
  git(dir, "clone", origin, repo);
  await writeFile(path.join(repo, ".gitignore"), "tmp/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  git(repo, "push", "origin", "HEAD:main");
  git(repo, "fetch", "origin");
  return repo;
}

const HEAD_SHA = "a".repeat(40);
const steerArgs = ["submit", "--run-id", "r", "--kind", "stop_at_next_safe_gate", "--directive", "d", "--seq", "1"];

const STATE_CHANGING_COMMANDS = [
  ["loop/resolve-pr-conflicts.mjs", "merge", async (dir) => {
    const repo = await initRepo(dir);
    git(repo, "checkout", "-b", "feature");
    git(repo, "commit", "--allow-empty", "-m", "feature");
    git(repo, "checkout", "main");
    git(repo, "commit", "--allow-empty", "-m", "base moved");
    git(repo, "push", "origin", "main");
    git(repo, "checkout", "feature");
    return ["--base", "main", "--repo-root", repo, "--no-verify"];
  }],
  ["github/write-gate-findings-log.mjs", "ledger write", async (dir) => {
    await initRepo(dir);
    return ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", HEAD_SHA, "--verdict", "clean", "--findings", "[]", "--execution-mode", "inline_single_agent", "--inline-reason", "r", "--tmp-root", path.join(dir, "out")];
  }],
  ["github/retire-gate-round.mjs", "sentinel move", async (dir) => {
    await mkdir(path.join(dir, "tmp"));
    await writeFile(path.join(dir, "tmp", `checkpoint-context-sentinel-draft-gate-x-${HEAD_SHA}.json`), "{}\n");
    return ["--gate", "draft_gate", "--head-sha", HEAD_SHA, "--reason", "r", "--no-findings-artifacts", "--tmp-root", path.join(dir, "tmp")];
  }],
  ["loop/run-post-merge-actions.mjs", "action run", async (dir) => {
    const repo = await initRepo(dir);
    await writeFile(path.join(repo, ".devloops"), "version: 1\npostMerge:\n  actions:\n    - name: mark\n      run: touch ran\n");
    return ["--repo-root", repo];
  }],
  ["loop/ensure-worktree.mjs", "worktree add", async (dir) => {
    const repo = await initRepo(dir);
    return ["--repo-root", repo, "--issue", "1"];
  }],
  ["loop/cleanup-worktree.mjs", "worktree remove", async (dir) => {
    const repo = await initRepo(dir);
    git(repo, "worktree", "add", "-b", "issue-1", path.join(repo, "tmp/worktrees/dev-loops/issue-1"));
    return ["--repo-root", repo, "--issue", "1"];
  }],
  ["loop/steer-loop.mjs", "submit", async () => steerArgs],
  ["loop/steer-loop.mjs", "promote", async (dir, scriptPath) => {
    const queued = await runNode(scriptPath, [...steerArgs, "--loop-state", "unresolved_feedback_present"], { cwd: dir });
    assert.equal(queued.code, 0, queued.stderr);
    return ["promote", "--run-id", "r", "--loop-state", "waiting_for_ci"];
  }],
];

// Every file outside .git with its content, plus the refs and worktrees of the fixture repo.
async function snapshot(dir) {
  const files = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "origin.git") continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        files.push(`${path.relative(dir, full)}/`);
        await visit(full);
      } else files.push(`${path.relative(dir, full)}=${await readFile(full, "utf8")}`);
    }
  }
  await visit(dir);
  const refs = ["repo", "origin.git"].filter((name) => existsSync(path.join(dir, name)))
    .map((name) => git(path.join(dir, name), "for-each-ref") + git(path.join(dir, name), "worktree", "list"));
  return { files: files.sort(), refs };
}

async function runStateRow(relPath, setup, extra, verify) {
  await withTempDir(async (tempDir) => {
    const dir = await realpath(tempDir);
    const scriptPath = path.join(scriptsRoot, relPath);
    const args = await setup(dir, scriptPath);
    await writeFile(path.join(dir, "gh"), `#!/bin/sh\n: > "${path.join(dir, "gh-called")}"\nexit 97\n`, { mode: 0o755 });
    const env = { ...gitEnv, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`, DEV_LOOPS_GH_STUB: "1" };
    const before = await snapshot(dir);
    const result = await runNode(scriptPath, [...args, ...extra], { cwd: dir, env });
    verify(result, before, await snapshot(dir));
  });
}

for (const [relPath, label, setup] of STATE_CHANGING_COMMANDS) {
  test(`${relPath} (${label}): changes state with valid output flags`, async () => {
    await runStateRow(relPath, setup, ["--jq", "."], (result, before, after) => {
      assert.equal(result.code, 0, result.stderr);
      assert.notDeepEqual(after, before, `control row changed nothing: ${result.stderr}`);
    });
  });
  for (const [flag, value] of [["--jq", "bogus!!"], ["--fields", "a.b"]]) {
    test(`${relPath} (${label}): a wrong ${flag} exits 2 and changes nothing`, async () => {
      await runStateRow(relPath, setup, [flag, value], (result, before, after) => {
        assert.equal(result.code, 2, result.stderr);
        assert.ok(result.stderr.includes(`${flag} (BASE-JQ-OUTPUT-GUARANTEE)`), result.stderr);
        assert.deepEqual(after, before);
      });
    });
  }
}

const PR_ARGS = ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", HEAD_SHA, "--verdict", "clean", "--findings", "[]"];
const BOOLEAN_OFF_ROWS = [
  ["loop/resolve-pr-conflicts.mjs", "parseResolvePrConflictsCliArgs", [], "--push", "push", false],
  ["loop/resolve-pr-conflicts.mjs", "parseResolvePrConflictsCliArgs", [], "--no-verify", "verify", true],
  ["github/write-gate-findings-log.mjs", "parseWriteGateFindingsLogCliArgs", PR_ARGS, "--full-label", "fullLabel", false],
  ["github/write-gate-findings-log.mjs", "parseWriteGateFindingsLogCliArgs", PR_ARGS, "--rejudge-same-round", "rejudgeSameRound", false],
];

for (const [relPath, parser, base, flag, key, off] of BOOLEAN_OFF_ROWS) {
  test(`${relPath}: ${flag}=false switches the option off`, async () => {
    const parse = (await import(`../../scripts/${relPath}`))[parser];
    assert.equal(parse([...base, flag])[key], !off);
    assert.equal(parse([...base, `${flag}=false`])[key], off);
    assert.equal(parse([...base, flag, `${flag}=false`])[key], off);
  });
}
