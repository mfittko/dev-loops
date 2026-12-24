import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

const root = path.resolve(import.meta.dir, "..");
const BASELINE = "docs/type-check-baseline.json";
const TSC = "node_modules/typescript/bin/tsc";
const NO_FILE = "<no file>";
const INSTALL_RECOVERY = "run `bun install --frozen-lockfile`";
const json = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const sorted = (counts) => Object.fromEntries(Object.keys(counts).sort().map((key) => [key, counts[key]]));

function countErrors(output) {
  const counts = {};
  for (const line of output.split(/\r?\n/u)) {
    const match = /^(?:(\S.*?)\(\d+,\d+\): )?error (TS\d+): (.*)$/u.exec(line);
    if (!match) continue;
    const [, file = NO_FILE, code, message] = match;
    // shortcut: TS2591 and node: TS2307 need @types/node, drop the filter when @types/node is added
    if (code === "TS2591" || (code === "TS2307" && message.startsWith("Cannot find module 'node:"))) continue;
    counts[file] = (counts[file] ?? 0) + 1;
  }
  return sorted(counts);
}

function compareCounts(current, baseline) {
  const differences = [];
  for (const file of Object.keys({ ...baseline, ...current }).sort()) {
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

function runTsc({ tsc = TSC, timeout = 90_000 } = {}) {
  const result = spawnSync(process.execPath, [tsc, "-p", "packages/core/tsconfig.json", "--pretty", "false"], {
    cwd: root, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.error || (result.status !== 0 && !/error TS\d+:/u.test(output))) {
    throw new Error(`tsc failed (${result.error?.message ?? `exit ${result.status}`}): ${INSTALL_RECOVERY}\n${output}`);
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

test("tsc that cannot start or times out fails with the install recovery", () => {
  assert.throws(() => runTsc({ tsc: "node_modules/typescript/bin/missing-tsc" }), /tsc failed .*bun install --frozen-lockfile/u);
  assert.throws(() => runTsc({ timeout: 1 }), /tsc failed .*bun install --frozen-lockfile/u);
});

test("the pinned tsc reports exactly the baseline counts over packages/core", () => {
  const baseline = json(BASELINE);
  assert.deepEqual(Object.keys(baseline), Object.keys(sorted(baseline)), `sort the keys of ${BASELINE}`);
  const message = compareCounts(countErrors(runTsc()), baseline);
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
