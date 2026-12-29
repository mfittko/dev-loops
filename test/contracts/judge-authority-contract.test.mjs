// The judge owns every disposition. The template names the spec kind, the disposition fields and the
// severity guard.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

test("agents/templates/judge.md names the spec kind, the disposition fields and keeps high clusters", async () => {
  const text = (await readFile(`${repoRoot}agents/templates/judge.md`, "utf8")).replace(/\s+/g, " ");
  for (const token of ["`specKind: \"pr_scope\"`", "`clusterId`", "`title`, `detail` and `fix`", "`.github/pull_request_template.md`"]) {
    assert.ok(text.includes(token), `judge template names ${token}`);
  }
  assert.match(text, /a cluster that contains a `high`[^.]*is never deferred/);
  assert.doesNotMatch(text, /one decision per cluster index/);
});

test("the documented emit-judge-work-order invocations carry --round", async () => {
  for (const file of ["skills/docs/gate-judge-contract.md", ".claude/skills/docs/gate-judge-contract.md"]) {
    const text = await readFile(`${repoRoot}${file}`, "utf8");
    assert.match(text, /--round <n>/, file);
  }
  assert.match(await readFile(`${repoRoot}scripts/loop/emit-judge-work-order.mts`, "utf8"), /\[--round <n>\] \[--tmp-root/);
});
