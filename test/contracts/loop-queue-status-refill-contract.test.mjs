import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

// Issue 3380 slice queue: the refill line is operator-facing output, so its text is the interface.
const command = readFileSync(new URL("../../commands/loop-queue-status.command.md", import.meta.url), "utf8");

test("loop-queue-status names the low-water mark 2, the refill target 6 and the refill line", () => {
  assert.match(command, /low-water mark is 2 and the refill target is 6/);
  assert.ok(command.includes("`Refill due: Next Up holds <n> items (low-water mark 2). Grill and promote Backlog items until Next Up holds 6.`"));
  assert.match(command, /2 or fewer/);
  assert.match(command, /none when no board is configured/);
});
