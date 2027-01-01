import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { shellQuote } from "../../scripts/_cli-primitives.mts";
import { checkRenames, renameFolders, runCli } from "../../scripts/rename-to-ts.mjs";
import { runGitFixture } from "../_helpers.mjs";

const FILES = {
  "scripts/rename-to-ts-exceptions.json": '["scripts/loop/kept.mjs"]',
  "scripts/loop/a.mjs": 'import { b } from "./b.mjs";\nexport const a = b; // node scripts/loop/a.mjs\n',
  "scripts/loop/b.mjs": "export const b = 1;\n",
  "scripts/loop/kept.mjs": 'export { b } from "./b.mjs";\n',
  "cli/index.mjs": 'const ROUTES = { a: "scripts/loop/a.mjs" };\nconst file = path.join(root, "scripts", "loop", "a.mjs");\n',
  "package.json": '{ "scripts": { "a": "node scripts/loop/a.mjs" } }\n',
  "docs/decisions/0001-a.md": "The decision links [a](../../scripts/loop/a.mjs).\n",
  "docs/presentations/finding-the-flow-research.md": "Pinned: [a](../../scripts/loop/a.mjs).\n",
};

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "rename-to-ts-"));
  const git = (...args) => runGitFixture(root, args);
  try {
    for (const [name, text] of Object.entries(FILES)) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await writeFile(path.join(root, name), text);
    }
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
    const read = (name) => readFile(path.join(root, name), "utf8");
    await run({ root, git, read });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("renames a folder, rewrites import paths, joined paths and direct calls, and keeps command names", () => fixture(async ({ root, git, read }) => {
  assert.deepEqual(renameFolders(root, ["scripts"]).renamed, ["scripts/loop/a.mjs", "scripts/loop/b.mjs"]);
  assert.equal(await read("scripts/loop/a.mts"), 'import { b } from "./b.mts";\nexport const a = b; // node scripts/loop/a.mjs\n');
  assert.equal(await read("cli/index.mjs"), 'const ROUTES = { a: "scripts/loop/a.mjs" };\nconst file = path.join(root, "scripts", "loop", "a.mts");\n');
  assert.equal(await read("package.json"), '{ "scripts": { "a": "node scripts/loop/a.mts" } }\n');
  for (const name of ["docs/decisions/0001-a.md", "docs/presentations/finding-the-flow-research.md"]) {
    assert.equal(await read(name), FILES[name]);
  }
  git("add", "-A");
  assert.deepEqual(renameFolders(root, ["scripts"]), { renamed: [], rewritten: [] });
}));

test("an inherited GIT_DIR and GIT_WORK_TREE do not redirect the rename to another repository", () => fixture(({ root }) => fixture(async (other) => {
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  Object.assign(process.env, { GIT_DIR: path.join(other.root, ".git"), GIT_WORK_TREE: other.root });
  try {
    runCli(["scripts", "--root", root], { stdout: { write() {} } });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  assert.equal(existsSync(path.join(root, "scripts/loop/a.mts")), true);
  assert.equal(other.git("status", "--porcelain"), "");
})));

test("a listed file keeps its name and its import path follows; without the entry the next run renames it", () => fixture(async ({ root, read }) => {
  renameFolders(root, ["scripts"]);
  assert.equal(await read("scripts/loop/kept.mjs"), 'export { b } from "./b.mts";\n');
  await writeFile(path.join(root, "scripts/rename-to-ts-exceptions.json"), "[]");
  assert.deepEqual(renameFolders(root, ["scripts"]).renamed, ["scripts/loop/kept.mjs"]);
  assert.equal(existsSync(path.join(root, "scripts/loop/kept.mts")), true);
}));

test("--check accepts added types and reports a renamed file whose JavaScript differs, with the recovery", () => fixture(async ({ root, git }) => {
  renameFolders(root, ["scripts"]);
  git("add", "-A");
  await writeFile(path.join(root, "scripts/loop/b.mts"), "export const b: number = 1;\n");
  assert.deepEqual(checkRenames(root, "HEAD"), { checked: 2, changed: [] });
  await writeFile(path.join(root, "scripts/loop/b.mts"), "export const b = 2;\n");
  let stderr = "";
  const code = runCli(["--check", "HEAD", "--root", root], { stdout: { write() {} }, stderr: { write(text) { stderr += text; } } });
  assert.equal(code, 1);
  const top = await realpath(root);
  const script = path.resolve(import.meta.dirname, "../../scripts/rename-to-ts.mjs");
  assert.equal(stderr, "scripts/loop/b.mts: its JavaScript differs from HEAD:scripts/loop/b.mjs. Recovery: restore the file from the base and run the script again: "
    + `git -C ${shellQuote(top)} checkout HEAD -- scripts/loop/b.mjs && git -C ${shellQuote(top)} rm -f -- scripts/loop/b.mts && node ${shellQuote(script)} --root ${shellQuote(top)} ${shellQuote(path.join(top, "scripts/loop/b.mjs"))}\n`);
  git("checkout", "HEAD", "--", "scripts/loop/b.mjs");
  git("rm", "-qf", "--", "scripts/loop/b.mts");
  assert.deepEqual(renameFolders(root, ["scripts"]).renamed, ["scripts/loop/b.mjs"]);
  git("add", "-A");
  assert.deepEqual(checkRenames(root, "HEAD").changed, []);
}));

test("--check reports a bare .mjs filter that became .mts", () => fixture(async ({ root, git }) => {
  await writeFile(path.join(root, "scripts/loop/b.mjs"), 'export const b = (name) => name.endsWith(".mjs") || /\\.mjs$/.test(name);\n');
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "filter");
  renameFolders(root, ["scripts"]);
  git("add", "-A");
  for (const source of ['name.endsWith(".mts") || /\\.mjs$/.test(name)', 'name.endsWith(".mjs") || /\\.mts$/.test(name)']) {
    await writeFile(path.join(root, "scripts/loop/b.mts"), `export const b = (name) => ${source};\n`);
    assert.deepEqual(checkRenames(root, "HEAD").changed.map(({ file }) => file), ["scripts/loop/b.mts"], source);
  }
}));

test("--check fails when it compares no file, and a folder without a tracked file is refused", () => fixture(async ({ root }) => {
  let stderr = "";
  const io = { stdout: { write() {} }, stderr: { write(text) { stderr += text; } } };
  assert.equal(runCli(["--check", "HEAD", "--root", root], io), 1);
  assert.match(stderr, /no renamed file to compare .* pass the commit before the rename/);
  assert.throws(() => renameFolders(root, ["scripts/none"]), /did not match any file/);
}));

test("refuses a call without a folder or a base, and one with both", () => {
  for (const argv of [[], ["scripts", "--check", "HEAD"]]) assert.throws(() => runCli(argv), /pass folders or --check <base>/);
});
