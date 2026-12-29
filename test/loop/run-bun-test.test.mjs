import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { ASYNC_CONTEXT_ENV_MARKERS, CLAUDE_HARNESS_MARKER, RUN_ID_MARKERS } from "@dev-loops/core/loop/run-context";
import { buildBunTestArgs, childResult, createOutputCapture, createTestProgress, discoverRepositoryTests, parseBunSummary, PER_TEST_TIMEOUT_BASE_MS, resolveBunCommand, resolveBunTestFiles, resolveBunTestParallelism, resolveBunTestTimeoutMs, runBunTest, checkCoreResolutionBeforeImport, isEntryScript } from "../../scripts/run-bun-test.mts";

test("a nested worktree's test copies are never discovered as this checkout's own", () => {
  // Repo-root `worktrees/<name>` is a deprecated ad hoc worktree location (it is
  // gitignored and still used), and each one holds a full copy of every test file. Discovering it made a primary-checkout
  // `verify` report another branch's failures as this branch's (observed: 18522
  // tests, 78 foreign failures). Both ignore patterns must survive arg building,
  // including when a caller passes one explicitly in either spelling.
  const args = buildBunTestArgs(["example.test.mjs"], {});
  assert.ok(args.includes("--path-ignore-patterns=worktrees/**"), "worktrees/** must be ignored");
  assert.ok(args.includes("--path-ignore-patterns=tmp/**"), "tmp/** must stay ignored");

  for (const passedThrough of [
    ["--path-ignore-patterns=worktrees/**", "example.test.mjs"],
    ["--path-ignore-patterns", "worktrees/**", "example.test.mjs"],
  ]) {
    const deduped = buildBunTestArgs(passedThrough, {});
    assert.equal(
      deduped.filter((arg) => arg === "--path-ignore-patterns=worktrees/**").length,
      1,
      "a caller-supplied pattern must not be duplicated",
    );
    assert.equal(deduped.at(-1), "example.test.mjs", "the positional test file must survive");
    assert.equal(deduped.filter((arg) => arg === "worktrees/**").length, 0, "the bare pattern token must be consumed");
  }
});

test("launcher applies local and CI parallelism with failure-only shared workers", () => {
  assert.deepEqual(buildBunTestArgs(["example.test.mjs"], {}), ["test", "--only-failures", "--path-ignore-patterns=tmp/**", "--path-ignore-patterns=worktrees/**", "--parallel=8", "--timeout=40000", "--no-isolate", "example.test.mjs"]);
  assert.deepEqual(buildBunTestArgs(["--shard=1/4"], { BUN_TEST_PARALLELISM: "2" }), ["test", "--only-failures", "--path-ignore-patterns=tmp/**", "--path-ignore-patterns=worktrees/**", "--parallel=2", "--timeout=10000", "--no-isolate", "--shard=1/4"]);
  for (const value of ["0", "-1", "2.5", "many"]) assert.throws(
    () => resolveBunTestParallelism({ BUN_TEST_PARALLELISM: value }),
    /positive integer/,
  );
});

// Guard: the per-test timeout MUST scale with parallelism, never silently revert to
// Bun's fixed 5000ms uniform default under parallel load (that is the #2099 flake).
test("per-test timeout scales with parallelism and pins the anti-flake ceiling", () => {
  assert.equal(resolveBunTestTimeoutMs({ BUN_TEST_PARALLELISM: "1" }), PER_TEST_TIMEOUT_BASE_MS);
  assert.equal(resolveBunTestTimeoutMs({}), PER_TEST_TIMEOUT_BASE_MS * 8);
  assert.equal(resolveBunTestTimeoutMs({ BUN_TEST_PARALLELISM: "4" }), PER_TEST_TIMEOUT_BASE_MS * 4);
  // Under any parallelism > 1 the ceiling is strictly above the unscaled 5000ms default.
  for (const p of ["2", "8", "16"]) assert.ok(resolveBunTestTimeoutMs({ BUN_TEST_PARALLELISM: p }) > 5000);
  const args = buildBunTestArgs(["example.test.mjs"], { BUN_TEST_PARALLELISM: "8" });
  assert.ok(args.includes("--timeout=40000"), `expected scaled --timeout in ${args.join(" ")}`);
  assert.ok(!args.includes("--timeout=5000"), "must not emit the unscaled 5000ms default under parallel load");
});

// A caller-provided --timeout must never survive: the managed scaled value wins, and
// no duplicate/overriding flag reaches Bun to reinstate the unscaled 5000ms wall.
test("caller-provided --timeout is dropped so the managed scaled value wins", () => {
  for (const callerTimeout of [["--timeout=5000"], ["--timeout", "5000"]]) {
    const args = buildBunTestArgs([...callerTimeout, "example.test.mjs"], { BUN_TEST_PARALLELISM: "8" });
    assert.equal(args.filter((arg) => arg.startsWith("--timeout")).length, 1, `exactly one --timeout in ${args.join(" ")}`);
    assert.ok(args.includes("--timeout=40000"), `managed scaled --timeout in ${args.join(" ")}`);
    assert.ok(!args.includes("--timeout=5000") && !args.includes("5000"), "caller 5000ms timeout must be stripped");
    assert.ok(args.includes("example.test.mjs"), "the test file arg is preserved");
  }
  // A malformed bare --timeout (no numeric value) must drop only the flag and never
  // swallow the following test file, which would silently broaden the run.
  const bare = buildBunTestArgs(["--timeout", "example.test.mjs"], { BUN_TEST_PARALLELISM: "8" });
  assert.equal(bare.filter((arg) => arg.startsWith("--timeout")).length, 1, "only the managed --timeout survives a bare caller flag");
  assert.ok(bare.includes("--timeout=40000") && bare.includes("example.test.mjs"), "bare --timeout drops the flag but keeps the test file");
});

test("launcher centrally deduplicates canonical reporting and discovery flags", () => {
  const args = buildBunTestArgs([
    "--only-failures", "--only-failures",
    "--path-ignore-patterns=tmp/**", "--path-ignore-patterns=worktrees/**", "--path-ignore-patterns", "tmp/**",
    "--path-ignore-patterns=generated/**", "example.test.mjs",
  ], {});
  assert.equal(args.filter((arg) => arg === "--only-failures").length, 1);
  assert.equal(args.filter((arg) => arg === "--path-ignore-patterns=tmp/**").length, 1);
  assert.equal(args.filter((arg) => arg === "--path-ignore-patterns=worktrees/**").length, 1);
  assert.equal(args.filter((arg) => arg === "tmp/**").length, 0);
  assert.ok(args.includes("--path-ignore-patterns=generated/**"));
});

