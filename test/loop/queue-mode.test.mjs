import assert from "node:assert/strict";
import { test } from "bun:test";

import { computeOverlapGroups, computeParallelSchedule } from "../../packages/core/src/loop/queue-parallel.mjs";

test("computeOverlapGroups groups entries that share a file and keeps disjoint entries apart", () => {
  const groups = computeOverlapGroups([
    { target: 1, files: ["a.mjs"] },
    { target: 2, files: ["b.mjs"] },
    { target: 3, files: ["a.mjs", "c.mjs"] },
  ]);
  assert.deepEqual(groups, [[1, 3], [2]]);
});

test("computeParallelSchedule serializes a dependent entry with its dependency, dependency first", () => {
  const { groups, waves } = computeParallelSchedule([
    { target: 20, files: ["x.mjs"], dependsOn: [10] },
    { target: 10, files: ["y.mjs"], dependsOn: [] },
    { target: 30, files: ["z.mjs"], dependsOn: [] },
  ]);
  assert.deepEqual(groups, [[10, 20], [30]]);
  assert.deepEqual(waves, [[[10, 20], [30]]]);
});
