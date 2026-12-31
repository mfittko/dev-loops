import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

const root = path.resolve(import.meta.dirname, "../../..");

test("a gate row that lacks a field is a type error", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gate-row-type-"));
  try {
    // tsc fails on an unused `@ts-expect-error`, so this passes only while the incomplete row is refused.
    await writeFile(path.join(dir, "row.mts"), [
      `import type { GateRow } from ${JSON.stringify(path.join(root, "packages/core/src/loop/gates.mts"))};`,
      "// @ts-expect-error a row without `lifecycle` is incomplete",
      'export const row = { settingsKey: "draft", catalogKey: "draft", policyKey: "draft" } as const satisfies GateRow;',
      "",
    ].join("\n"));
    const result = spawnSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--target", "es2024", "--module", "nodenext", "--allowImportingTsExtensions", "--skipLibCheck", path.join(dir, "row.mts")], { encoding: "utf8", timeout: 60_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 90_000);
