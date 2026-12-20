import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runNode } from "../_helpers.mjs";
import { renderDecisionPage } from "../../scripts/refine/ux-decision-page.mjs";

const cliPath = path.resolve("cli/index.mjs");
const runCli = (args) => runNode(cliPath, ["refine", "decision-page", ...args]);

const board = (extra = {}) => ({ screen: "List", device: "phone", path: "a/list-phone.html", ...extra });
const option = (id, extra = {}) => ({
  id,
  title: `Option ${id}`,
  cost: "one day",
  counts: { screens: 2, states: 3, concepts: 1 },
  artboards: [board(), board({ device: "desktop", path: "a/list-desktop.html", callouts: [{ n: 1, text: "Label is unclear" }] })],
  ...extra,
});

async function makeRunDir(doc) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-decision-"));
  await mkdir(path.join(dir, "a"));
  await writeFile(path.join(dir, "a/list-phone.html"), "<p>phone</p>");
  await writeFile(path.join(dir, "a/list-desktop.html"), "<p>desktop</p>");
  await writeFile(path.join(dir, "options.json"), JSON.stringify(doc));
  return dir;
}

async function refusal(doc, mutate) {
  const dir = await makeRunDir(doc);
  try {
    if (mutate) await mutate(dir);
    const result = await runCli(["--run-dir", dir]);
    assert.equal(result.code, 1);
    const parsed = JSON.parse(result.stderr.trim());
    assert.equal(parsed.ok, false);
    assert.ok(parsed.recovery, "refusal names its recovery");
    return parsed;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("decision-page renders every option's artboards at their sizes with callouts, judge counts and costs", async () => {
  const dir = await makeRunDir({ options: [option("A"), option("B", { cost: "three days" })] });
  try {
    const result = await runCli(["--run-dir", dir]);
    assert.equal(result.code, 0, result.stderr);
    const html = await readFile(path.join(dir, "decision.html"), "utf8");
    assert.equal(html.match(/<section class="option">/g).length, 2);
    assert.equal(html.match(/width="390" height="844"/g).length, 2);
    assert.equal(html.match(/width="1280" height="800"/g).length, 2);
    assert.equal(html.match(/<iframe sandbox="" /g).length, 4);
    assert.match(html, /<li value="1">Label is unclear<\/li>/);
    assert.match(html, /Judge counts: 2 screens, 3 states, 1 concepts/);
    assert.match(html, /Cost: three days/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decision-page escapes every text field of options.json", async () => {
  const hostile = '<script>alert(1)</script>"&';
  const dir = await makeRunDir({
    options: [option("A", {
      id: hostile,
      title: hostile,
      cost: hostile,
      artboards: [board({ screen: hostile, callouts: [{ n: 1, text: hostile }] })],
    })],
  });
  try {
    const html = await renderDecisionPage(dir);
    assert.ok(!html.includes("<script>"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decision-page reads only the --run-dir it is given", async () => {
  const dir = await makeRunDir({ options: [option("A")] });
  const other = await makeRunDir({ options: [option("OLD", { title: "stale run" })] });
  try {
    const html = await renderDecisionPage(dir);
    assert.ok(!html.includes("stale run"));
    assert.ok(!html.includes(other));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("decision-page refuses a symlinked artboard whose real path leaves the run directory", async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-outside-"));
  try {
    await writeFile(path.join(outside, "secret.html"), "secret");
    const parsed = await refusal({ options: [option("A", { artboards: [board({ path: "a/link.html" })] })] }, (dir) =>
      symlink(path.join(outside, "secret.html"), path.join(dir, "a/link.html")));
    assert.match(parsed.error, /outside the run directory/);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("decision-page refuses an absolute or parent-relative artboard path", async () => {
  const parent = await refusal({ options: [option("A", { artboards: [board({ path: ".." })] })] });
  assert.match(parent.error, /outside the run directory/);
  const absolute = await refusal({ options: [option("A", { artboards: [board({ path: "/etc/hosts" })] })] });
  assert.match(absolute.error, /outside the run directory/);
});

test("decision-page refuses a missing artboard file", async () => {
  const parsed = await refusal({ options: [option("A", { artboards: [board({ path: "a/missing.html" })] })] });
  assert.match(parsed.error, /does not exist/);
});

test("decision-page refuses more than 3 options", async () => {
  const parsed = await refusal({ options: [option("A"), option("B"), option("C"), option("D")] });
  assert.match(parsed.error, /at most 3/);
});

test("decision-page refuses an unknown field at each level", async () => {
  assert.match((await refusal({ options: [option("A")], extra: 1 })).error, /extra is an unknown field/);
  assert.match((await refusal({ options: [option("A", { bonus: 1 })] })).error, /options\[0\]\.bonus is an unknown field/);
  assert.match((await refusal({ options: [option("A", { artboards: [board({ html: "x" })] })] })).error, /artboards\[0\]\.html is an unknown field/);
});

test("decision-page refuses a missing options.json and a bad device and a missing --run-dir", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-empty-"));
  try {
    const missing = await runCli(["--run-dir", dir]);
    assert.equal(missing.code, 1);
    assert.ok(JSON.parse(missing.stderr.trim()).recovery);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.match((await refusal({ options: [option("A", { artboards: [board({ device: "tablet" })] })] })).error, /device must be one of/);
  const noDir = await runCli([]);
  assert.equal(noDir.code, 1);
  assert.match(noDir.stderr, /--run-dir/);
});
