// Package tests (`bun run test:gh-wire`): build a copy of the package in a temporary folder, then
// prove the packed result installs and runs in an empty project outside this repository.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { ensureWritableNpmCacheEnv, linkGhWireNodeModules } from "../../../test/_helpers.mjs";

const PACKAGE_DIR = path.resolve(import.meta.dirname, "..");
const BUILD = path.join(PACKAGE_DIR, "build.mjs");
const TSC = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const RESULTS = ["confirmed", "already satisfied", "rejected", "partial", "unknown"];

const tmp = mkdtempSync(path.join(tmpdir(), "gh-wire-test-"));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const run = (command, args, cwd, env) => spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
const ok = (result) => {
  assert.equal(result.status, 0, `${result.error ?? ""}${result.stdout}${result.stderr}`);
  return result.stdout;
};

function copyPackage(name) {
  const dir = path.join(tmp, name);
  mkdirSync(dir);
  for (const entry of ["package.json", "src"]) cpSync(path.join(PACKAGE_DIR, entry), path.join(dir, entry), { recursive: true });
  linkGhWireNodeModules(dir);
  return dir;
}

let built;
beforeAll(() => {
  built = copyPackage("built");
  ok(run("node", [BUILD, built]));
}, 120_000);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("the source manifest is private and the built manifest names only built files, the repository and no dev-loops dependency", () => {
  const source = readJson(path.join(PACKAGE_DIR, "package.json"));
  assert.equal(source.private, true);
  assert.deepEqual(source.exports, { ".": "./src/index.ts" });

  const dist = path.join(built, "dist");
  const manifest = readJson(path.join(dist, "package.json"));
  assert.equal(manifest.private, undefined);
  assert.equal(manifest.version, source.version);
  assert.deepEqual(manifest.exports, { ".": { types: "./index.d.ts", default: "./index.js" } });
  for (const target of Object.values(manifest.exports["."])) assert.ok(existsSync(path.join(dist, target)), target);
  assert.equal(manifest.repository.url, "https://github.com/mfittko/dev-loops.git");
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    assert.deepEqual(Object.keys(manifest[field] ?? {}).filter((name) => /dev-loops/u.test(name)), [], field);
  }
});

test("the packed package installs into an empty project, runs under Node and type-checks a consumer", () => {
  const npmEnv = ensureWritableNpmCacheEnv(process.env);
  // The release job passes the file it packed, so the file it publishes is the one tested here.
  const pack = () => path.join(tmp, JSON.parse(ok(run("npm", ["pack", "--json", "--pack-destination", tmp, path.join(built, "dist")], tmp, npmEnv)))[0].filename);
  const tarball = process.env.GH_WIRE_PACKED_FILE ? path.resolve(process.env.GH_WIRE_PACKED_FILE) : pack();
  const project = path.join(tmp, "consumer");
  mkdirSync(project);
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  // The dependencies come from the npm cache, or from the registry.
  ok(run("npm", ["install", "--prefer-offline", "--no-audit", "--no-fund", tarball], project, npmEnv));
  assert.ok(!existsSync(path.join(project, "node_modules", "dev-loops")));
  assert.ok(!existsSync(path.join(project, "node_modules", "@dev-loops", "core")));

  const stdout = ok(run("node", ["--input-type=module", "-e", 'import { WRITE_RESULTS } from "@dev-loops/gh-wire"; console.log(JSON.stringify(WRITE_RESULTS));'], project));
  assert.deepEqual(JSON.parse(stdout), RESULTS);

  // One read of the installed client, answered by a server in the same process.
  const read = `
    import { createServer } from "node:http";
    import { createGitHubClient } from "@dev-loops/gh-wire";
    const server = createServer((_, res) => res.writeHead(200, { "content-type": "application/json" }).end('{"number":7}'));
    server.listen(0, "127.0.0.1", async () => {
      const octokit = await createGitHubClient({ baseUrl: "http://127.0.0.1:" + server.address().port });
      console.log((await octokit.request("GET /a")).data.number);
      server.closeAllConnections();
      server.close();
    });`;
  ok(run("git", ["init", "--quiet"], project));
  const env = { PATH: process.env.PATH, GH_TOKEN: "local-token" };
  assert.equal(ok(run("node", ["--input-type=module", "-e", read], project, env)).trim(), "7");

  const typeCheck = (literal) => {
    writeFileSync(path.join(project, "consumer.ts"), `import type { WriteResult } from "@dev-loops/gh-wire";\nexport const result: WriteResult = ${JSON.stringify(literal)};\n`);
    // The declarations use Node types, which a Node consumer brings itself; this one takes the repository's copy.
    const nodeTypes = ["--typeRoots", path.resolve(PACKAGE_DIR, "../../node_modules/@types"), "--types", "node"];
    return run("node", [TSC, "--noEmit", "--strict", "--module", "nodenext", "--target", "es2023", ...nodeTypes, "consumer.ts"], project);
  };
  ok(typeCheck("already satisfied"));
  assert.match(typeCheck("nope").stdout, /TS2322/u);
}, 120_000);

for (const [name, source, code] of [
  ["an enum, which Node cannot strip", "export enum Color { Red }\n", /TS1294/u],
  ["a type error", 'export const count: number = "one";\n', /TS2322/u],
  ["a type import without `type`, which Node cannot strip", 'import { WriteResult } from "./write-result.ts";\nexport const result: WriteResult = "confirmed";\n', /TS1484/u],
]) {
  test(`the build stops on ${name} and writes no package`, () => {
    const dir = copyPackage(`broken-${code.source}`);
    writeFileSync(path.join(dir, "src", "broken.ts"), source);
    mkdirSync(path.join(dir, "dist"));
    writeFileSync(path.join(dir, "dist", "stale.js"), "");
    const result = run("node", [BUILD, dir]);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, code);
    assert.ok(!existsSync(path.join(dir, "dist")));
  }, 120_000);
}

test("an empty directory argument or a directory without src deletes no foreign dist folder", () => {
  const dir = path.join(tmp, "foreign");
  const kept = path.join(dir, "dist", "kept.js");
  mkdirSync(path.dirname(kept), { recursive: true });
  writeFileSync(kept, "");
  assert.notEqual(run("node", [BUILD, dir]).status, 0);
  assert.ok(existsSync(kept), "a directory without src");
  // Run a copy of the script, so the empty argument never rebuilds the checkout's dist.
  const own = copyPackage("own");
  cpSync(BUILD, path.join(own, "build.mjs"));
  ok(run("node", [path.join(own, "build.mjs"), ""], dir));
  assert.ok(existsSync(kept), "an empty argument keeps the dist of the working directory");
  assert.ok(existsSync(path.join(own, "dist", "index.js")), "an empty argument builds the package of the script");
}, 120_000);
