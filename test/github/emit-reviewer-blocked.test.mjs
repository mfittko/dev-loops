import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import { runCli } from "../../scripts/github/emit-reviewer-blocked.mts";
import { consolidateFanin } from "@dev-loops/core/loop/gate-fanin";
import { runForCode } from "../_helpers.mjs";

const main = (argv, io) => runForCode(runCli, argv, io);

const HEAD_SHA = "c".repeat(40);
const RUN = "run-1";

async function withTmpDir(fn) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "dev-loops-emit-reviewer-blocked-"));
  try {
    return await fn(tmpDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function readArtifacts(dir) {
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const artifacts = [];
  for (const name of entries.filter((n) => n.endsWith(".json")).sort()) {
    artifacts.push(JSON.parse(await readFile(path.join(dir, name), "utf8")));
  }
  return artifacts;
}

test("--help exits 0", async () => {
  const code = await main(["--help"]);
  assert.equal(code, 0);
});

test("requires --head-sha/--angles/--model-turns/--tool-calls/--findings-dir (--run is optional)", async () => {
  assert.equal(await main([]), 2);
  assert.equal(await main(["--run", RUN, "--head-sha", HEAD_SHA]), 2);
});

test("--run is optional: an explicit empty value is still rejected", async () => {
  assert.equal(await main(["--run", "--head-sha", HEAD_SHA, "--angles", "a", "--model-turns", "0", "--tool-calls", "0", "--findings-dir", "unused"]), 2);
});

test("--run defaults to --head-sha when omitted, and the resulting blocked artifact still writes correctly", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--head-sha", HEAD_SHA,
      "--angles", "a,b", "--completed-angles", "a",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].angle, "b");
    assert.equal(artifacts[0].headSha, HEAD_SHA);
    assert.equal(artifacts[0].reason, "reviewer_budget_exhausted");
  });
});

test("a) budget exhausted with partial coverage writes blocked artifacts for EXACTLY the unreviewed angles", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a,b,c", "--completed-angles", "a",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 2);
    assert.deepEqual(artifacts.map((a) => a.angle).sort(), ["b", "c"]);
    for (const artifact of artifacts) {
      assert.equal(artifact.verdict, "blocked");
      assert.equal(artifact.headSha, HEAD_SHA);
      assert.deepEqual(artifact.unreviewedAngles, ["b", "c"]);
      assert.equal(artifact.reason, "reviewer_budget_exhausted");
    }
  });
});

test("b) budget exhausted with all angles completed still writes a blocked artifact for EVERY assigned angle (never clean)", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a,b", "--completed-angles", "a,b",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 2);
    assert.deepEqual(artifacts.map((a) => a.angle).sort(), ["a", "b"]);
    for (const artifact of artifacts) {
      assert.equal(artifact.verdict, "blocked");
      assert.equal(artifact.reason, "reviewer_budget_exhausted");
      assert.deepEqual(artifact.unreviewedAngles, []);
    }
  });
});

test("c) within budget and fully covered exits 1 and writes nothing", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a", "--completed-angles", "a",
      "--model-turns", "10", "--tool-calls", "10",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 1);
    assert.deepEqual(await readArtifacts(findingsDir), []);
  });
});

test("d) incomplete coverage within budget writes blocked artifacts for exactly the missing angles", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a,b,c", "--completed-angles", "a",
      "--model-turns", "10", "--tool-calls", "10",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const artifacts = await readArtifacts(findingsDir);
    assert.deepEqual(artifacts.map((a) => a.angle).sort(), ["b", "c"]);
    for (const artifact of artifacts) {
      assert.equal(artifact.reason, "reviewer_coverage_incomplete");
    }
  });
});

test("e) cross-harness parity: pi/claude/codex produce byte-identical artifact bodies", async () => {
  await withTmpDir(async (tmpDir) => {
    const bodies = {};
    for (const harness of ["pi", "claude", "codex"]) {
      const findingsDir = path.join(tmpDir, harness);
      const code = await main([
        "--run", RUN, "--head-sha", HEAD_SHA,
        "--angles", "a,b", "--completed-angles", "a",
        "--model-turns", "10", "--tool-calls", "10",
        "--findings-dir", findingsDir,
        "--harness", harness,
      ]);
      assert.equal(code, 0);
      const [entry] = await readdir(findingsDir);
      bodies[harness] = await readFile(path.join(findingsDir, entry), "utf8");
    }
    assert.equal(bodies.pi, bodies.claude);
    assert.equal(bodies.claude, bodies.codex);
  });
});

test("f) a produced blocked artifact directory cannot consolidate clean via consolidateFanin", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a,b,c", "--completed-angles", "a",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const angleResults = await readArtifacts(findingsDir);
    const result = consolidateFanin({ angleResults });
    assert.equal(result.verdict, "blocked");
  });
});

