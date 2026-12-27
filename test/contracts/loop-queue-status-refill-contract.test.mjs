import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

// The refill line and the On hold line are operator-facing output, so their text is the interface.
const command = readFileSync(new URL("../../commands/loop-queue-status.command.md", import.meta.url), "utf8");

test("loop-queue-status prints the refill line template", () => {
  assert.ok(command.includes("`Refill due: Next Up holds <n> items (low-water mark 2). Grill and promote Backlog items until Next Up holds 6.`"));
});

test("loop-queue-status prints the On hold line template from the loop info fields", () => {
  assert.ok(command.includes("`  Next: <nextAction>. Last activity: <ageMinutes> min ago`"));
  for (const field of ["`queue.statusColumns.on_hold`", "`.linkedPr`", "`.gate.nextAction`", "`.startup.nextAction`", "`.lane.ageMinutes`"]) {
    assert.ok(command.includes(field), `command names ${field}`);
  }
});
