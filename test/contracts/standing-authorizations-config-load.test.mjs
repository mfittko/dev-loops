import assert from "node:assert/strict";
import { test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadDevLoopConfig } from "../../packages/core/src/config/config.mjs";

// Hard cut (ADR 3782): the key is gone from the schema, so a .devloops that
// still sets it fails config load with an error that names the key. The
// recovery is to delete the key.
for (const [label, record] of [["mapping", "\n    grantedBy: operator"], ["null", ""], ["string", " nope"]]) {
  test(`a ${label} standingAuthorizations.adrTripwireWaiver fails config load and names the key`, async () => {
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-standing-cfg-"));
    try {
      await writeFile(path.join(repoRoot, ".devloops"), `version: 1\nstandingAuthorizations:\n  adrTripwireWaiver:${record}\n`);
      const { errors } = await loadDevLoopConfig({ repoRoot });
      assert.ok(errors.length > 0);
      assert.match(JSON.stringify(errors), /standingAuthorizations.*adrTripwireWaiver/s);
    } finally {
      await rm(repoRoot, { recursive: true, force: true });
    }
  });
}

test("an empty standingAuthorizations block still loads", async () => {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "dev-loops-standing-cfg-"));
  try {
    await writeFile(path.join(repoRoot, ".devloops"), "version: 1\nstandingAuthorizations: {}\n");
    const { errors } = await loadDevLoopConfig({ repoRoot });
    assert.deepEqual(errors, []);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
});
