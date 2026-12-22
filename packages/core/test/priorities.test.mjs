import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { configLoadFailure, labelToLevel, loadDevLoopConfig, resolvePriorities } from "../src/config/config.mjs";
import { priorityRank } from "../src/projects/next-up-placement.mjs";

const DEFAULTS = { P0: "prio:0", P1: "prio:1", P2: "prio:2", P3: "prio:3" };

test("no priorities key resolves to the default levels", () => {
  assert.deepEqual(resolvePriorities(undefined), DEFAULTS);
});

test("renamed labels resolve to exactly the configured levels", () => {
  const value = { P0: "sev-a", P1: "sev-b", P2: "sev-c", P3: "sev-d" };
  assert.deepEqual(resolvePriorities(value), value);
});

test("a level left out stays out", () => {
  assert.deepEqual(resolvePriorities({ P0: "urgent" }), { P0: "urgent" });
});

test("an empty object resolves to no levels", () => {
  assert.deepEqual(resolvePriorities({}), {});
  assert.equal(labelToLevel("prio:0", {}), null);
});

test("labelToLevel maps configured labels and returns null for unknown, empty or missing ones", () => {
  const levels = { P1: "soon" };
  assert.equal(labelToLevel("soon", levels), "P1");
  for (const label of ["prio:1", "", undefined, null]) assert.equal(labelToLevel(label, levels), null);
});

test("labelToLevel ignores case, as GitHub label names do", () => {
  for (const label of ["Urgent", "urgent"]) assert.equal(labelToLevel(label, { P0: "Urgent" }), "P0");
  assert.equal(labelToLevel("URGENT", { P0: "urgent" }), "P0");
  for (const label of ["", "urgent-2"]) assert.equal(labelToLevel(label, { P0: "Urgent" }), null);
});

test("a label shared by two levels maps to the higher level", () => {
  assert.equal(labelToLevel("x", { P3: "x", P1: "x" }), "P1");
});

test("a label without a level ranks 4, and configured labels rank by level", () => {
  assert.equal(priorityRank(["prio:0"], { P0: "urgent" }), 4);
  assert.equal(priorityRank(["bug", "urgent"], { P0: "urgent" }), 0);
});

for (const [name, yaml, issuePath] of [
  ["a key outside P0 to P3", "priorities:\n  P4: later\n", /priorities: .*P4/],
  ["an empty label", "priorities:\n  P0: \"\"\n", /priorities\.P0:/],
  ["a blank label", "priorities:\n  P0: \"  \"\n", /priorities\.P0:/],
  ["a non-string value", "priorities:\n  P1: 3\n", /priorities\.P1:/],
  ["a non-object value", "priorities: prio\n", /priorities:/],
  ["a null value", "priorities:\n", /priorities:/],
]) {
  test(`config load refuses ${name} with config_load_failed naming the path`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "devloop-priorities-"));
    try {
      await writeFile(path.join(dir, ".devloops"), `version: 1\n${yaml}`);
      const load = await loadDevLoopConfig({ repoRoot: dir });
      assert.equal(configLoadFailure(load)?.reason, "config_load_failed");
      assert.match(load.errors[0].message, issuePath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`resolvePriorities refuses ${name} with CONFIG_ERROR naming the path`, async () => {
    const { parse } = await import("yaml");
    assert.throws(
      () => resolvePriorities(parse(yaml).priorities),
      (error) => error.code === "CONFIG_ERROR" && issuePath.test(error.message) && /\.devloops/.test(error.message),
    );
  });
}