test("explicit dots replaces failure-only reporting while keeping canonical discovery", () => {
  for (const reporter of [["--dots"], ["--reporter=dots"], ["--reporter", "dots"]]) {
    const args = buildBunTestArgs(["--only-failures", ...reporter, "example.test.mjs"], {});
    assert.equal(args.filter((arg) => arg === "--dots").length, 1);
    assert.ok(!args.includes("--only-failures"));
    assert.equal(args.filter((arg) => arg === "--path-ignore-patterns=tmp/**").length, 1);
    assert.equal(args.filter((arg) => arg === "--path-ignore-patterns=worktrees/**").length, 1);
  }
});

test("mixed dots-reporter spellings coalesce to a single canonical --dots", () => {
  for (const spellings of [
    ["--dots", "--reporter=dots"],
    ["--reporter=dots", "--dots"],
    ["--dots", "--reporter", "dots"],
    ["--dots", "--dots"],
    ["--reporter=dots", "--reporter", "dots"],
  ]) {
    const args = buildBunTestArgs([...spellings, "example.test.mjs"], {});
    assert.equal(args.filter((arg) => arg === "--dots").length, 1);
    assert.ok(!args.includes("--only-failures"));
  }
});

test("Bun summaries require a consistent terminal reporter block", () => {
  const summary = parseBunSummary("passing child says:\nnpm notice noisy tarball\n{\"heartbeat\":true}\n\n 2 pass\n 1 skip\n 0 fail\nRan 3 tests across 2 files. [123.00ms]\n");
  assert.equal(summary, "bun test: 2 pass, 1 skip, 0 fail across 2 files (123.00ms)\n");
  assert.equal(parseBunSummary("not a Bun summary\n"), null);
  assert.equal(parseBunSummary(" 2 pass\n 1 skip\n 0 fail\nRan 4 tests across 2 files. [123.00ms]\n"), null);
  assert.equal(parseBunSummary(` 0 pass\n ${"9".repeat(400)} fail\nRan ${"9".repeat(400)} tests across 1 file. [1.00ms]\n`), null);
  assert.equal(parseBunSummary(" 2 pass\n 0 fail\nRan 2 tests across 1 file. [1.00ms]\nlate exit-handler output\n 9 pass\n 0 fail\nRan 9 tests across 9 files. [9.00ms]\nspoof trailer\n"), null);
});

test("Bun 1.4.1 summaries with an expect() calls line parse; a duplicate fails closed", () => {
  const real = " 2 pass\n 1 skip\n 0 fail\n 5 expect() calls\nRan 3 tests across 2 files. [123.00ms]\n";
  assert.equal(parseBunSummary(real), "bun test: 2 pass, 1 skip, 0 fail across 2 files (123.00ms)\n");
  assert.equal(parseBunSummary(" 2 pass\n 0 fail\n 5 expect() calls\n 6 expect() calls\nRan 2 tests across 1 file. [1.00ms]\n"), null);
});

test("an unparseable summary fails closed and prints the last 20 lines of output", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `noise line ${i}`);
  await assert.rejects(
    runBunTest(["example.test.mjs"], {
      captureFactory: async () => memoryCapture(`${lines.join("\n")}\n`, []),
      spawnImpl: fakeChild(() => {}),
      stdout: { write() {} },
      stderr: { write() {} },
    }),
    (error) => /Could not parse Bun test summary/.test(error.message)
      && error.message.includes("noise line 29")
      && error.message.includes("noise line 10")
      && !error.message.includes("noise line 9\n")
      && !error.message.includes("noise line 5\n"),
  );
});

test("a zero exit with reported test failures fails closed", async () => {
  let stderr = "";
  await assert.rejects(
    runBunTest(["example.test.mjs"], {
      captureFactory: async () => memoryCapture(" 0 pass\n 1 fail\nRan 1 test across 1 file. [4.00ms]\n", []),
      spawnImpl: fakeChild(() => {}),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    }),
    /reported 1 failed test despite exiting successfully/,
  );
  assert.match(stderr, /1 fail/);
});

