import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runNode } from "../_helpers.mjs";
import { renderDecisionPage, runCli as runDecisionPage } from "../../scripts/refine/ux-decision-page.mts";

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
    let line = "";
    const exitCode = process.exitCode;
    await runDecisionPage(["--run-dir", dir], { stderr: { write: (chunk) => { line += chunk; } } });
    assert.equal(process.exitCode, 1);
    process.exitCode = exitCode ?? 0;
    const refused = JSON.parse(line);
    assert.ok(refused.recovery, "refusal names its recovery");
    return refused;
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
    assert.match(html, /Counts \(checked by the simplicity judge\): 2 screens, 3 states, 1 concepts/);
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

test("decision-page refuses unknown fields at the counts and callouts levels", async () => {
  assert.match((await refusal({ options: [option("A", { counts: { screens: 1, states: 1, concepts: 1, extra: 1 } })] })).error, /counts\.extra is an unknown field/);
  const withCallout = board({ callouts: [{ n: 1, text: "x", color: "red" }] });
  assert.match((await refusal({ options: [option("A", { artboards: [withCallout] })] })).error, /callouts\[0\]\.color is an unknown field/);
});

test("decision-page refuses two options that share an id and names both indexes", async () => {
  const parsed = await refusal({ options: [option("A"), option("A", { title: "Redesign" })] });
  assert.match(parsed.error, /options\[1\]\.id "A" repeats options\[0\]\.id/);
  assert.match(parsed.recovery, /fix options\.json/);
});

test("decision-page refuses a missing title, a negative count and a callout number below 1", async () => {
  const noTitle = option("A");
  delete noTitle.title;
  assert.match((await refusal({ options: [noTitle] })).error, /options\[0\]\.title must be a non-empty string/);
  assert.match((await refusal({ options: [option("A", { counts: { screens: -1, states: 1, concepts: 1 } })] })).error, /counts\.screens must be a non-negative integer/);
  const zero = board({ callouts: [{ n: 0, text: "x" }] });
  assert.match((await refusal({ options: [option("A", { artboards: [zero] })] })).error, /callouts\[0\]\.n must be a positive integer/);
});

test("decision-page --jq .output prints the decision.html path", async () => {
  const dir = await makeRunDir({ options: [option("A")] });
  try {
    const result = await runCli(["--run-dir", dir, "--jq", ".output"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), path.join(dir, "decision.html"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decision-page refuses malformed and empty options.json with a recovery that fits", async () => {
  const malformed = await refusal({ options: [] }, (dir) => writeFile(path.join(dir, "options.json"), "{ not json"));
  assert.match(malformed.error, /not valid JSON/);
  assert.match(malformed.recovery, /fix options\.json/);
  const empty = await refusal({ options: [] }, (dir) => writeFile(path.join(dir, "options.json"), ""));
  assert.match(empty.error, /not valid JSON/);
  const missing = await refusal({ options: [] }, (dir) => rm(path.join(dir, "options.json")));
  assert.match(missing.recovery, /write options\.json/);
});

test("decision-page accepts a symlinked run directory and refuses a symlinked options.json", async () => {
  const dir = await makeRunDir({ options: [option("A")] });
  const linkParent = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-link-"));
  try {
    const link = path.join(linkParent, "run");
    await symlink(dir, link);
    const result = await runCli(["--run-dir", link]);
    assert.equal(result.code, 0, result.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(linkParent, { recursive: true, force: true });
  }
  const outside = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-outside-"));
  try {
    await writeFile(path.join(outside, "options.json"), JSON.stringify({ options: [option("A")] }));
    const parsed = await refusal({ options: [] }, async (d) => {
      await rm(path.join(d, "options.json"));
      await symlink(path.join(outside, "options.json"), path.join(d, "options.json"));
    });
    assert.match(parsed.error, /options\.json resolves outside the run directory/);
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("decision-page refuses a decision.html that is a symlink and leaves its target alone", async () => {
  const outside = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-outside-"));
  try {
    const target = path.join(outside, "victim.txt");
    await writeFile(target, "keep");
    const parsed = await refusal({ options: [option("A")] }, (dir) => symlink(target, path.join(dir, "decision.html")));
    assert.match(parsed.error, /not a regular file/);
    assert.match(parsed.recovery, /remove or fix decision\.html/);
    assert.equal(await readFile(target, "utf8"), "keep");
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

test("decision-page refuses an artboard that is a directory", async () => {
  const parsed = await refusal({ options: [option("A", { artboards: [board({ path: "a" })] })] });
  assert.match(parsed.error, /not a regular file/);
});

test("decision-page accepts empty callouts and an artboard file named ..foo.html", async () => {
  const dir = await makeRunDir({ options: [option("A", { artboards: [board({ path: "..foo.html", callouts: [] })] })] });
  try {
    await writeFile(path.join(dir, "..foo.html"), "<p>dots</p>");
    const result = await runCli(["--run-dir", dir]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!(await readFile(path.join(dir, "decision.html"), "utf8")).includes('class="callouts"'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decision-page prints an absolute output path for a relative --run-dir", async () => {
  const dir = await makeRunDir({ options: [option("A")] });
  try {
    const result = await runNode(cliPath, ["refine", "decision-page", "--run-dir", path.relative(process.cwd(), dir)]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout.trim()).output, path.join(dir, "decision.html"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("decision-page refuses a missing options.json and a bad device and a missing --run-dir", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-ux-empty-"));
  try {
    const missing = await runCli(["--run-dir", dir]);
    assert.equal(missing.code, 1);
    const refused = JSON.parse(missing.stderr.trim());
    assert.equal(refused.ok, false);
    assert.ok(refused.recovery);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.match((await refusal({ options: [option("A", { artboards: [board({ device: "tablet" })] })] })).error, /device must be one of/);
  const noDir = await runCli([]);
  assert.equal(noDir.code, 1);
  assert.match(noDir.stderr, /--run-dir/);
});
