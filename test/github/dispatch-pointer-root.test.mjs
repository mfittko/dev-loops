// The dispatch pointer names the round's checkout (root form) only when the pull hook accepts that root.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { buildDispatchPointer, writeExecutionIndex } from "../../scripts/github/_work-order-protocol.mjs";
import { decideAgentDispatch, isRootPullLineWithIndexEntry } from "../../packages/core/src/claude/hook-decisions.mjs";

const ID = "j1790000000000-abcdef12";
const identity = { workOrderRef: "judge:o/r#7:draft_gate:abc123:j1", executionIdentity: ID };
const PLAIN = `Run \`dev-loops-run scripts/github/pull-work-order.mjs ${ID}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
const rootForm = (root) => `Run \`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${ID}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;

test("buildDispatchPointer gives the root form for a safe checkout tmp root", () => {
  assert.equal(buildDispatchPointer({ ...identity, tmpRoot: "/work/repo-1/tmp" }), rootForm("/work/repo-1"));
});

test("buildDispatchPointer keeps the plain line without a tmp root, for a base name other than tmp, a root with a space and a root with ..", () => {
  for (const tmpRoot of [undefined, "/work/repo/scratch", "/work/my repo/tmp", "/work/a/../b/tmp", "/work/a..b/tmp"]) {
    assert.equal(buildDispatchPointer({ ...identity, tmpRoot }), PLAIN, String(tmpRoot));
  }
});

// Drift guard: the emitter's safe-root check must agree with the hook's isRootPullLineWithIndexEntry.
test("the pointer is the root form exactly when the hook accepts the root form for that root", async () => {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "dispatch-pointer-root-")));
  try {
    await mkdir(path.join(base, "x"));
    const roots = [`${base}/ok`, `${base}/a b`, `${base}/x/../y`, `${base}/a/b..c`, `${base}/é`, `${base}/a~b`, `${base}/a+b`, `${base}/a@b`, `${base}/a:b`, "relative/root"];
    // Each case is [root, tmpRoot]; the index entry is written under the root's tmp directory, never under `/`.
    const cases = [...roots.map((root) => [root, `${root}/tmp`]), [`${base}/ok2`, `${base}/ok2/tmp/`], ["/", "/tmp"]];
    for (const [root, tmpRoot] of cases) {
      if (path.isAbsolute(root) && root !== "/") {
        await mkdir(path.dirname(path.join(root, "tmp")), { recursive: true });
        await mkdir(path.join(base, "y"), { recursive: true });
        await writeExecutionIndex(path.join(root, "tmp"), { ...identity, workOrderDigest: "sha256:0" });
      }
      const expected = isRootPullLineWithIndexEntry(`dev-loops-run --repo-root ${root} scripts/github/pull-work-order.mjs ${ID}`);
      const pointer = buildDispatchPointer({ ...identity, tmpRoot });
      assert.equal(pointer.includes("--repo-root"), expected, root);
      assert.equal(isRootPullLineWithIndexEntry(/`([^`]+)`/.exec(pointer)[1]), expected, root);
      // The coordinator's relay is decided by a distinct matcher; it accepts both the root form and the plain fallback.
      const relay = decideAgentDispatch({ callerAgentType: "gate-coordinator", targetAgentType: "judge", prompt: pointer });
      assert.equal(relay.decision, "allow", `relay ${root}`);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
