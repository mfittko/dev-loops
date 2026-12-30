// Authoritative test for the one command shell. The commands on it delegate their
// entire runCli to runCommandCli; this covers the shell's behavior once — parse/help,
// success + filtering, runtime failure, invalid-filter refusal, and the
// parse-error-vs-runtime-error distinction — so the per-command tests do not
// repeat the same matrix three times. Command-specific parser/payload/wiring
// behavior stays in each command's own test.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";

import { runCommandCli } from "../../scripts/lib/jq-output.mts";
import { captureStream } from "../_helpers.mjs";

const USAGE = "Usage: fake-command --flag <v>\n";

// A minimal parser mirroring the migrated commands' options shape: it produces
// { help, jq, silent } plus a marker the operation echoes back. A thrown parse
// error carries the usage/retry hint via the same buildParseError seam the real
// commands use; here we simulate that with an Error whose message the canonical
// formatCliError renders.
function makeParse({ help = false, jq, silent = false, throwOn } = {}) {
  return (argv) => {
    if (throwOn && argv.includes(throwOn)) {
      // buildParseError attaches `usage`; formatCliError turns that into the
      // `hint: "run with --help for usage"` retry hint (the parse-error signal).
      const error = new Error("bad argument");
      error.usage = USAGE;
      throw error;
    }
    return { help, jq, silent, marker: argv[0] ?? null };
  };
}

test("help precedence: prints usage and returns 0 before any operation runs", async () => {
  const stdout = captureStream();
  let operated = false;
  const code = await runCommandCli(
    { parse: makeParse({ help: true }), operate: async () => { operated = true; return { ok: true }; }, usage: USAGE },
    [],
    { stdout },
  );
  assert.equal(code, 0);
  assert.equal(stdout.get(), USAGE);
  assert.equal(operated, false);
});

test("a wrong --jq or --fields exits 2 before the operation and names the filter", async () => {
  for (const [options, filter] of [[{ jq: "bogus!!" }, /--jq/], [{ fields: "a.b" }, /--fields/]]) {
    const stdout = captureStream();
    const stderr = captureStream();
    let operated = false;
    const code = await runCommandCli(
      { parse: () => options, operate: async () => { operated = true; return { ok: true }; }, usage: USAGE },
      [],
      { stdout, stderr },
    );
    assert.equal(stdout.get(), "");
    assert.equal(code, 2);
    assert.equal(operated, false);
    assert.match(stderr.get(), filter);
  }
});

test("the table values: trust settings, argument and operation exit codes, error line, replaced output, result exit code", async () => {
  const run = async (shell) => {
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCommandCli({ parse: () => ({}), operate: async () => ({ ok: true }), usage: USAGE, ...shell }, [], { stdout, stderr });
    return [code, stdout.get(), stderr.get()];
  };
  assert.deepEqual(await run({ loadTrust: async () => "settings", operate: async (_options, context) => ({ ok: true, trust: context.trust }) }), [0, '{"ok":true,"trust":"settings"}\n', ""]);
  assert.deepEqual(await run({ parse: () => { throw new Error("bad"); }, argumentExit: 64 }), [64, "", '{"ok":false,"error":"bad"}\n']);
  assert.deepEqual(await run({ operate: () => { throw new Error("gone"); }, errorExit: () => 3, formatError: (error) => `line ${error.message}` }), [3, "", "line gone\n"]);
  assert.deepEqual(await run({ render: () => "table\n" }), [0, "table\n", ""]);
  assert.deepEqual(await run({ render: () => "failed\n", outputToStderr: () => true }), [0, "", "failed\n"]);
  assert.deepEqual(await run({ exitCode: (_result, _options, code) => code + 3 }), [3, '{"ok":true}\n', ""]);
});

test("success: threads env/ghCommand/run into the operation and emits the verbatim result", async () => {
  const stdout = captureStream();
  const seen = {};
  const code = await runCommandCli(
    {
      parse: makeParse(),
      operate: async (options, ctx) => { Object.assign(seen, { options, ctx }); return { ok: true, value: 42 }; },
      usage: USAGE,
    },
    ["hello"],
    { stdout, env: { A: "1" }, ghCommand: "gh-x", run: "RUN" },
  );
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout.get().trim()), { ok: true, value: 42 });
  assert.equal(seen.options.marker, "hello");
  assert.deepEqual(seen.ctx, { env: { A: "1" }, ghCommand: "gh-x", run: "RUN", stderr: process.stderr, stdout });
});