// Copilot review (thread 2, issue 2155): the blocked artifact now writes to
// the CANONICAL per-angle path `<angle>.json` (sanitizeScopeSegment-d for
// filesystem safety only) — the SAME path the scoped reviewer's own normal
// artifact for that angle uses (see the findings write path rule in agents/templates/review.md).
// Two distinct angles that sanitize-collide (e.g. "a/b" and
// "a-b" both sanitize to "a-b") landing in the SAME file is therefore a
// PRE-EXISTING property of the whole per-angle artifact scheme — every
// reviewer artifact uses `<angle>.json` — not something this producer
// introduces; consolidate-fanin.mjs keys on the artifact's own `angle`
// field and fails closed on a genuine same-angle duplicate regardless.
test("g) sanitize-colliding angles land in the SAME canonical file (last write wins), matching the reviewer's own per-angle scheme", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "a/b,a-b",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    const entries = await readdir(findingsDir);
    assert.deepEqual(entries, ["a-b.json"]);
    const artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].angle, "a-b", "later angle in the list wins the shared canonical filename");
  });
});

// Copilot review (thread 2, issue 2155): on a sanctioned same-head retry, the
// reviewer writes its own normal `<angle>.json` artifact for the
// previously-blocked angle into the SAME --findings-dir. Because the blocked
// producer now uses that same canonical filename, the normal artifact
// OVERWRITES the stale blocked one — no coexisting second file, no ambiguous
// same-angle duplicate — so fan-in is not permanently stuck blocked.
test("h) a same-head retry's normal artifact supersedes the stale blocked artifact for the same angle", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const code = await main([
      "--run", RUN, "--head-sha", HEAD_SHA,
      "--angles", "coverage",
      "--model-turns", "10", "--tool-calls", "51",
      "--findings-dir", findingsDir,
    ]);
    assert.equal(code, 0);
    let artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].verdict, "blocked");

    // The retry: the scoped reviewer writes its own normal clean artifact for
    // the same angle at the canonical <angle>.json path.
    await writeFile(
      path.join(findingsDir, "coverage.json"),
      `${JSON.stringify({ angle: "coverage", verdict: "clean", headSha: HEAD_SHA, findings: [] }, null, 2)}\n`,
      "utf8",
    );

    artifacts = await readArtifacts(findingsDir);
    assert.equal(artifacts.length, 1, "exactly one artifact remains for the angle");
    assert.equal(artifacts[0].verdict, "clean", "the normal artifact supersedes the stale blocked one");
    const result = consolidateFanin({ angleResults: artifacts });
    assert.notEqual(result.verdict, "blocked");
  });
});

test("i) --max-model-turns/--max-tool-calls set the enforced budget and land in each blocked artifact", async () => {
  await withTmpDir(async (tmpDir) => {
    const run = (dir, turns, calls, extra = []) => main([
      "--head-sha", HEAD_SHA, "--angles", "a,b", "--completed-angles", "a,b",
      "--model-turns", turns, "--tool-calls", calls,
      "--max-model-turns", "70", "--max-tool-calls", "75", ...extra,
      "--findings-dir", path.join(tmpDir, dir),
    ]);
    // Within the passed budget and fully covered: refused, nothing written.
    assert.equal(await run("within", "51", "53"), 1);
    assert.deepEqual(await readArtifacts(path.join(tmpDir, "within")), []);
    // Over the passed budget: blocked, each artifact records that budget.
    assert.equal(await run("over", "51", "76"), 0);
    const artifacts = await readArtifacts(path.join(tmpDir, "over"));
    assert.equal(artifacts.length, 2);
    for (const artifact of artifacts) {
      assert.equal(artifact.reason, "reviewer_budget_exhausted");
      assert.deepEqual(artifact.budget, { maxModelTurns: 70, maxToolCalls: 75 });
    }
  });
});

test("j) the floor budget applies without the flags; one flag alone or an out-of-range budget exits 2", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    const base = ["--head-sha", HEAD_SHA, "--angles", "a", "--completed-angles", "a", "--model-turns", "51", "--tool-calls", "53", "--findings-dir", findingsDir];
    assert.equal(await main(base), 0);
    assert.deepEqual((await readArtifacts(findingsDir))[0].budget, { maxModelTurns: 45, maxToolCalls: 50 });
    assert.equal(await main([...base, "--max-model-turns", "70"]), 2);
    assert.equal(await main([...base, "--max-model-turns", "40", "--max-tool-calls", "50"]), 2);
    assert.equal(await main([...base, "--max-model-turns", "96", "--max-tool-calls", "100"]), 2);
  });
});

test("--unit-bound accepts a packed unit above 5 angles; a partial completion blocks the unreviewed angles and cannot consolidate clean", async () => {
  await withTmpDir(async (tmpDir) => {
    const angles = "a,b,c,d,e,f,g";
    const common = ["--run", RUN, "--head-sha", HEAD_SHA, "--angles", angles, "--completed-angles", "a,b,c,d,e", "--model-turns", "10", "--tool-calls", "10"];
    const refusedDir = path.join(tmpDir, "refused");
    const realWrite = process.stderr.write;
    let err = "";
    process.stderr.write = (chunk) => { err += chunk; return true; };
    try {
      assert.equal(await main([...common, "--findings-dir", refusedDir]), 2, "a missing bound means 5, so 7 angles are refused");
    } finally {
      process.stderr.write = realWrite;
    }
    assert.match(err, /--unit-bound/);
    assert.equal(await main([...common, "--findings-dir", refusedDir, "--unit-bound", "0"]), 2);
    const findingsDir = path.join(tmpDir, "findings");
    assert.equal(await main([...common, "--findings-dir", findingsDir, "--unit-bound", "10"]), 0);
    const artifacts = await readArtifacts(findingsDir);
    assert.deepEqual(artifacts.map((a) => a.angle).sort(), ["f", "g"]);
    assert.ok(artifacts.every((a) => a.verdict === "blocked" && a.reason === "reviewer_coverage_incomplete"));
    assert.equal(consolidateFanin({ angleResults: artifacts }).verdict, "blocked");
  });
});