function fakeIntervals() {
  const active = new Set();
  return {
    active,
    setIntervalImpl(callback, delay) {
      const timer = { callback, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
      active.add(timer);
      return timer;
    },
    clearIntervalImpl(timer) { active.delete(timer); },
    tick() { for (const timer of [...active]) timer.callback(); },
  };
}

test("progress is one in-place TTY status and clears without leaking its timer", () => {
  const timers = fakeIntervals();
  let output = "";
  let clock = 0;
  const progress = createTestProgress({
    stream: { isTTY: true, write: (chunk) => { output += chunk; } },
    now: () => clock,
    ...timers,
  });
  progress.start();
  assert.equal([...timers.active][0].delay, 250);
  assert.equal([...timers.active][0].unrefCalled, true);
  clock = 1_400;
  timers.tick();
  clock = 2_600;
  timers.tick();
  progress.stop();
  assert.match(output, /^\rbun test [|/] running \(0s\)/);
  assert.match(output, /running \(1s\)/);
  assert.match(output, /running \(2s\)/);
  assert.ok(output.endsWith("\r\x1b[2K"));
  assert.equal(timers.active.size, 0);
});

test("non-TTY progress is a compact 15-second heartbeat and dots is immediately observable", () => {
  for (const [dots, initialPattern] of [[false, /^$/], [true, /^bun test: running \(--dots\) \(0s\)\n$/]]) {
    const timers = fakeIntervals();
    let output = "";
    let clock = 0;
    const progress = createTestProgress({
      stream: { isTTY: false, write: (chunk) => { output += chunk; } },
      dots,
      now: () => clock,
      ...timers,
    });
    progress.start();
    assert.equal([...timers.active][0].delay, 15_000);
    assert.equal([...timers.active][0].unrefCalled, true);
    assert.match(output, initialPattern);
    clock = 15_000;
    timers.tick();
    assert.match(output, /bun test: still running \(15s\)\n$/);
    progress.stop();
    assert.equal(timers.active.size, 0);
  }
});

function fakeChild(write, closeArgs = [0, null]) {
  return (_command, _args, options) => {
    const child = new EventEmitter();
    write(options.stdio[1]);
    queueMicrotask(() => child.emit("close", ...closeArgs));
    return child;
  };
}

function memoryCapture(content, events, { summaryError, replayError, cleanupError } = {}) {
  return {
    fd: 42,
    finish: async () => events.push("finish"),
    readTail: async () => {
      events.push("read-tail");
      if (summaryError) throw summaryError;
      return content;
    },
    replay: async (stream) => {
      events.push("replay");
      if (replayError) throw replayError;
      stream.write(content);
    },
    cleanup: async () => {
      events.push("cleanup");
      if (cleanupError) throw cleanupError;
    },
  };
}

test("successful runs suppress captured stdout and stderr and emit one compact summary", async () => {
  const events = [];
  let stdout = "";
  let stderr = "";
  const content = "npm notice noisy tarball\n{\"heartbeat\":true}\n 1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n";
  const code = await runBunTest(["example.test.mjs"], {
    captureFactory: async () => memoryCapture(content, events),
    spawnImpl: fakeChild(() => {}),
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
  });
  assert.equal(code, 0);
  assert.equal(stdout, "bun test: 1 pass, 0 skip, 0 fail across 1 file (4.00ms)\n");
  assert.equal(stderr, "");
  assert.doesNotMatch(stdout, /npm notice|heartbeat/);
  assert.deepEqual(events, ["finish", "read-tail", "cleanup"]);
});

test("the child env drops inherited run-id markers without mutating the caller env", async () => {
  // Marker names come from RUN_ID_MARKERS (DEVLOOPS_RUN_ID plus the Pi subagent
  // marker); spelling the Pi name here would trip the harness-agnostic guard.
  assert.ok(RUN_ID_MARKERS.includes("DEVLOOPS_RUN_ID"));
  const env = { ...Object.fromEntries(RUN_ID_MARKERS.map((marker) => [marker, "leak"])), UNRELATED_VAR: "kept" };
  let childEnv;
  const code = await runBunTest(["example.test.mjs"], {
    env,
    command: "bun",
    captureFactory: async () => memoryCapture(" 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n", []),
    spawnImpl: (command, args, options) => {
      childEnv = options.env;
      return fakeChild(() => {})(command, args, options);
    },
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(code, 0);
  for (const marker of RUN_ID_MARKERS) {
    assert.ok(!(marker in childEnv), `${marker} must not reach the child`);
    assert.equal(env[marker], "leak", `${marker} must stay on the caller env`);
  }
  assert.equal(childEnv.UNRELATED_VAR, "kept");
});

test("the child env drops every async-context and harness marker without mutating the caller env", async () => {
  const stripped = [...ASYNC_CONTEXT_ENV_MARKERS, CLAUDE_HARNESS_MARKER, "DEV_LOOPS_BUN_TEST_REEXEC"];
  const env = { ...Object.fromEntries(stripped.map((marker) => [marker, "1"])), UNRELATED_VAR: "kept" };
  const before = { ...env };
  let childEnv;
  const code = await runBunTest(["example.test.mjs"], {
    env,
    command: "bun",
    captureFactory: async () => memoryCapture(" 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n", []),
    spawnImpl: (command, args, options) => {
      childEnv = options.env;
      return fakeChild(() => {})(command, args, options);
    },
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(code, 0);
  for (const marker of stripped) assert.ok(!(marker in childEnv), `${marker} must not reach the child`);
  assert.deepEqual(env, before);
  assert.equal(childEnv.UNRELATED_VAR, "kept");
});

test("successful wrapper runs remove their real diagnostic spool", async () => {
  let capture;
  const code = await runBunTest(["example.test.mjs"], {
    captureFactory: async () => {
      capture = await createOutputCapture();
      return capture;
    },
    spawnImpl: fakeChild((fd) => writeSync(fd, " 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n")),
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(code, 0);
  await assert.rejects(access(capture.path));
});

test("dots stays observable while passing fixture chatter remains captured", async () => {
  for (const reporter of [["--dots"], ["--reporter=dots"], ["--reporter", "dots"]]) {
    const events = [];
    let childArgs;
    let stdout = "";
    let stderr = "";
    const timers = fakeIntervals();
    const content = "passing fixture chatter\n 1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n";
    const code = await runBunTest([...reporter, "example.test.mjs"], {
      captureFactory: async () => memoryCapture(content, events),
      spawnImpl: (_command, args) => {
        childArgs = args;
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      },
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { isTTY: false, write: (chunk) => { stderr += chunk; } },
      progressFactory: (options) => createTestProgress({ ...options, ...timers, now: () => 0 }),
    });
    assert.equal(code, 0);
    assert.ok(childArgs.includes("--dots"));
    assert.ok(!childArgs.includes("--only-failures"));
    assert.equal(stderr, "bun test: running (--dots) (0s)\n");
    assert.doesNotMatch(`${stdout}${stderr}`, /passing fixture chatter/);
    assert.equal(timers.active.size, 0);
  }
});

test("progress timers stop across normal, child-failure, signal, spawn, and capture-error outcomes", async () => {
  const summary = " 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n";
  const cases = [
    { spawnImpl: fakeChild(() => {}), captureFactory: async () => memoryCapture(summary, []) },
    { spawnImpl: fakeChild(() => {}, [2, null]), captureFactory: async () => memoryCapture("failed\n", []) },
    { spawnImpl: fakeChild(() => {}, [null, "SIGTERM"]), captureFactory: async () => memoryCapture("signaled\n", []) },
    { spawnImpl: () => { throw new Error("spawn threw"); }, captureFactory: async () => memoryCapture("", []) },
    { spawnImpl: fakeChild(() => {}), captureFactory: async () => { throw new Error("capture setup failed"); } },
    { spawnImpl: fakeChild(() => {}), captureFactory: async () => memoryCapture(summary, [], { cleanupError: new Error("capture cleanup failed") }) },
  ];
  for (const options of cases) {
    const timers = fakeIntervals();
    try {
      await runBunTest(["example.test.mjs"], {
        ...options,
        stdout: { write() {} },
        stderr: { isTTY: false, write() {} },
        progressFactory: (progressOptions) => createTestProgress({ ...progressOptions, ...timers, now: () => 0 }),
      });
    } catch {}
    assert.equal(timers.active.size, 0);
  }
});

test("descriptor capture reads a bounded tail, replays the file, and removes it", async () => {
  const capture = await createOutputCapture();
  const prefix = "first diagnostic\n";
  const suffix = " 1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n";
  writeSync(capture.fd, `${prefix}${"x".repeat(70 * 1024)}${suffix}`);
  await capture.finish();
  const tail = await capture.readTail();
  assert.ok(Buffer.byteLength(tail) <= 64 * 1024);
  assert.doesNotMatch(tail, /first diagnostic/);
  assert.match(tail, /Ran 1 test across 1 file/);
  let replay = "";
  await capture.replay({ write: (chunk) => { replay += chunk; } });
  assert.ok(replay.startsWith(prefix));
  assert.ok(replay.endsWith(suffix));
  await capture.cleanup();
  await assert.rejects(access(capture.path));
});

test("ordinary failures emit a focused digest and retain complete raw diagnostics", async () => {
  let capture;
  let stdout = "";
  let stderr = "";
  const content = [
    "bun test v1.4.1",
    "",
    "test/passing-fixture.test.mjs:",
    "UNRELATED PASSING FIXTURE CHATTER",
    "(pass) expected noisy fixture",
    "",
    "packages/core/test/default-branch-guard.test.mjs:",
    "SAME-FILE PASSING FIXTURE CHATTER",
    "(pass) another expected noisy fixture",
    "",
    "killed 1 dangling process",
    "41 | await neverSettles();",
    "              ^",
    "error: assertion context",
    "(fail) rejects default branch writes [5000.00ms]",
    "^ this test timed out after 5000ms.",
    "# Unhandled error between tests",
    "error: descendant server failed with EADDRINUSE",
    "",
    "test/later.test.mjs:",
    "LATER FILE PASSING CHATTER",
    "(pass) later noisy fixture",
    "",
    "(fail) later failing fixture [1.00ms]",
    "",
    "1 pass",
    "1 fail",
    "Ran 2 tests across 2 files. [5.01s]",
    "",
  ].join("\n");
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [7, null]),
      stdout: { write: (chunk) => { stdout += chunk; } },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 7);
    assert.equal(stdout, "");
    assert.doesNotMatch(stderr, /PASSING FIXTURE CHATTER|expected noisy fixture|later noisy fixture/);
    assert.match(stderr, /\(fail\) later failing fixture/);
    assert.match(stderr, /packages\/core\/test\/default-branch-guard\.test\.mjs:/);
    assert.match(stderr, /killed 1 dangling process/);
    assert.match(stderr, /\(fail\) rejects default branch writes \[5000\.00ms\]/);
    assert.match(stderr, /test timed out after 5000ms/);
    assert.match(stderr, /# Unhandled error between tests/);
    assert.match(stderr, /EADDRINUSE/);
    assert.match(stderr, /bun test: 1 pass, 0 skip, 1 fail across 2 files \(5\.01s\)/);
    assert.equal(stderr.match(/bun test: 1 pass, 0 skip, 1 fail/g)?.length, 1);
    assert.match(stderr, new RegExp(`Retained Bun diagnostics:\n${capture.path.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}\n`));
    assert.match(stderr, /Inspect the retained file with a pager\./);
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("failure digest keeps a whole real Bun unhandled-error block, code frame and stack included", async () => {
  let capture;
  let stderr = "";
  const dashes = "-".repeat(31);
  const content = [
    "test/loop/a.test.mjs:",
    "(pass) d3 async [0.28ms]",
    "",
    "# Unhandled error between tests",
    dashes,
    "1 | import { test } from \"bun:test\";",
    "2 | import { spawnSync } from \"node:child_process\";",
    "3 | ",
    "4 | test(\"d1 leaks a late throw\", () => {",
    "5 |   setTimeout(() => { throw new Error(\"leaked-from-leak-d timer\"); }, 100);",
    "6 |   setTimeout(() => { Promise.reject(new Error(\"leaked-from-leak-d rejection\")); }, 150);",
    "                                            ^",
    "error: leaked-from-leak-d rejection",
    "      at <anonymous> (/work/leak-d.test.mjs:6:41)",
    dashes,
    "",
    "",
    "test/loop/b.test.mjs:",
    "(pass) AFTER-BLOCK-CHATTER [0.10ms]",
    "",
    " 3 pass",
    " 1 fail",
    " 1 error",
    "Ran 4 tests across 2 files. [1.00s]",
    "",
  ].join("\n");
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [1, null]),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 1);
    const block = content.slice(content.indexOf("# Unhandled error"), content.lastIndexOf(dashes) + dashes.length);
    assert.ok(stderr.includes(block), stderr);
    assert.doesNotMatch(stderr, /AFTER-BLOCK-CHATTER/);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("failure digest closes an unhandled-error block at its second dashed line when same-file passes follow", async () => {
  let capture;
  let stderr = "";
  const dashes = "-".repeat(31);
  const content = [
    "test/loop/a.test.mjs:",
    "# Unhandled error between tests",
    dashes,
    "error: leaked rejection",
    "      at <anonymous> (/work/leak.test.mjs:6:41)",
    dashes,
    "(pass) SAME-FILE-CHATTER one [0.10ms]",
    "(pass) SAME-FILE-CHATTER two [0.10ms]",
    "",
    " 2 pass",
    " 1 error",
    "Ran 2 tests across 1 file. [1.00s]",
    "",
  ].join("\n");
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [1, null]),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 1);
    const block = content.slice(content.indexOf("# Unhandled error"), content.lastIndexOf(dashes) + dashes.length);
    assert.ok(stderr.includes(block), stderr);
    assert.doesNotMatch(stderr, /SAME-FILE-CHATTER/);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("failure digest caps multi-megabyte lines while retaining the complete raw line", async () => {
  let capture;
  let stderr = "";
  const giantLine = "x".repeat(2 * 1024 * 1024);
  const content = `test/giant.test.mjs:\n${giantLine}\n(fail) giant assertion\n0 pass\n1 fail\nRan 1 test across 1 file. [1.00ms]\n`;
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [1, null]),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 1);
    assert.ok(Buffer.byteLength(stderr) < 40 * 1024);
    assert.match(stderr, /line truncated at 16384 bytes/);
    assert.match(stderr, /\(fail\) giant assertion/);
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("failure digest caps an unbroken sequence of short diagnostic lines", async () => {
  let capture;
  let stderr = "";
  const chatter = Array.from({ length: 20_000 }, (_, index) => `diagnostic ${index}`).join("\n");
  const content = `test/chatty.test.mjs:\n(fail) chatty assertion\n${chatter}\n0 pass\n1 fail\nRan 1 test across 1 file. [1.00ms]\n`;
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [1, null]),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 1);
    assert.ok(Buffer.byteLength(stderr) < 140 * 1024);
    assert.match(stderr, /failure digest truncated at 131072 bytes/);
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("failure digest applies one byte budget across separate failing tests and headers", async () => {
  let capture;
  let stderr = "";
  const block = "diagnostic".repeat(1_000);
  const content = `${Array.from({ length: 100 }, (_, index) =>
    `test/${"long-path-".repeat(200)}failure-${index}.test.mjs:\n(fail) assertion ${index}\n${block}\n`).join("")}0 pass\n100 fail\nRan 100 tests across 100 files. [1.00ms]\n`;
  try {
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture();
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content), [1, null]),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, 1);
    assert.ok(Buffer.byteLength(stderr) < 140 * 1024);
    assert.equal(stderr.match(/failure digest truncated/g)?.length, 1);
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("nonzero and signaled runs preserve failure", async () => {
  for (const [closeArgs, expected] of [[[7, null], 7], [[null, "SIGTERM"], 1]]) {
    const events = [];
    let stderr = "";
    const content = "first diagnostic\nlast diagnostic\n";
    const code = await runBunTest(["example.test.mjs"], {
      captureFactory: async () => memoryCapture(content, events),
      spawnImpl: fakeChild(() => {}, closeArgs),
      stderr: { write: (chunk) => { stderr += chunk; } },
    });
    assert.equal(code, expected);
    assert.match(stderr, /first diagnostic\nlast diagnostic\n/);
    if (closeArgs[1]) assert.match(stderr, /SIGTERM/);
    assert.deepEqual(events, ["finish", "replay"]);
  }
});

test("a child that closes without a code or signal replays diagnostics and reports abnormal termination", async () => {
  const events = [];
  let stderr = "";
  const code = await runBunTest(["example.test.mjs"], {
    captureFactory: async () => memoryCapture("child diagnostics\n", events),
    spawnImpl: fakeChild(() => {}, [null, null]),
    stderr: { write: (chunk) => { stderr += chunk; } },
  });
  assert.equal(code, 1);
  assert.match(stderr, /child diagnostics\n/);
  assert.match(stderr, /closed without an exit code or signal/);
  assert.deepEqual(events, ["finish", "replay"]);
});

test("capture finalization failure retains its real tempfile for inspection", async () => {
  const events = [];
  let closeAttempts = 0;
  let capture;
  let stderr = "";
  try {
    await assert.rejects(
      runBunTest(["example.test.mjs"], {
        captureFactory: async () => {
          capture = await createOutputCapture({
            closeHandle: async (handle) => {
              closeAttempts += 1;
              events.push(`close-${closeAttempts}`);
              if (closeAttempts === 1) throw new Error("close failed");
              await handle.close();
            },
          });
          return capture;
        },
        spawnImpl: fakeChild((fd) => writeSync(fd, "real tempfile diagnostics\n")),
        stderr: { write: (chunk) => { stderr += chunk; events.push("digest"); } },
      }),
      /capture finalization failed/,
    );
    assert.match(stderr, /failed before a structured failure block/);
    assert.match(stderr, /Retained Bun diagnostics:/);
    assert.equal(await readFile(capture.path, "utf8"), "real tempfile diagnostics\n");
    assert.deepEqual(events, ["close-1", "digest", "digest", "digest", "close-2"]);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("spawn and capture failures stay loud and retain captured failures", async () => {
  for (const failure of ["spawn", "summary", "replay"]) {
    const events = [];
    let stderr = "";
    const content = "complete diagnostics\n";
    const capture = memoryCapture(content, events, {
      summaryError: failure === "summary" ? new Error("tail read failed") : undefined,
      replayError: failure === "replay" ? new Error("replay failed") : undefined,
    });
    capture.path = "/tmp/dev-loops-test-retained.log";
    const spawnImpl = failure === "spawn"
      ? () => { const child = new EventEmitter(); queueMicrotask(() => child.emit("error", new Error("spawn denied"))); return child; }
      : fakeChild(() => {}, failure === "replay" ? [3, null] : [0, null]);
    await assert.rejects(
      runBunTest(["example.test.mjs"], { captureFactory: async () => capture, spawnImpl, stderr: { write: (chunk) => { stderr += chunk; } } }),
      new RegExp(failure === "spawn" ? "spawn denied" : failure === "summary" ? "tail read failed" : `${failure} failed`),
    );
    assert.ok(events.includes("replay"));
    assert.ok(!events.includes("cleanup"));
    if (["spawn", "summary"].includes(failure)) assert.match(stderr, /complete diagnostics/);
    assert.match(stderr, /Retained Bun diagnostics:/);
  }
});

test("cleanup errors retain a complete raw log before and after output unlink", async () => {
  const content = "first real diagnostic\nlast real diagnostic\n 1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n";
  for (const unlinkOutput of [false, true]) {
    let capture;
    let stdout = "";
    let stderr = "";
    try {
      await assert.rejects(runBunTest(["example.test.mjs"], {
        captureFactory: async () => {
          capture = await createOutputCapture({
            removeDirectory: async () => {
              if (unlinkOutput) await rm(capture.path, { force: true });
              throw new Error("partial removal failed");
            },
          });
          return capture;
        },
        spawnImpl: fakeChild((fd) => writeSync(fd, content)),
        stdout: { write: (chunk) => { stdout += chunk; } },
        stderr: { write: (chunk) => { stderr += chunk; } },
      }), /partial removal failed/);
      assert.equal(stdout, "");
      assert.doesNotMatch(stderr, /first real diagnostic|last real diagnostic/);
      assert.match(stderr, /Retained Bun diagnostics:/);
      assert.equal(await readFile(capture.path, "utf8"), content);
    } finally {
      if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
    }
  }
});

test("failed restoration keeps the byte-complete descriptor available for retry", async () => {
  let capture;
  const content = "first diagnostic\nlast diagnostic\n";
  try {
    capture = await createOutputCapture({
      removeDirectory: async (directory) => {
        await rm(directory, { recursive: true, force: true });
        await writeFile(directory, "temporarily blocks restoration");
        throw new Error("partial removal failed");
      },
    });
    writeSync(capture.fd, content);
    await assert.rejects(capture.cleanup(), /capture removal and restoration failed/);
    await rm(path.dirname(capture.path), { force: true });
    await capture.retain();
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("a pre-copy stat error retains the original spool without truncating its inode", async () => {
  let capture;
  const content = "first diagnostic\nlast diagnostic\n";
  try {
    capture = await createOutputCapture({
      removeDirectory: async () => { throw new Error("removal failed"); },
      statFile: async () => { const error = new Error("transient stat failure"); error.code = "EIO"; throw error; },
    });
    writeSync(capture.fd, content);
    await assert.rejects(capture.cleanup(), /capture removal and restoration failed/);
    await capture.retain();
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("restoration retry replaces a partial output file before closing the replay descriptor", async () => {
  let capture;
  let restoreAttempts = 0;
  const content = "first diagnostic\nlast diagnostic\n";
  try {
    capture = await createOutputCapture({
      removeDirectory: async () => {
        await rm(capture.path, { force: true });
        throw new Error("partial removal failed");
      },
      statFile: async () => { const error = new Error("missing"); error.code = "ENOENT"; throw error; },
      openRestoreFile: async (file) => {
        const writer = await open(file, "w");
        restoreAttempts += 1;
        if (restoreAttempts > 1) return writer;
        return {
          async write(buffer) {
            await writer.write(buffer.subarray(0, 5));
            throw new Error("mid-copy failure");
          },
          close: () => writer.close(),
        };
      },
    });
    writeSync(capture.fd, content);
    await assert.rejects(capture.cleanup(), /capture removal and restoration failed/);
    assert.equal(restoreAttempts, 1);
    await capture.retain();
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("descriptor cleanup attempts spool removal even when close reports failure", async () => {
  const capture = await createOutputCapture({ closeHandle: async (handle) => { await handle.close(); throw new Error("close failure"); } });
  writeSync(capture.fd, "diagnostics\n");
  await assert.rejects(capture.cleanup(), /close failure/);
  await assert.rejects(access(capture.path));
});

test("descriptor cleanup falls back to fd closure after the removed spool handle rejects", async () => {
  let fallbackFd;
  const capture = await createOutputCapture({
    closeReplayHandle: async (handle) => { await handle.close(); throw new Error("handle close failed"); },
    closeFileDescriptor: (fd) => { fallbackFd = fd; },
  });
  writeSync(capture.fd, "diagnostics\n");
  await capture.cleanup();
  assert.equal(fallbackFd >= 0, true);
  await assert.rejects(access(capture.path));
});

test("dual descriptor-close failure restores the removed spool before retention", async () => {
  let capture;
  let stderr = "";
  const content = "diagnostics before dual close failure\n 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n";
  try {
    await assert.rejects(runBunTest(["example.test.mjs"], {
      captureFactory: async () => {
        capture = await createOutputCapture({
          closeReplayHandle: async () => { throw new Error("handle close failed"); },
          closeFileDescriptor: () => { throw new Error("fd close failed"); },
        });
        return capture;
      },
      spawnImpl: fakeChild((fd) => writeSync(fd, content)),
      stdout: { write() {} },
      stderr: { write: (chunk) => { stderr += chunk; } },
    }), /failure finalization failed/);
    assert.match(stderr, /Retained Bun diagnostics:/);
    assert.equal(await readFile(capture.path, "utf8"), content);
  } finally {
    if (capture) await rm(path.dirname(capture.path), { recursive: true, force: true });
  }
});

test("all package scripts that invoke Bun's test runner route through the wrapper", async () => {
  const pkg = JSON.parse(await readFile(path.resolve(import.meta.dir, "../../package.json"), "utf8"));
  for (const [name, script] of Object.entries(pkg.scripts)) {
    if (/\bbun\s+test\b/.test(script)) assert.match(script, /scripts\/run-bun-test\.mts/, name);
  }
  for (const name of ["test:all", "test:assets", "test:doc-guard", "test:extension", "test:scripts", "test:core", "test:dev-loop", "test:pack"]) {
    assert.match(pkg.scripts[name], /scripts\/run-bun-test\.mts/, name);
  }
});

test("canonical Bun discovery probe", () => {
  assert.equal(1, 1);
});

test("canonical execution excludes matching tests in two repository tmp namespaces", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const relative = "test/loop/run-bun-test.test.mjs";
  const invocation = await mkdtemp(path.join(tmpdir(), "dev-loops-tmp-probe-"));
  const token = path.basename(invocation);
  const stale = [path.join("tmp/worktrees", token), path.join("tmp/copilot-loop", token)];
  try {
    for (const namespace of stale) {
      const target = path.join(root, namespace, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, `import { test } from "bun:test";\ntest("canonical Bun discovery probe", () => { throw new Error("TMP LEAK ${namespace}"); });\n`);
    }
    const child = Bun.spawn([
      process.execPath, "scripts/run-bun-test.mjs",
      "--test-name-pattern=canonical Bun discovery probe", relative,
    ], { cwd: root, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_TEST_PARALLELISM: "1" } });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    assert.equal(exitCode, 0, stderr);
    assert.match(stdout, /1 pass, 0 skip, 0 fail across 1 file/);
    assert.doesNotMatch(`${stdout}\n${stderr}`, /TMP LEAK/);
  } finally {
    await Promise.all([...stale.map((namespace) => rm(path.join(root, namespace), { recursive: true, force: true })), rm(invocation, { recursive: true, force: true })]);
  }
});

test("launcher expands the complete inventory without consuming Bun flags", async () => {
  const args = await resolveBunTestFiles(["--shard=2/4", "--all"]);
  assert.equal(args[0], "--shard=2/4");
  assert.deepEqual(args.slice(1), await discoverRepositoryTests());
  for (const file of ["test/loop/test-inventory.test.mjs", "packages/core/test/config.test.mjs", "skills/dev-loop/scripts/render-template.test.mjs"]) assert.ok(args.includes(file));
});

test("referencing expands exactly the literal matches in the canonical inventory", async () => {
  const root = path.resolve(import.meta.dir, "../..");
  const reference = "skills/loop-grill/SKILL.md";
  const expected = [];
  for (const file of await discoverRepositoryTests()) {
    if ((await readFile(path.join(root, file), "utf8")).includes(reference)) expected.push(file);
  }
  const args = await resolveBunTestFiles(["--dots", "--referencing", reference]);
  assert.deepEqual(args, ["--dots", ...expected]);
  assert.ok(args.includes("test/loop/loop-grill-writeback-contract.test.mjs"));
  assert.ok(!args.includes("packages/core/test/config.test.mjs"));
});

test("referencing reads are rooted at the inventory and file errors fail loudly", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bun-referencing-"));
  try {
    await writeFile(path.join(root, "literal.test.mjs"), "skills/docs/a.b.md");
    const options = { repoRoot: root, discover: async () => ["literal.test.mjs"] };
    assert.deepEqual(await resolveBunTestFiles(["--referencing", "skills/docs/a.b.md"], options), ["literal.test.mjs"]);
    assert.deepEqual(await resolveBunTestFiles(["--referencing", "skills/docs/aXb.md"], options), []);
    const names = { "mts.test.mjs": "scripts/a.mts", "mjs.test.mjs": "scripts/a.mjs", "ts.test.mjs": "scripts/a.ts" };
    for (const [file, name] of Object.entries(names)) await writeFile(path.join(root, file), name);
    const sources = { repoRoot: root, discover: async () => Object.keys(names) };
    assert.deepEqual(await resolveBunTestFiles(["--referencing", "scripts/a.mts"], sources), ["mts.test.mjs", "mjs.test.mjs"]);
    assert.deepEqual(await resolveBunTestFiles(["--referencing", "scripts/a.mjs"], sources), ["mjs.test.mjs"]);
    await assert.rejects(resolveBunTestFiles(["--referencing", "anything"], {
      repoRoot: root, discover: async () => ["missing.test.mjs"],
    }), /ENOENT/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("zero referencing matches exit before progress, capture or spawning", async () => {
  let output = "";
  const reference = ["__no_matching", "contract_2508__"].join("_");
  assert.equal(await runBunTest(["--dots", "--referencing", reference], {
    stdout: { write: (chunk) => { output += chunk; } },
    progressFactory: () => assert.fail("must not start progress"),
    captureFactory: () => assert.fail("must not capture"),
    spawnImpl: () => assert.fail("must not spawn tests"),
  }), 0);
  assert.equal(output.trim().split("\n").length, 1);
  assert.ok(output.includes(reference));
});

test("referencing CLI exits safely for no matches and malformed selectors", async () => {
  const missing = ["__missing", "reference_2508__"].join("_");
  for (const [args, code, message] of [
    [["--referencing", missing], 0, new RegExp(missing)],
    [["--referencing"], 1, /--referencing.*value/],
    [["--referencing=skills/loop-grill/SKILL.md"], 1, /--referencing.*value/],
    [["--referencing="], 1, /--referencing.*value/],
    [["--referencing", "--dots"], 1, /--referencing.*value/],
    [["--all", "--referencing", "skills/docs/x.md"], 1, /--referencing.*--all/],
    [["--referencing", "x", "--referencing", "y"], 1, /--referencing.*once/],
    [["test/loop/a.test.mjs", "--referencing", "no/such/path"], 1, /--referencing.*positional/],
    [["test/loop/a.test.mjs", "--referencing", "skills/loop-grill/SKILL.md"], 1, /--referencing.*positional/],
    [["--referencing", "skills/loop-grill/SKILL.md", "--all"], 1, /--referencing.*--all/],
    [["--referencing", "no/such/path", "test/loop"], 1, /--referencing.*positional/],
    [["--referencing", "no/such/path", "packages/core/test"], 1, /--referencing.*positional/],
    [["--referencing", missing, "--timeout", "test/loop"], 1, /--referencing.*positional/],
    [["--referencing", missing, "--reporter", "test/loop"], 1, /--referencing.*positional/],
    [["--referencing", missing, "--path-ignore-patterns", "test/loop"], 1, /--referencing.*positional/],
    [["--referencing", missing, "--timeout", "5000"], 0, new RegExp(missing)],
    [["--referencing", missing, "--reporter", "dots"], 0, new RegExp(missing)],
    [["--referencing", missing, "--dots"], 0, new RegExp(missing)],
    [[], 1, /test file.*directory.*--referencing.*--all/],
    [[""], 1, /test file.*directory.*--referencing.*--all/],
    [["-t", "no such name"], 1, /test file.*directory.*--referencing.*--all/],
  ]) {
    const child = Bun.spawn([process.execPath, "scripts/run-bun-test.mjs", ...args], {
      cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe",
      env: { ...process.env, BUN_BIN: "/__must_not_spawn_bun_tests_2508__" },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    assert.equal(exitCode, code, stderr);
    assert.match(stdout + stderr, message);
    assert.doesNotMatch(stdout + stderr, /ENOENT|Retained Bun diagnostics/);
  }
});

test("the default test command is Bun even when the host runtime is Node", () => {
  assert.equal(resolveBunCommand({}, { node: "24.0.0" }), "bun");
  assert.equal(resolveBunCommand({}, { bun: "1.4.1", node: "24.0.0" }), process.execPath);
  assert.equal(resolveBunCommand({ BUN_BIN: "/opt/bun" }, { node: "24.0.0" }), "/opt/bun");
});

test("a child that fails before any output yields a non-zero result, and a clean exit with no summary fails closed", async () => {
  const code = await runBunTest(["example.test.mjs"], {
    captureFactory: async () => memoryCapture("", []),
    spawnImpl: fakeChild(() => {}, [1, null]),
    stdout: { write() {} },
    stderr: { write() {} },
  });
  assert.equal(code, 1);
  await assert.rejects(runBunTest(["example.test.mjs"], {
    captureFactory: async () => memoryCapture("", []),
    spawnImpl: fakeChild(() => {}, [0, null]),
    stdout: { write() {} },
    stderr: { write() {} },
  }), /Could not parse Bun test summary/);
});

test("shared child result settles when a spawn error has no close event", async () => {
  const child = new EventEmitter();
  const error = new Error("spawn failed");
  const result = childResult(child);
  child.emit("error", error);
  assert.deepEqual(await result, { code: 1, error, signal: undefined });
});

test("runBunTest refuses a worktree whose @dev-loops/core is unresolved or escapes to main (WORKTREE-DEPS-ISOLATED)", async () => {
  const main = await mkdtemp(path.join(tmpdir(), "core-res-"));
  try {
    const wt = path.join(main, "tmp", "worktrees", "wt");
    await mkdir(path.join(main, "packages", "core"), { recursive: true });
    await mkdir(path.join(main, "node_modules", "@dev-loops"), { recursive: true });
    await symlink(path.join(main, "packages", "core"), path.join(main, "node_modules", "@dev-loops", "core"));
    await mkdir(path.join(wt, "packages", "core"), { recursive: true });
    const opts = { repoRoot: wt, spawnImpl: () => assert.fail("must not spawn") };

    // Missing worktree node_modules: resolves up the tree to main's copy.
    assert.equal(checkCoreResolutionBeforeImport(wt).code, "worktree_core_escapes");
    await assert.rejects(runBunTest(["example.test.mjs"], opts), (error) => {
      assert.equal(error.code, "worktree_core_escapes");
      assert.match(error.message, /WORKTREE-DEPS-ISOLATED/);
      assert.match(error.message, /bun install --frozen-lockfile/);
      return true;
    });

    // Link to main's core from inside the worktree.
    await mkdir(path.join(wt, "node_modules", "@dev-loops"), { recursive: true });
    await symlink(path.join(main, "packages", "core"), path.join(wt, "node_modules", "@dev-loops", "core"));
    assert.equal(checkCoreResolutionBeforeImport(wt).code, "worktree_core_escapes");

    // No main copy anywhere above and no link: unresolved.
    const lone = await mkdtemp(path.join(tmpdir(), "core-lone-"));
    try {
      await mkdir(path.join(lone, "packages", "core"), { recursive: true });
      { const r = checkCoreResolutionBeforeImport(lone); assert.equal(r.ok, false); assert.ok(["worktree_core_unresolved", "worktree_core_escapes"].includes(r.code), "an ancestor of tmpdir may already resolve a core"); }
      assert.equal(checkCoreResolutionBeforeImport(path.join(lone, "none")).ok, true, "no packages/core is vacuously ok");
    } finally { await rm(lone, { recursive: true, force: true }); }

    // Link to its own packages/core: ok, and runBunTest proceeds.
    await rm(path.join(wt, "node_modules"), { recursive: true, force: true });
    await mkdir(path.join(wt, "node_modules", "@dev-loops"), { recursive: true });
    await symlink(path.join(wt, "packages", "core"), path.join(wt, "node_modules", "@dev-loops", "core"));
    assert.equal(checkCoreResolutionBeforeImport(wt).ok, true);
    let spawned = false;
    const content = "1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n";
    const code = await runBunTest(["example.test.mjs"], {
      repoRoot: wt,
      captureFactory: async () => memoryCapture(content, []),
      spawnImpl: (...a) => { spawned = true; return fakeChild(() => {})(...a); },
      stdout: { write() {} }, stderr: { write() {} },
    });
    assert.equal(code, 0);
    assert.ok(spawned);
  } finally { await rm(main, { recursive: true, force: true }); }
});

test("runBunTest refuses a worktree whose @dev-loops/gh-wire link is missing or points to another checkout (WORKTREE-DEPS-ISOLATED)", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "wire-res-"));
  try {
    const main = path.join(root, "main");
    const wt = path.join(main, "tmp", "worktrees", "wt");
    const link = async (checkout, name, target = checkout) => {
      await mkdir(path.join(checkout, "node_modules", "@dev-loops"), { recursive: true });
      await symlink(path.join(target, "packages", name), path.join(checkout, "node_modules", "@dev-loops", name));
    };
    for (const checkout of [main, wt]) {
      for (const name of ["core", "gh-wire"]) await mkdir(path.join(checkout, "packages", name), { recursive: true });
    }
    await link(wt, "core");
    const refused = async (code) => {
      assert.equal(checkCoreResolutionBeforeImport(wt).code, code);
      await assert.rejects(runBunTest(["example.test.mjs"], { repoRoot: wt, spawnImpl: () => assert.fail("must not spawn") }), (error) => {
        assert.equal(error.code, code);
        assert.match(error.message, /@dev-loops\/gh-wire.*WORKTREE-DEPS-ISOLATED.*bun install --frozen-lockfile/);
        return true;
      });
    };

    // No link anywhere at or above the worktree.
    await refused("worktree_core_unresolved");
    // Missing in the worktree: resolves up the tree to main's copy.
    await link(main, "gh-wire");
    await refused("worktree_core_escapes");
    // Linked to another checkout from inside the worktree.
    await link(wt, "gh-wire", main);
    await refused("worktree_core_escapes");

    await rm(path.join(wt, "node_modules", "@dev-loops", "gh-wire"));
    await link(wt, "gh-wire");
    assert.equal(checkCoreResolutionBeforeImport(wt).ok, true);

    // Core resolves from packages/core first: a nested link wins over the correct root link.
    const nested = path.join(wt, "packages", "core", "node_modules", "@dev-loops");
    await mkdir(nested, { recursive: true });
    await symlink(path.join(main, "packages", "gh-wire"), path.join(nested, "gh-wire"));
    await refused("worktree_core_escapes");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("the CLI refuses an unresolved worktree core before any @dev-loops/core import (typed message, not ERR_MODULE_NOT_FOUND)", async () => {
  const fx = await mkdtemp(path.join(tmpdir(), "core-cli-"));
  try {
    await mkdir(path.join(fx, "scripts"), { recursive: true });
    await mkdir(path.join(fx, "packages", "core"), { recursive: true });
    await writeFile(path.join(fx, "scripts", "run-bun-test.mts"), await readFile(new URL("../../scripts/run-bun-test.mts", import.meta.url), "utf8"));
    const proc = Bun.spawn([process.execPath, path.join(fx, "scripts", "run-bun-test.mts"), "x.test.mjs"], { cwd: fx, stdout: "pipe", stderr: "pipe" });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    assert.equal(code, 1);
    assert.match(stderr, /WORKTREE-DEPS-ISOLATED/);
    assert.match(stderr, /worktree_core_(unresolved|escapes)/);
    assert.doesNotMatch(stderr, /ERR_MODULE_NOT_FOUND|Cannot find/);
  } finally { await rm(fx, { recursive: true, force: true }); }
});

test.skipIf(Boolean(spawnSync("node", ["--version"]).error))("the Node entry re-executes the script under Bun so Bun.Glob discovery works", () => {
  const script = path.resolve(import.meta.dir, "../../scripts/run-bun-test.mts");
  const r = spawnSync("node", [script, "--referencing", `unreferenced-${"needle"}-${process.pid}`], { encoding: "utf8", env: { ...process.env, BUN_BIN: process.execPath } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /No tests reference/);
  const loop = spawnSync("node", [script, "--referencing", "x"], { encoding: "utf8", env: { ...process.env, BUN_BIN: "node" } });
  assert.equal(loop.status, 1);
  assert.match(loop.stderr, /re-exec target is not Bun/);
});

test("isEntryScript uses import.meta.main when defined and compares paths on Node 24.0 and 24.1", () => {
  const url = new URL("../../scripts/run-bun-test.mts", import.meta.url).href;
  const script = path.resolve(import.meta.dir, "../../scripts/run-bun-test.mts");
  assert.equal(isEntryScript(true, "/other.mjs", url), true);
  assert.equal(isEntryScript(false, script, url), false);
  assert.equal(isEntryScript(undefined, script, url), true);
  assert.equal(isEntryScript(undefined, "/other.mjs", url), false);
  assert.equal(isEntryScript(undefined, undefined, url), false);
});

test("runBunTest discovers test files in repoRoot and spawns with cwd repoRoot", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "run-bun-test-root-"));
  try {
    await mkdir(path.join(root, "test"), { recursive: true });
    await writeFile(path.join(root, "test", "fixture.test.mjs"), "// fixture-needle\n");
    let spawned;
    const code = await runBunTest(["--referencing", "fixture-needle"], {
      repoRoot: root,
      captureFactory: async () => memoryCapture("1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]\n", []),
      spawnImpl: (command, args, options) => { spawned = { args, options }; return fakeChild(() => {})(command, args, options); },
      stdout: { write() {} }, stderr: { write() {} },
    });
    assert.equal(code, 0);
    assert.ok(spawned.args.includes("test/fixture.test.mjs"));
    assert.equal(spawned.options.cwd, root);
  } finally { await rm(root, { recursive: true, force: true }); }
});
