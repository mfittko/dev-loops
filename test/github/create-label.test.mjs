import assert from "node:assert/strict";
import { test } from "bun:test";

import { buildLabelArgs, createLabel, parseCreateLabelCliArgs, runCli } from "../../scripts/github/create-label.mts";
import { exitCodeOf } from "../_helpers.mjs";

const run = exitCodeOf(runCli);

test("buildLabelArgs includes name, repo and color", () => {
  const args = buildLabelArgs({ repo: "o/n", name: "gate:full", color: "d73a4a" });
  assert.deepEqual(args, ["label", "create", "gate:full", "--repo", "o/n", "--color", "d73a4a"]);
});

test("parseCreateLabelCliArgs defaults the color to d73a4a when --color is absent or blank", () => {
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x"]).color, "d73a4a");
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x", "--color", "  "]).color, "d73a4a");
  assert.equal(parseCreateLabelCliArgs(["--repo", "o/n", "--name", "x", "--color", "00ff00"]).color, "00ff00");
});

test("buildLabelArgs respects a color override", () => {
  const args = buildLabelArgs({ repo: "o/n", name: "x", color: "00ff00" });
  assert.equal(args[args.indexOf("--color") + 1], "00ff00");
});

test("buildLabelArgs appends --description when provided, omits when not", () => {
  const withDesc = buildLabelArgs({ repo: "o/n", name: "x", color: "d73a4a", description: "hi" });
  assert.equal(withDesc.includes("--description"), true);
  assert.equal(withDesc[withDesc.indexOf("--description") + 1], "hi");

  const withoutDesc = buildLabelArgs({ repo: "o/n", name: "x", color: "d73a4a" });
  assert.equal(withoutDesc.includes("--description"), false);
});

test("buildLabelArgs appends --force only when force is true", () => {
  const forced = buildLabelArgs({ repo: "o/n", name: "x", color: "d73a4a", force: true });
  assert.equal(forced.includes("--force"), true);

  const unforced = buildLabelArgs({ repo: "o/n", name: "x", color: "d73a4a", force: false });
  assert.equal(unforced.includes("--force"), false);
});

test("createLabel treats an existing label as idempotent success without --force", () => {
  const exec = () => {
    const err = new Error("gh failed");
    err.stderr = "HTTP 422: Validation Failed (label already exists)";
    throw err;
  };
  const result = createLabel(
    { repo: "o/n", name: "gate:full", color: "d73a4a", force: false },
    { exec },
  );
  assert.deepEqual(result, { ok: true, created: false, alreadyExists: true, name: "gate:full" });
});

test("createLabel rethrows a generic gh failure", () => {
  const exec = () => {
    const err = new Error("boom");
    err.stderr = "HTTP 500: something else broke";
    throw err;
  };
  assert.throws(
    () => createLabel({ repo: "o/n", name: "gate:full", color: "d73a4a", force: false }, { exec }),
    /gh label create failed: HTTP 500: something else broke/,
  );
});

// #3796: --name is restricted to workflow.labelAllowlist.
function captureWriter() {
  let text = "";
  return { write: (s) => { text += s; return true; }, get: () => text };
}

test("run (#3796): a --name outside the allowlist is refused before any gh call, with a recovery", async () => {
  const calls = [];
  const stderr = captureWriter();
  const code = await run(["--repo", "o/n", "--name", "rogue"], {
    stdout: captureWriter(),
    stderr,
    exec: (...args) => calls.push(args),
    loadAllowlist: async () => ["gate:full"],
  });
  assert.equal(code, 1);
  const err = JSON.parse(stderr.get());
  assert.match(err.error, /rogue.*gate:full.*workflow\.labelAllowlist/s);
  assert.match(err.recovery, /workflow\.labelAllowlist/);
  assert.match(err.recovery, /use an allowed label/);
  assert.equal(calls.length, 0);
});

test("run (#3796): an allowlisted --name reaches gh label create", async () => {
  const calls = [];
  const code = await run(["--repo", "o/n", "--name", "gate:full"], {
    stdout: captureWriter(),
    stderr: captureWriter(),
    exec: (...args) => calls.push(args),
    loadAllowlist: async () => ["gate:full"],
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
});
