import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function compareCounts(current, baseline) {
  const differences = [];
  // A config error hides the per-file errors, so their lower counts must not be acted on.
  const configBroken = (current[NO_FILE] ?? 0) > (baseline[NO_FILE] ?? 0);
  for (const file of configBroken ? [NO_FILE] : Object.keys({ ...baseline, ...current }).sort()) {
    const now = current[file] ?? 0;
    const allowed = baseline[file] ?? 0;
    if (now === allowed && Object.hasOwn(current, file) === Object.hasOwn(baseline, file)) continue;
    const recovery = now <= allowed
      ? "set the entry to the printed count, and delete the entry at zero"
      : file === NO_FILE
        ? "fix packages/core/tsconfig.json"
        : "fix the JSDoc or the code that the tsc error names";
    differences.push(`${file}: ${now} errors, ${BASELINE} has ${allowed}: ${recovery}`);
  }
  if (differences.length === 0) return "";
  return `${differences.join("\n")}\nCurrent counts:\n${JSON.stringify(sorted(current), null, 2)}`;
}

function failureMessage(output, baseline) {
  const current = countErrors(output);
  const message = compareCounts(current, baseline);
  if (!message) return "";
  const risen = countedLines(output).filter(({ file }) => current[file] > (baseline[file] ?? 0));
  return [message, `Rerun: ${RERUN}`, ...risen.map(({ line }) => line)].join("\n");
}

function runTsc({ tsc = TSC, timeout = 90_000 } = {}) {
  const result = spawnSync(process.execPath, [tsc, "-p", "packages/core/tsconfig.json", "--pretty", "false"], {
    cwd: root, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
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

test("a risen <no file> count reports that difference only", () => {
  const message = compareCounts({ [NO_FILE]: 1 }, { "a.mjs": 2 });
  assert.match(message, /^<no file>: 1 errors, .*fix packages\/core\/tsconfig\.json\nCurrent counts:/u);
  assert.doesNotMatch(message, /a\.mjs|delete the entry/u);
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