test("issue 3416: a blocked result never overwrites a finished artifact and carries a recovery", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(findingsDir, { recursive: true });
    const finished = { angle: "b", verdict: "clean", headSha: HEAD_SHA, findings: [] };
    await writeFile(path.join(findingsDir, "b.json"), JSON.stringify(finished));
    const out = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
    let code;
    try {
      code = await main(["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a,b", "--completed-angles", "a", "--model-turns", "10", "--tool-calls", "51", "--findings-dir", findingsDir]);
    } finally {
      process.stdout.write = write;
    }
    assert.equal(code, 1);
    assert.match(JSON.parse(out.join("")).recovery, /^stop: the finished artifact stands/);
    assert.deepEqual(await readArtifacts(findingsDir), [finished]);
  });
});

test("issue 3416: an over-budget run that covered every angle still writes blocked results over its own clean artifacts", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(findingsDir, { recursive: true });
    for (const angle of ["a", "b"]) await writeFile(path.join(findingsDir, `${angle}.json`), JSON.stringify({ angle, verdict: "clean", headSha: HEAD_SHA, findings: [] }));
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true;
    let code;
    try {
      code = await main(["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a,b", "--completed-angles", "a,b", "--model-turns", "10", "--tool-calls", "51", "--findings-dir", findingsDir]);
    } finally {
      process.stdout.write = write;
    }
    assert.equal(code, 0);
    assert.deepEqual((await readArtifacts(findingsDir)).map((a) => a.verdict), ["blocked", "blocked"]);
  });
});

async function runCapturingStdout(argv) {
  const out = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  try {
    return { code: await main(argv), out: out.join("") };
  } finally {
    process.stdout.write = write;
  }
}

test("issue 3416: a sentinel-refused reviewer (no --completed-angles, in budget) never overwrites a finished artifact", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(findingsDir, { recursive: true });
    const finished = { angle: "a", verdict: "findings_present", headSha: HEAD_SHA, findings: [] };
    await writeFile(path.join(findingsDir, "a.json"), JSON.stringify(finished));
    const { code, out } = await runCapturingStdout(["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a", "--model-turns", "1", "--tool-calls", "1", "--findings-dir", findingsDir]);
    assert.equal(code, 1);
    assert.match(JSON.parse(out).recovery, /^stop: the finished artifact stands/);
    assert.deepEqual(await readArtifacts(findingsDir), [finished]);
  });
});

test("issue 3416: an existing blocked artifact is overwritten by a new blocked result", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(findingsDir, { recursive: true });
    await writeFile(path.join(findingsDir, "a.json"), JSON.stringify({ angle: "a", verdict: "blocked", headSha: HEAD_SHA, findings: [], reason: "old" }));
    const { code } = await runCapturingStdout(["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a", "--model-turns", "1", "--tool-calls", "1", "--findings-dir", findingsDir]);
    assert.equal(code, 0);
    const [artifact] = await readArtifacts(findingsDir);
    assert.equal(artifact.verdict, "blocked");
    assert.notEqual(artifact.reason, "old");
  });
});

test("issue 3416: an unreadable existing artifact (EISDIR) refuses with a recovery and writes nothing; invalid JSON counts as absent", async () => {
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(path.join(findingsDir, "a.json"), { recursive: true }); // a directory at the artifact path: readFile fails with EISDIR
    const argv = ["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a", "--model-turns", "1", "--tool-calls", "1", "--findings-dir", findingsDir];
    const { code, out } = await runCapturingStdout(argv);
    assert.equal(code, 1);
    assert.match(JSON.parse(out).error, /could not read the existing findings artifact/);
    assert.match(JSON.parse(out).recovery, /^stop: make the artifact path readable/);
    assert.deepEqual(await readdir(path.join(findingsDir, "a.json")), []);
  });
  await withTmpDir(async (tmpDir) => {
    const findingsDir = path.join(tmpDir, "findings");
    await mkdir(findingsDir, { recursive: true });
    await writeFile(path.join(findingsDir, "a.json"), "{ truncated");
    const { code } = await runCapturingStdout(["--run", RUN, "--head-sha", HEAD_SHA, "--angles", "a", "--model-turns", "1", "--tool-calls", "1", "--findings-dir", findingsDir]);
    assert.equal(code, 0);
    assert.equal((await readArtifacts(findingsDir))[0].verdict, "blocked");
  });
});
