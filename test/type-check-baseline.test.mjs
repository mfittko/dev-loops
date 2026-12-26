import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

const root = path.resolve(import.meta.dir, "..");
const BASELINE = "docs/type-check-baseline.json";
const TSC = "node_modules/typescript/bin/tsc";
const NO_FILE = "<no file>";
const INSTALL_RECOVERY = "run `bun install --frozen-lockfile`";
const RERUN = `bun ${TSC} -p packages/core/tsconfig.json --pretty false`;
const json = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const sorted = (counts) => Object.fromEntries(Object.keys(counts).sort().map((key) => [key, counts[key]]));

function countedLines(output) {
  return output.split(/\r?\n/u).flatMap((line) => {
    const match = /^(?:(\S.*?)\(\d+,\d+\): )?error (TS\d+): (.*)$/u.exec(line);
    if (!match) return [];
    const [, file = NO_FILE, code, message] = match;
    // shortcut: TS2591 and node: TS2307 need @types/node, drop the filter when @types/node is added
    if (code === "TS2591" || (code === "TS2307" && message.startsWith("Cannot find module 'node:"))) return [];
    return [{ file, line }];
  });
}

function countErrors(output) {
  const counts = {};
  for (const { file } of countedLines(output)) counts[file] = (counts[file] ?? 0) + 1;
  return sorted(counts);
}

// A syntax error or a located config error makes tsc skip the semantic check, so no TS2xxx line is located.
const hidesTypeErrors = (output) => /error TS\d+:/u.test(output) && !/^\S.*\(\d+,\d+\): error TS2\d{3}:/mu.test(output);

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
  const shown = countedLines(output).filter(({ file }) => hidden || current[file] > (baseline[file] ?? 0));
  return [message, `Rerun: ${RERUN}`, ...shown.map(({ line }) => line)].join("\n");
}

function runTsc({ tsc = TSC, timeout = 90_000 } = {}) {
  // tsc ends with process.exit, which drops unwritten pipe chunks under Bun; writes to a file are synchronous.
  const dir = mkdtempSync(path.join(tmpdir(), "type-check-"));
  const log = path.join(dir, "tsc.log");
  const fd = openSync(log, "w");
  let result;
  let output;
  try {
    result = spawnSync(process.execPath, [tsc, "-p", "packages/core/tsconfig.json", "--pretty", "false"], {
      cwd: root, timeout, stdio: ["ignore", fd, fd],
    });
    output = readFileSync(log, "utf8");
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
  if (result.error || result.status === null || (result.status !== 0 && !/error TS\d+:/u.test(output))) {
    const cause = result.error?.message ?? (result.status === null ? `signal ${result.signal}` : `exit ${result.status}`);
    const recovery = result.error?.code === "ETIMEDOUT"
      ? `rerun the test; if it times out again, run the tsc command directly: ${RERUN}`
      : INSTALL_RECOVERY;
    throw new Error(`tsc failed (${cause}): ${recovery}\n${output}`);
  }
  return output;
}

test("the count parser counts error lines per file and skips the @types/node errors", () => {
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
    [NO_FILE, 1], ["packages/core/src/a.mjs", 2], ["packages/core/src/b.mjs", 2],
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
  const steering = "packages/core/src/loop/steering.mjs";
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
