import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "bun:test";

import { makeGhMock, withTempDir, writeGhStub } from "../_helpers.mjs";

// makeGhMock underpins the in-process gh-call assertions across the loop suite.
// Only its PASS side is exercised by those tests, so a port bug in a guard
// branch (e.g. an inverted assertArgs condition) would silently stop enforcing
// and false-green every consumer. This self-check pins the failure/guard exit
// codes and the hermetic defaults so the mock's own enforcement can't rot.

test("matching assertArgs returns stdout with code 0 and records the call", async () => {
  const { runChild, calls } = makeGhMock([
    { assertArgs: ["pr", "view"], stdout: "OK\n" },
  ]);
  const result = await runChild("gh", ["pr", "view", "123"], {}, "");
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "OK\n");
  assert.deepEqual(calls, [{ command: "gh", args: ["pr", "view", "123"], stdinText: "" }]);
});

test("mismatched assertion branches return their distinct exit codes", async () => {
  const cases = [
    [{ assertArgs: ["missing"] }, ["pr", "view"], "", 98],
    [{ assertArgContains: ["needle"] }, ["haystack"], "", 94],
    [{ assertArgNotContains: ["boom"] }, ["boom-arg"], "", 93],
    [{ assertStdinIncludes: ["expected"] }, ["pr"], "other", 96],
  ];
  for (const [entry, args, stdin, expectedCode] of cases) {
    const { runChild } = makeGhMock([entry]);
    const result = await runChild("gh", args, {}, stdin);
    assert.equal(result.code, expectedCode, `entry ${JSON.stringify(entry)}`);
  }
});

test("sequence overflow honors repeatLastOnOverflow", async () => {
  const withoutRepeat = makeGhMock([{ stdout: "first\n" }]);
  await withoutRepeat.runChild("gh", ["a"], {}, "");
  const overflow = await withoutRepeat.runChild("gh", ["b"], {}, "");
  assert.equal(overflow.code, 97);

  const withRepeat = makeGhMock([{ stdout: "last\n" }], { repeatLastOnOverflow: true });
  await withRepeat.runChild("gh", ["a"], {}, "");
  const repeated = await withRepeat.runChild("gh", ["b"], {}, "");
  assert.equal(repeated.code, 0);
  assert.equal(repeated.stdout, "last\n");
});

test("claims mode matches out-of-order calls exactly once", async () => {
  const { runChild } = makeGhMock([
    { assertArgs: ["first"], stdout: "one\n" },
    { assertArgs: ["second"], stdout: "two\n" },
  ], { matchMode: "claims" });

  assert.equal((await runChild("gh", ["second"], {}, "")).stdout, "two\n");
  assert.equal((await runChild("gh", ["first"], {}, "")).stdout, "one\n");
  assert.equal((await runChild("gh", ["first"], {}, "")).code, 97);
});

test("git resolves hermetically and any other command throws", async () => {
  const { runChild } = makeGhMock([]);
  const git = await runChild("git", ["status", "--porcelain"], {}, "");
  assert.deepEqual(git, { code: 0, stdout: "", stderr: "" });

  await assert.rejects(() => runChild("curl", ["https://example.com"], {}, ""), /unexpected command/);
});

test("an empty entry list refuses every call, also with repeatLastOnOverflow", async () => {
  const refused = /unexpected extra gh call #1: pr view 7/;
  const mocked = await makeGhMock([], { repeatLastOnOverflow: true }).runChild("gh", ["pr", "view", "7"], {}, "");
  assert.equal(mocked.code, 97);
  assert.match(mocked.stderr, refused);
  await withTempDir(async (directory) => {
    const { env } = await writeGhStub(directory, [], { repeatLastOnOverflow: true });
    const spawned = spawnSync("gh", ["pr", "view", "7"], { env, encoding: "utf8", timeout: 20_000 });
    assert.equal(spawned.status, 97);
    assert.match(spawned.stderr, refused);
  });
}, 30_000);

test("the gh stub keeps a run list read scripted through assertArgContains", async () => {
  await withTempDir(async (directory) => {
    const { env } = await writeGhStub(directory, [{ assertArgContains: ["/actions/runs?head_sha="], stdout: "SCRIPTED\n" }]);
    const spawned = spawnSync("gh", ["api", "repos/o/r/actions/runs?head_sha=abc"], { env, encoding: "utf8", timeout: 20_000 });
    assert.equal(spawned.stdout, "SCRIPTED\n");
  });
}, 30_000);
