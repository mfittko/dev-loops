// loop path-exists: the local-file probe of loop wait-until.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const SCRIPT = fileURLToPath(new URL("../../scripts/loop/path-exists.mjs", import.meta.url));
const probe = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });

test("an existing path exits 0 and a missing path exits 1, and neither writes to the directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "path-exists-"));
  try {
    writeFileSync(join(dir, "here"), "");
    assert.equal(probe("--path", join(dir, "here")).status, 0);
    assert.equal(probe("--path", join(dir, "missing")).status, 1);
    assert.deepEqual(readdirSync(dir), ["here"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing or malformed arguments exit 1 with the usage, and --help exits 0 with it", () => {
  for (const args of [[], ["--path"], ["--path", ""], ["x"], ["--path", "a", "b"]]) {
    const cli = probe(...args);
    assert.equal(cli.status, 1, args.join(" "));
    assert.match(cli.stderr, /^Usage: path-exists\.mjs --path <path>/u);
  }
  const help = probe("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: path-exists\.mjs --path <path>/u);
});

test("the probe script imports no node:child_process", () => {
  assert.doesNotMatch(readFileSync(SCRIPT, "utf8"), /child_process/u);
});
