import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "bun:test";

test("speaker notes reserve fifty minutes of content and ten for questions", () => {
  const notes = readFileSync(new URL("../../docs/presentations/finding-the-flow-speaker-notes.md", import.meta.url), "utf8");
  const headings = [...notes.matchAll(/^## (\d+)\. .* — (.+)$/gm)];
  assert.deepEqual(headings.map((heading) => Number(heading[1])), Array.from({ length: 43 }, (_, index) => index + 1));
  const seconds = headings.slice(0, -1).map((heading) => {
    const [minutes, seconds] = heading[2].split(":").map(Number);
    return minutes * 60 + seconds;
  });
  assert.equal(seconds.reduce((total, duration) => total + duration, 0), 50 * 60);
  assert.equal(seconds[6], 90);
  assert.equal(seconds.slice(30, 37).reduce((total, duration) => total + duration, 0), 10.5 * 60);
  assert.equal(seconds[37], 2 * 60);
  assert.ok(notes.includes("| Questions, with sources on screen | 43 | 10:00 |"));
});
