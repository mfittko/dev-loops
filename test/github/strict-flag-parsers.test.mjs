import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runNode } from "../_helpers.mjs";

const SHA40 = "a".repeat(40);
const SHA64 = "b".repeat(64);
const PARSE_FAILURE = /Unknown argument|Missing value/;

// base: valid arguments in `--flag value` form. valueless: a string flag that gets no value.
// equals: the same required arguments in `--flag=value` form (AC5); null for create-label.
const CASES = [
  { script: "create-label.mjs", base: ["--repo", "o/n", "--name", "x"], valueless: "--color", equals: null },
  {
    script: "emit-fanout-dispatch.mjs",
    base: (tmp) => ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", SHA40, "--tmp-root", tmp],
    valueless: "--ci-file",
    equals: (tmp) => ["--repo=o/n", "--pr=1", "--gate=draft_gate", `--head-sha=${SHA40}`, `--tmp-root=${tmp}`],
  },
  {
    script: "emit-reviewer-blocked.mjs",
    base: (tmp) => ["--head-sha", SHA40, "--angles", "a", "--model-turns", "1", "--tool-calls", "1", "--findings-dir", tmp],
    valueless: "--run",
    equals: (tmp) => [`--head-sha=${SHA40}`, "--angles=a", "--model-turns=1", "--tool-calls=1", `--findings-dir=${tmp}`],
  },
  {
    script: "retire-gate-round.mjs",
    base: (tmp) => ["--gate", "draft_gate", "--head-sha", SHA40, "--reason", "x", "--no-findings-artifacts", "--tmp-root", tmp],
    valueless: "--repo",
    equals: (tmp) => ["--gate=draft_gate", `--head-sha=${SHA40}`, "--reason=x", "--no-findings-artifacts", `--tmp-root=${tmp}`],
  },
  {
    script: "verify-briefing-prefixes.mjs",
    base: ["--head-sha", SHA40],
    valueless: "--jq",
    equals: [`--head-sha=${SHA40}`],
  },
  {
    script: "verify-dispatch-prompt-layout.mjs",
    base: (tmp) => ["--head-sha", SHA40, "--tmp-root", tmp],
    valueless: "--jq",
    equals: (tmp) => [`--head-sha=${SHA40}`, `--tmp-root=${tmp}`],
  },
  {
    script: "verify-fresh-review-context.mjs",
    base: ["--scope", "x", "--prefix-hash", SHA64],
    valueless: "--context-path",
    equals: ["--scope=x", `--prefix-hash=${SHA64}`],
  },
];

const resolve = (value, tmp) => (typeof value === "function" ? value(tmp) : value);

for (const { script, base, valueless, equals } of CASES) {
  test(`${script} rejects an unknown flag and a valueless string flag, and accepts --flag=value`, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "dev-loops-strict-parser-"));
    try {
      const scriptPath = path.resolve("scripts/github", script);
      // A token keeps a command that reads GitHub from `gh auth token`; test mode refuses its request.
      const run = (args) => runNode(scriptPath, args, { cwd: tmp, env: { ...process.env, GH_TOKEN: "fake-token" } });

      const bogus = await run([...resolve(base, tmp), "--bogus"]);
      assert.notEqual(bogus.code, 0, bogus.stdout);
      assert.match(bogus.stderr, /Unknown argument: --bogus/);
      assert.match(bogus.stderr, /--help/);

      const bare = await run([...resolve(base, tmp), valueless]);
      assert.notEqual(bare.code, 0, bare.stdout);
      assert.match(bare.stderr, new RegExp(`Missing value for ${valueless}`));

      const short = await run([...resolve(base, tmp), valueless, "-s"]);
      assert.notEqual(short.code, 0, short.stdout);
      assert.match(short.stderr, new RegExp(`Missing value for ${valueless}`));

      if (equals !== null) {
        const eq = await run(resolve(equals, tmp));
        assert.doesNotMatch(eq.stderr, PARSE_FAILURE);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

// AC4 rows for the rewritten scripts that take no --help flag: a usage line or the --help hint names the recovery.
const OTHER_CASES = [
  { script: "scripts/pages/build-site.mjs", base: [], valueless: "--out", recovery: /Usage:/ },
  { script: "packages/core/bin/log-bash-exit-1.mjs", base: ["--log", "x.log"], valueless: "--record", recovery: /Usage:/ },
  { script: "scripts/loop/cleanup-worktree.mjs", base: [], valueless: "--path", recovery: /--help/ },
  { script: "scripts/loop/resolve-verdict-ledger-source.mjs", base: [], valueless: "--jq", recovery: /--help/ },
];

for (const { script, base, valueless, recovery } of OTHER_CASES) {
  test(`${script} rejects an unknown flag and a valueless string flag and names the recovery`, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "dev-loops-strict-parser-"));
    try {
      const run = (args) => runNode(path.resolve(script), args, { cwd: tmp });

      const bogus = await run([...base, "--bogus"]);
      assert.notEqual(bogus.code, 0, bogus.stdout);
      assert.match(bogus.stderr, /Unknown argument: --bogus/);
      assert.match(bogus.stderr, recovery);

      const bare = await run([...base, valueless]);
      assert.notEqual(bare.code, 0, bare.stdout);
      assert.match(bare.stderr, new RegExp(`Missing value for ${valueless}`));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}
