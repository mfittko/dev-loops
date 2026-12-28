import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import ts from "typescript";
import { runGitFixture } from "./_helpers.mjs";

const root = path.resolve(import.meta.dir, "..");
const BASELINE = "docs/type-check-baseline.json";
const TSC = "node_modules/typescript/bin/tsc";
const NO_FILE = "<no file>";
const INSTALL_RECOVERY = "run `bun install --frozen-lockfile`";
const rerunCommand = (project) => `bun ${TSC} -p ${project} --pretty false`;
const RERUN = rerunCommand("packages/core/tsconfig.json");
const json = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const sorted = (counts) => Object.fromEntries(Object.keys(counts).sort().map((key) => [key, counts[key]]));

function countedLines(output) {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^(?:(\S.*?)\(\d+,\d+\): )?error (TS\d+): (.*)$/u.exec(line);
    if (!match) return [];
    const [, file = NO_FILE] = match;
    return [{ file, line }];
  });
}

// A syntax error or a located config error makes tsc skip the semantic check, so no TS2xxx line is located.
const hidesTypeErrors = (output) => /error TS\d+:/u.test(output) && !/^\S.*\(\d+,\d+\): error TS2\d{3}:/mu.test(output);

// A core `.mjs` import pulls a `.mts` file into the core check; the strict check owns its errors.
// A hidden check keeps the line, which names the cause.
function coreLines(output) {
  const hidden = hidesTypeErrors(output);
  return countedLines(output).filter(({ file }) => hidden || !file.endsWith(".mts"));
}

function countErrors(output) {
  const counts = {};
  for (const { file } of coreLines(output)) counts[file] = (counts[file] ?? 0) + 1;
  return sorted(counts);
}

function compareCounts(current, baseline, hidden = false) {
  const changed = Object.keys({ ...baseline, ...current }).sort().filter((file) => current[file] !== baseline[file]);
  if (changed.length === 0) return "";
  const differences = (hidden ? Object.keys(current).sort() : changed).map((file) => {
    const now = current[file] ?? 0;
    const allowed = baseline[file] ?? 0;
    // Hidden errors lower the counts, so a lower count must not be acted on.
    const recovery = !hidden && now <= allowed
      ? "set the entry to the printed count, and delete the entry at zero"
      : file === NO_FILE
        ? "fix packages/core/tsconfig.json"
        : "fix the JSDoc or the code that the tsc error names";
    return `${file}: ${now} errors, ${BASELINE} has ${allowed}: ${recovery}`;
  });
  return `${differences.join("\n")}\nCurrent counts:\n${JSON.stringify(sorted(current), null, 2)}`;
}

function failureMessage(output, baseline) {
  const current = countErrors(output);
  const hidden = hidesTypeErrors(output);
  const message = compareCounts(current, baseline, hidden);
  if (!message) return "";
  const shown = coreLines(output).filter(({ file }) => hidden || current[file] > (baseline[file] ?? 0));
  return [message, `Rerun: ${RERUN}`, ...shown.map(({ line }) => line)].join("\n");
}

function runTsc({ tsc = TSC, timeout = 90_000, project = "packages/core/tsconfig.json", cwd = root } = {}) {
  // tsc ends with process.exit, which drops unwritten pipe chunks under Bun; writes to a file are synchronous.
  const dir = mkdtempSync(path.join(tmpdir(), "type-check-"));
  const log = path.join(dir, "tsc.log");
  const fd = openSync(log, "w");
  let result;
  let output;
  try {
    result = spawnSync(process.execPath, [path.resolve(root, tsc), "-p", project, "--pretty", "false"], {
      cwd, timeout, stdio: ["ignore", fd, fd],
    });
    output = readFileSync(log, "utf8");
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
  if (result.error || result.status === null || (result.status !== 0 && !/error TS\d+:/u.test(output))) {
    const cause = result.error?.message ?? (result.status === null ? `signal ${result.signal}` : `exit ${result.status}`);
    const recovery = result.error?.code === "ETIMEDOUT"
      ? `rerun the test; if it times out again, run the tsc command directly: ${rerunCommand(project)}`
      : INSTALL_RECOVERY;
    throw new Error(`tsc failed (${cause}): ${recovery}\n${output}`);
  }
  return output;
}

const STRICT = "tsconfig.strict.json";
// TS7016 is the import of an untyped JavaScript file, which is `any` until that file is `.mts`.
const UNTYPED_IMPORT = /error TS7016: .*\.mjs' implicitly has an 'any' type\.$/u;
// TS18003 says that the config matches no file; the tracked-file comparison covers that.
const NO_INPUTS = /^error TS18003: /u;
// tsc does not report a file that the config skips, so only this test can rerun that failure.
const TEST_RERUN = "bun scripts/run-bun-test.mjs test/type-check-baseline.test.mjs";

function uncheckedMts(cwd) {
  const { config } = ts.readConfigFile(path.join(cwd, STRICT), ts.sys.readFile);
  const checked = new Set(ts.parseJsonConfigFileContent(config, ts.sys, cwd).fileNames.map((file) => path.resolve(file)));
  // Git hooks set these, and they override cwd.
  const env = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };
  return execFileSync("git", ["ls-files", "-z", "--", "*.mts"], { cwd, env, encoding: "utf8", timeout: 30_000 })
    .split("\0")
    // A file that is deleted but not staged has nothing to check.
    .filter((file) => file && existsSync(path.join(cwd, file)) && !checked.has(path.resolve(cwd, file)))
    .map((file) => `${file}: the strict check skips this tracked file: change the include and exclude lists of ${STRICT} to match it.`);
}

