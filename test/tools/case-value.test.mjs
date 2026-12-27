import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("case-value.mjs", import.meta.url));
const MODULE = `export function sign(n) { if (n < 0) return "neg"; return "pos"; }
export function big(n) { return n > 10; }
export function unused(n) { if (n) throw new Error("no"); return String(n); }
export function pick(a, b) { return a ?? b ?? "z"; }
`;
const CASES = `import assert from "node:assert/strict";
import { test } from "node:test";
import { big, sign } from "./mod.mjs";

test("equal one", () => assert.equal(sign(-1), "neg"));
test("equal two", () => assert.equal(sign(-1), "neg"));
test("distinct", () => { assert.equal(big(11), true); assert.equal(big(10), false); });
`;

let scratch, fixture, temp;
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "case-value-check-"));
  fixture = path.join(scratch, "fixture");
  temp = path.join(scratch, "temp");
  await mkdir(fixture);
  await mkdir(temp);
  await writeFile(path.join(fixture, "mod.mjs"), MODULE);
  await writeFile(path.join(fixture, "mod.test.mjs"), CASES);
});
afterAll(() => rm(scratch, { recursive: true, force: true }));

const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: fixture, env: { ...process.env, TMPDIR: temp }, encoding: "utf8", timeout: 60_000 });
const section = (out, title) => out.split(`\n${title}`)[1].split("\n").slice(1).join("\n").split("\n\n")[0];

test("finds the one distinct case of a file with two equal cases, over both halves", async () => {
  const halves = [run("mod.test.mjs", "mod.mjs"), run("mod.test.mjs", "mod.mjs", "--report")];
  for (const half of halves) assert.equal(half.status, 0, half.stderr);
  const sole = halves.map((half) => section(half.stdout, "Cases that alone detect a change")).join("\n");
  assert.match(sole, /distinct/);
  assert.doesNotMatch(sole, /equal (one|two)/);
  const undetected = halves.map((half) => section(half.stdout, "Changes that no case detects")).join("\n");
  for (const kind of ["condition", "operator", "throw", "argument"]) assert.match(undetected, new RegExp(` ${kind} `));
  // Both `??` changes of the chain run without a failure, so each one is valid code.
  for (const change of ['`a ?? b ?? "z"` -> `a ?? b`', "`a ?? b` -> `a`"]) assert.ok(undetected.includes(change), undetected);
  assert.equal(await readFile(path.join(fixture, "mod.mjs"), "utf8"), MODULE);
  assert.deepEqual(await readdir(temp), []);
}, 120_000);

test("lists a run that exits 0 without results as ended first, and ignores a case that always fails", async () => {
  await writeFile(path.join(fixture, "end.mjs"), `export function stop(n) { if (n > 5) process.exit(0); return n; }
export function count(n) { let i = 0; while (i < n && i >= 0) i++; return i; }
`);
  await writeFile(path.join(fixture, "end.test.mjs"), `import assert from "node:assert/strict";
import { test } from "node:test";
import { count, stop } from "./end.mjs";

test("counts", () => assert.equal(count(2), 2));
test("stops", () => assert.equal(stop(1), 1));
test("always fails", () => assert.fail("broken"));
`);
  const halves = [run("end.test.mjs", "end.mjs"), run("end.test.mjs", "end.mjs", "--report")];
  for (const half of halves) assert.equal(half.status, 0, half.stderr);
  const all = (title) => halves.map((half) => section(half.stdout, title)).join("\n");
  const ending = "`n > 5` -> `true`";
  assert.ok(all("Changes detected by no single case").includes(`${ending} (run failed)`), halves[0].stdout);
  assert.ok(!all("Changes that no case detects").includes(ending), halves[0].stdout);
  assert.match(all("Ignored, fail without a change"), /always fails/);
  assert.doesNotMatch(all("Cases that alone detect a change"), /always fails/);
  // `&&` -> `||` makes the loop of `count` endless, so only the time limit ends that run.
  assert.match(all("Changes detected by no single case"), /`&&` -> `\|\|` \(time limit\)/);
}, 120_000);

test("lists a completed run with fewer cases and no failure as detected by no case", async () => {
  await writeFile(path.join(fixture, "names.mjs"), `export const names = ["a", ...(1 < 2 ? ["b"] : [])];\n`);
  await writeFile(path.join(fixture, "names.test.mjs"), `import { test } from "node:test";
import { names } from "./names.mjs";

for (const name of names) test(name, () => {});
`);
  const halves = [run("names.test.mjs", "names.mjs"), run("names.test.mjs", "names.mjs", "--report")];
  for (const half of halves) assert.equal(half.status, 0, half.stderr);
  const all = (title) => halves.map((half) => section(half.stdout, title)).join("\n");
  const shorter = "`1 < 2` -> `false`";
  assert.ok(all("Changes that no case detects").includes(shorter), halves[0].stdout);
  assert.ok(!all("Changes detected by no single case").includes(shorter), halves[0].stdout);
}, 120_000);

test("a stopped run leaves the checkout unchanged and removes its temporary copy", async () => {
  await writeFile(path.join(fixture, "slow.test.mjs"), `${CASES}test("slow", () => new Promise((done) => setTimeout(done, 1000)));\n`);
  const child = spawn(process.execPath, [TOOL, "slow.test.mjs", "mod.mjs"], { cwd: fixture, env: { ...process.env, TMPDIR: temp }, stdio: ["ignore", "ignore", "pipe"], timeout: 60_000 });
  const closed = once(child, "close");
  let log = "";
  await new Promise((ready) => child.stderr.on("data", (chunk) => { if ((log += chunk).includes("changes to run")) ready(); }));
  child.kill("SIGTERM");
  assert.equal((await closed)[0], 143);
  assert.equal(await readFile(path.join(fixture, "mod.mjs"), "utf8"), MODULE);
  assert.deepEqual(await readdir(temp), []);
}, 60_000);

test("a test run sees a set GH_TOKEN that differs from the caller's", async () => {
  await writeFile(path.join(fixture, "token.mjs"), "export const unused = 0;\n");
  await writeFile(path.join(fixture, "token.test.mjs"), `import assert from "node:assert/strict";
import { test } from "node:test";

test("token replaced", () => { assert.ok(process.env.GH_TOKEN); assert.notEqual(process.env.GH_TOKEN, "caller-marker"); });
`);
  const result = spawnSync(process.execPath, [TOOL, "token.test.mjs", "token.mjs"], { cwd: fixture, env: { ...process.env, TMPDIR: temp, GH_TOKEN: "caller-marker" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /Ignored, fail without a change/);
});

test("refuses a module outside the checkout and a bad option", () => {
  const outside = run("mod.test.mjs", "../temp");
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /inside the current directory/);
  const bad = run("mod.test.mjs", "mod.mjs", "--jobs", "0");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage:/);
});

test("refuses a checkout whose copy does not resolve its own core package", async () => {
  await mkdir(path.join(fixture, "packages", "core"), { recursive: true });
  const result = run("mod.test.mjs", "mod.mjs");
  await rm(path.join(fixture, "packages"), { recursive: true });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /WORKTREE-DEPS-ISOLATED/);
});
