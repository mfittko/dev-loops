import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { RENDERED_ARTICLES } from "../../scripts/pages/pages.mts";
import { runCli as renderArticles } from "../../scripts/pages/render-article.mts";
import { runCli as buildPackages } from "../../scripts/release/build-packages.mts";
import { captureStream } from "../_helpers.mjs";

async function run(runCli, argv) {
  const stdout = captureStream();
  const stderr = captureStream();
  const before = process.exitCode;
  await runCli(argv, { stdout, stderr });
  const code = process.exitCode;
  process.exitCode = before ?? 0;
  return { code, stdout: stdout.get(), stderr: stderr.get() };
}

test("render-article and build-packages answer --help and refuse an unknown option without writing", async () => {
  const twins = () => RENDERED_ARTICLES.map(({ html }) => statSync(path.join(import.meta.dirname, "../../docs/articles", html)).mtimeMs);
  const tmp = mkdtempSync(path.join(tmpdir(), "release-shell-"));
  const out = path.join(tmp, "out");
  try {
    const before = twins();
    for (const [runCli, argv] of [
      [renderArticles, ["--help"]],
      [buildPackages, ["--help"]],
      [buildPackages, [out, "--help"]],
      [buildPackages, [out, "-h"]],
      [buildPackages, ["--bogus", "--help"]],
    ]) {
      const result = await run(runCli, argv);
      assert.equal(result.code, 0, argv.join(" "));
      assert.match(result.stdout, /^usage: /i, argv.join(" "));
      assert.equal(result.stderr, "");
    }
    for (const [runCli, argv] of [
      [renderArticles, ["--bogus"]],
      [buildPackages, ["--bogus"]],
      [buildPackages, [out, "--bogus"]],
      [buildPackages, [out, tmp, "-x"]],
    ]) {
      const result = await run(runCli, argv);
      assert.equal(result.code, 1, argv.join(" "));
      assert.equal(result.stdout, "", argv.join(" "));
      assert.match(result.stderr, /Unknown (argument|option)/, argv.join(" "));
      if (runCli === buildPackages) assert.match(result.stderr, /\nusage: /i, argv.join(" "));
    }
    assert.equal(existsSync(out), false);
    assert.deepEqual(twins(), before);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