function strictFailure(cwd = root) {
  const errors = countedLines(runTsc({ project: STRICT, cwd })).map(({ line }) => line)
    .filter((line) => !UNTYPED_IMPORT.test(line) && !NO_INPUTS.test(line));
  const unchecked = uncheckedMts(cwd);
  const lines = [...unchecked, ...errors];
  if (lines.length === 0) return "";
  return [
    `${lines.length} errors in the strict check of .mts files: ${errors.length > 0 ? "fix the type annotation that each error names" : `change the include and exclude lists of ${STRICT}`}.`,
    `Rerun: ${unchecked.length > 0 ? TEST_RERUN : `${rerunCommand(STRICT)} (its TS7016 lines for .mjs imports are allowed)`}`,
    ...lines,
  ].join("\n");
}

test("every .mts file passes the strict check, without a baseline", () => {
  const message = strictFailure();
  assert.equal(message, "", message);
}, 120_000);

// A checkout with the real strict config and the installed modules.
function strictFixture(run) {
  const tmp = mkdtempSync(path.join(tmpdir(), "type-check-strict-"));
  const repo = path.join(tmp, "repo");
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  try {
    write(STRICT, readFileSync(path.join(root, STRICT), "utf8"));
    symlinkSync(path.join(root, "node_modules"), path.join(repo, "node_modules"));
    runGitFixture(repo, ["init", "--quiet"]);
    run({ repo, write });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("a .mts file with a type error fails the strict check, and the message names the type annotation", () => {
  strictFixture(({ repo, write }) => {
    for (const dir of [".tmp", ".pi-subagents", "dist", "packages/core/dist"]) write(`${dir}/x.mts`, 'export const n: number = "text";\n');
    assert.equal(strictFailure(repo), "", "no .mts file outside the excluded folders");
    const files = ["scripts/a.mts", "packages/core/src/b.mts", ".claude/c.mts"];
    const unchecked = [".claude/.claude-plugin/x.mts", "scripts/.x.mts", "dist/x.mts"];
    for (const file of [...files, "scripts/removed.mts"]) write(file, "export const n: number = 1;\n");
    for (const file of unchecked) write(file, 'export const n: number = "text";\n');
    runGitFixture(repo, ["add", ...files, ...unchecked, "scripts/removed.mts"]);
    rmSync(path.join(repo, "scripts/removed.mts"));
    const reported = strictFailure(repo).split("\n");
    assert.match(reported[0], /: change the include and exclude lists of tsconfig\.strict\.json\.$/u);
    assert.equal(reported[1], `Rerun: ${TEST_RERUN}`);
    assert.deepEqual(reported.slice(2).map((line) => line.split(":")[0]).sort(), [...unchecked].sort());
    for (const line of reported.slice(2)) assert.match(line, /include and exclude lists of tsconfig\.strict\.json/u);
    runGitFixture(repo, ["rm", "--quiet", "--cached", ...unchecked]);
    assert.equal(strictFailure(repo), "", "every tracked .mts file is checked or gone from the checkout");
    for (const file of files) write(file, 'export const n: number = "text";\n');
    write("scripts/lib.cjs", "exports.c = 1;\n");
    write("scripts/cjs.mts", 'import { c } from "./lib.cjs";\nc;\n');
    write("scripts/gone.mts", 'import "./gone1.mjs";\nimport { x } from "./gone2.mjs";\nx;\n');
    write("scripts/implicit.mts", "export const f = (value) => value;\n");
    write("scripts/enum.mts", "export enum E { a }\n");
    const message = strictFailure(repo);
    assert.match(message, /fix the type annotation that each error names/u);
    for (const file of files) assert.ok(message.includes(`${file}(1,14): error TS2322`), message);
    assert.match(message, /cjs\.mts\(1,19\): error TS7016/u);
    assert.match(message, /gone\.mts\(1,8\): error TS2307/u);
    assert.match(message, /gone\.mts\(2,19\): error TS2307/u);
    assert.match(message, /implicit\.mts\(1,19\): error TS7006/u);
    assert.match(message, /enum\.mts\(1,13\): error TS1294/u);
  });
}, 120_000);

test("the core count drops the .mts lines that a core .mjs import pulls in", () => {
  strictFixture(({ repo, write }) => {
    const config = "packages/core/tsconfig.json";
    write(config, readFileSync(path.join(root, config), "utf8"));
    write("packages/core/src/typed.mts", 'export const n: number = "text";\n');
    write("packages/core/src/a.mjs", 'export { n } from "./typed.mts";\n');
    const output = runTsc({ cwd: repo });
    assert.match(output, /^packages\/core\/src\/typed\.mts\(1,14\): error TS2322/mu);
    assert.equal(failureMessage(output, {}), "");
    write("packages/core/src/a.mjs", 'export { n } from "./typed.mts";\n/** @type {number} */\nexport const m = "text";\n');
    const message = failureMessage(runTsc({ cwd: repo }), {});
    assert.match(message, /a\.mjs: 1 errors, /u);
    assert.doesNotMatch(message, /typed\.mts/u);
  });
}, 120_000);

test("a new .mts module that imports JavaScript passes the check and starts from the checkout", () => {
  strictFixture(({ repo, write }) => {
    write("scripts/untyped.mjs", "export function untyped({ a, b = null, list = [] }) { return [a, b, ...list].join(); }\n");
    write("scripts/jsdoc.mjs", "/** @param {number} n */\nexport const jsdoc = (n) => n + 1;\n");
    // The `untyped` call would need a cast if the check inferred types from the JavaScript.
    write("scripts/new.mts", [
      'import { jsdoc } from "./jsdoc.mjs";',
      'import { untyped } from "./untyped.mjs";',
      'const text: string = untyped({ b: "b", list: ["c"] });',
      "console.log(text, jsdoc(1));",
      "",
    ].join("\n"));
    assert.equal(strictFailure(repo), "");
    const output = execFileSync("node", ["scripts/new.mts"], { cwd: repo, encoding: "utf8", timeout: 60_000, stdio: "pipe" });
    assert.equal(output, ",b,c 2\n");
  });
}, 120_000);

test("the count parser counts error lines per file, missing Node types included", () => {
  const output = [
    "packages/core/src/b.mjs(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "packages/core/src/a.mjs(1,1): error TS2739: Type '{}' is missing properties:",
    "  Type '{}' is missing the following: error TS9999: indented continuation",
    "packages/core/src/a.mjs(2,1): error TS2339: Property 'x' does not exist.",
    "packages/core/src/a.mjs(3,1): error TS2591: Cannot find name 'process'.",
    "packages/core/src/a.mjs(4,1): error TS2307: Cannot find module 'node:fs' or its corresponding type declarations.",
    "packages/core/src/b.mjs(5,1): error TS2307: Cannot find module './gone.mjs' or its corresponding type declarations.",
    "error TS5023: Unknown compiler option 'x'.",
    "",
  ].join("\n");
  assert.deepEqual(Object.entries(countErrors(output)), [
    [NO_FILE, 1], ["packages/core/src/a.mjs", 4], ["packages/core/src/b.mjs", 2],
  ]);
});

test("the compare passes on equal counts and names the recovery for each difference", () => {
  assert.equal(compareCounts({ "a.mjs": 2 }, { "a.mjs": 2 }), "");
  const fix = /fix the JSDoc or the code that the tsc error names/u;
  const lower = /set the entry to the printed count, and delete the entry at zero/u;
  assert.match(compareCounts({ "a.mjs": 3 }, { "a.mjs": 2 }), fix);
  assert.match(compareCounts({ "a.mjs": 1 }, {}), fix);
  assert.match(compareCounts({ "a.mjs": 1 }, { "a.mjs": 2 }), lower);
  assert.match(compareCounts({}, { "a.mjs": 2 }), lower);
  assert.match(compareCounts({}, { "a.mjs": 0 }), lower);
  assert.match(compareCounts({ [NO_FILE]: 1 }, {}), /fix packages\/core\/tsconfig\.json/u);
  assert.match(compareCounts({ "b.mjs": 1, "a.mjs": 1 }, {}), /Current counts:\n\{\n {2}"a\.mjs": 1,\n {2}"b\.mjs": 1\n\}$/u);
});

test("output with hidden type errors gives the fix recovery and never the delete recovery", () => {
  const steering = "packages/core/src/loop/steering.mts";
  const baseline = { [steering]: 2, "packages/core/src/a.mjs": 1 };
  const forms = [
    [`${steering}(3,1): error TS1005: ';' expected.`, steering, "fix the JSDoc or the code that the tsc error names"],
    ["packages/core/tsconfig.json(3,5): error TS5023: Unknown compiler option 'x'.", "packages/core/tsconfig.json", "fix the JSDoc or the code that the tsc error names"],
    ["error TS5023: Unknown compiler option 'x'.", NO_FILE, "fix packages/core/tsconfig.json"],
  ];
  for (const [line, file, recovery] of forms) {
    const message = failureMessage(`${line}\n`, baseline);
    assert.ok(message.startsWith(`${file}: 1 errors, `), message);
    assert.ok(message.split("\n")[0].endsWith(recovery), message);
    assert.ok(message.endsWith(`\nRerun: ${RERUN}\n${line}`), message);
    assert.doesNotMatch(message, /delete the entry|a\.mjs/u);
  }
});

test("output without hidden type errors keeps one recovery per difference", () => {
  assert.equal(failureMessage("", {}), "");
  assert.match(failureMessage("", { "a.mjs": 2 }), /^a\.mjs: 0 errors, .*delete the entry at zero/u);
  const semantic = "packages/core/src/b.mjs(2,1): error TS2339: Property 'x' does not exist.";
  const invalid = "packages/core/src/a.mjs(1,1): error TS1127: Invalid character.";
  for (const output of [semantic, `${invalid}\n${semantic}`]) {
    const message = failureMessage(output, { "packages/core/src/a.mjs": 2 });
    assert.match(message, /a\.mjs: \d errors, .*delete the entry at zero/u);
    assert.match(message, /b\.mjs: 1 errors, .*fix the JSDoc/u);
  }
});

test("a failed compare names the rerun command and the error lines of risen files only", () => {
  const up = "up.mjs(1,1): error TS2339: up";
  const same = "same.mjs(1,1): error TS2339: same";
  const output = `${up}\n${same}\n`;
  assert.equal(failureMessage(output, { "up.mjs": 1, "same.mjs": 1 }), "");
  const message = failureMessage(output, { "same.mjs": 1 });
  assert.ok(message.endsWith(`\nRerun: ${RERUN}\n${up}`), message);
});

test("tsc that cannot start fails with the install recovery", () => {
  assert.throws(() => runTsc({ tsc: "node_modules/typescript/bin/missing-tsc" }), /tsc failed .*bun install --frozen-lockfile/u);
});

test("tsc that times out fails with the rerun recovery", () => {
  assert.throws(() => runTsc({ timeout: 1 }), /tsc failed .*rerun the test; if it times out again, run the tsc command directly/u);
  assert.throws(() => runTsc({ timeout: 1, project: STRICT }), /run the tsc command directly: .* -p tsconfig\.strict\.json /u);
});

test("tsc that a signal kills fails and names the signal", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "type-check-"));
  const tsc = path.join(dir, "killed.mjs");
  writeFileSync(tsc, 'console.log("a.mjs(1,1): error TS1: partial"); process.kill(process.pid, "SIGKILL");\n');
  try {
    assert.throws(() => runTsc({ tsc }), /tsc failed \(signal SIGKILL\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTsc reads the last line of an output over 1 MB from a tsc that exits at once", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "type-check-"));
  const tsc = path.join(dir, "loud.mjs");
  writeFileSync(tsc, 'process.stdout.write("a.mjs(1,1): error TS1: filler\\n".repeat(40000) + "z.mjs(1,1): error TS1: last\\n"); process.exit(2);\n');
  try {
    const output = runTsc({ tsc });
    assert.ok(output.endsWith("z.mjs(1,1): error TS1: last\n"), `got ${output.length} bytes`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pinned tsc reports exactly the baseline counts over packages/core", () => {
  const baseline = json(BASELINE);
  assert.deepEqual(Object.keys(baseline), Object.keys(sorted(baseline)), `sort the keys of ${BASELINE}`);
  const message = failureMessage(runTsc(), baseline);
  assert.equal(message, "", message);
}, 120_000);

test("typescript is an exactly pinned dev dependency that no published package ships", () => {
  const manifests = [json("package.json"), json("packages/core/package.json")];
  assert.match(manifests[0].devDependencies.typescript, /^\d+\.\d+\.\d+$/u);
  for (const manifest of manifests) {
    for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      assert.equal(manifest[field]?.typescript, undefined, field);
    }
    assert.deepEqual(manifest.files.filter((entry) => /tsconfig\.json|type-check-baseline|(^|\/)test\//u.test(entry)), []);
  }
});