test("outFile also writes the full result to the named path, past --silent; a failed write exits 1", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "run-command-out-"));
  try {
    const run = async (file) => {
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await runCommandCli(
        { parse: () => ({ silent: true }), operate: async () => ({ ok: true, value: 1 }), usage: USAGE, outFile: () => file },
        [],
        { stdout, stderr },
      );
      return { code, out: stdout.get(), err: stderr.get() };
    };
    const file = path.join(dir, "sub", "result.json");
    assert.deepEqual(await run(file), { code: 0, out: "", err: "" });
    assert.equal(readFileSync(file, "utf8"), '{"ok":true,"value":1}\n');
    const failed = await run(dir);
    assert.equal(failed.code, 1);
    assert.equal(JSON.parse(failed.err).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--jq filters the result and exits 0", async () => {
  const stdout = captureStream();
  const code = await runCommandCli(
    { parse: makeParse({ jq: ".value" }), operate: async () => ({ ok: true, value: 7 }), usage: USAGE },
    [],
    { stdout },
  );
  assert.equal(code, 0);
  assert.equal(stdout.get().trim(), "7");
});

test("--silent + --jq predicate maps to exit code only, no stdout", async () => {
  const stdout = captureStream();
  const code = await runCommandCli(
    { parse: makeParse({ jq: ".ok", silent: true }), operate: async () => ({ ok: true }), usage: USAGE },
    [],
    { stdout },
  );
  assert.equal(code, 0);
  assert.equal(stdout.get(), "");
});

test("runtime/operation error: plain {ok:false,error} envelope, exit 1, no usage/retry hint", async () => {
  const stdout = captureStream();
  const stderr = captureStream();
  const code = await runCommandCli(
    { parse: makeParse(), operate: async () => { throw new Error("gh pr view failed: nope"); }, usage: USAGE },
    [],
    { stdout, stderr },
  );
  assert.equal(code, 1);
  assert.equal(stdout.get(), "");
  const envelope = JSON.parse(stderr.get().trim());
  // Exact shape: no `hint` field. A runtime failure must NOT carry the
  // parse-error retry hint — otherwise the top-level launcher could mistake it
  // for a retryable parse error.
  assert.deepEqual(envelope, { ok: false, error: "gh pr view failed: nope" });
});

test("parse error: routes through formatCliError (carries the usage/retry hint), exit 1, distinct from runtime path", async () => {
  const stdout = captureStream();
  const stderr = captureStream();
  let operated = false;
  const code = await runCommandCli(
    { parse: makeParse({ throwOn: "--boom" }), operate: async () => { operated = true; return { ok: true }; }, usage: USAGE },
    ["--boom"],
    { stdout, stderr },
  );
  assert.equal(code, 1);
  assert.equal(operated, false, "operation must not run when parsing fails");
  const envelope = JSON.parse(stderr.get().trim());
  // Parse errors carry the retry hint; runtime errors do not. This is the
  // distinction the shell must preserve.
  assert.deepEqual(envelope, { ok: false, error: "bad argument", hint: "run with --help for usage" });
});

test("jqRootKey merges the inner object under the envelope; a path matching no field exits 2", async () => {
  const run = async (jq) => {
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCommandCli(
      { parse: makeParse({ jq }), operate: async () => ({ ok: true, issue: { body: "hi", closedAt: null } }), usage: USAGE, jqRootKey: "issue" },
      [],
      { stdout, stderr },
    );
    return { code, out: stdout.get().trim(), err: stderr.get() };
  };
  assert.equal((await run(".body")).out, "hi");
  assert.equal((await run(".issue.body")).out, "hi");
  assert.deepEqual(await run(".closedAt"), { code: 0, out: "null", err: "" });
  const miss = await run(".bdoy");
  assert.equal(miss.code, 2);
  assert.match(miss.err, /matches no field/);
  assert.match(miss.err, /\.issue\.body/);
});
