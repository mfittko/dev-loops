import assert from "node:assert/strict";
import { test } from "bun:test";

import { parseCreateLabelCliArgs, runCli } from "../../scripts/github/create-label.mts";
import { captureStream, exitCodeOf, makeGhStub } from "../_helpers.mjs";

const run = exitCodeOf(runCli);

test("parseCreateLabelCliArgs defaults the color to d73a4a when --color is absent or blank", () => {
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x"]).color, "d73a4a");
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x", "--color", "  "]).color, "d73a4a");
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x", "--color", "00ff00"]).color, "00ff00");
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x", "--color", "#00ff00"]).color, "00ff00");
});

// #3796: --name is restricted to workflow.labelAllowlist.
async function create(argv, responses = [{ stdout: "" }]) {
  const { run: stub, calls } = makeGhStub(responses);
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await run(argv, { run: stub, stdout, stderr, loadAllowlist: async () => ["gate:full"] });
  return { code, calls, out: stdout.get(), err: stderr.get() };
}

const BASE = ["--repo", "o/n", "--name", "gate:full"];

test("run (#3796): a --name outside the allowlist is refused before any GitHub call, with a recovery", async () => {
  const { code, calls, err } = await create(["--repo", "o/n", "--name", "rogue"]);
  assert.equal(code, 1);
  const refusal = JSON.parse(err);
  assert.match(refusal.error, /rogue.*gate:full.*workflow\.labelAllowlist/s);
  assert.match(refusal.recovery, /workflow\.labelAllowlist/);
  assert.match(refusal.recovery, /use an allowed label/);
  assert.equal(calls.length, 0);
});

test("run: an allowlisted --name is created with color and description", async () => {
  const { code, calls, out } = await create([...BASE, "--description", "hi"]);
  assert.equal(code, 0);
  assert.deepEqual(calls, [["label", "create", "gate:full", "--repo", "o/n", "--color", "d73a4a", "--description", "hi"]]);
  assert.deepEqual(JSON.parse(out), { ok: true, created: true, name: "gate:full", color: "d73a4a", repo: "o/n" });
});

test("run: --force updates a label that exists", async () => {
  const { code, calls, out } = await create([...BASE, "--force"], [{ code: 1, stderr: "label already exists" }, { stdout: "" }]);
  assert.equal(code, 0);
  assert.deepEqual(calls.at(-1), ["label", "create", "gate:full", "--repo", "o/n", "--color", "d73a4a", "--force"]);
  assert.equal(JSON.parse(out).created, true);
});

test("run: another failure exits 1 with GitHub's text", async () => {
  const { code, err } = await create(BASE, [{ code: 1, stderr: "something else broke" }]);
  assert.equal(code, 1);
  assert.match(JSON.parse(err).error, /Label create failed: something else broke/);
});
