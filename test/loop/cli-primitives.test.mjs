import assert from "node:assert/strict";
import { test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildParseError, formatCliError } from "../../scripts/_core-helpers.mts";
import {
  parseCliTokens,
  parseIssueNumber,
  parseNonNegativeInteger,
  parsePositiveInteger,
  parsePrNumber,
  requireTokenValue,
  resolveBodyOrFile,
  runChild,
  assertGhSuccess,
  booleanFlagValue,
  assertPlausibleRef,
  shellQuote,
  parseCommandArgs,
} from "../../scripts/_cli-primitives.mts";
import { COMMAND_OPTIONS } from "../../scripts/lib/jq-output.mts";
import { parseCliArgs as parseQueueRemoveArgs } from "../../scripts/projects/remove-queue-item.mts";
import { runNode } from "../_helpers.mjs";

test("parseCommandArgs with COMMAND_OPTIONS refuses a wrong form of an option", () => {
  const options = { ...COMMAND_OPTIONS, repo: { type: "string" } };
  for (const [argv, message] of [
    [["--help=x"], /^Unknown argument: --help=x$/],
    [["stray"], /^Unexpected argument: stray$/],
    [["--repo", "-x"], /^Missing value for --repo$/],
    [["--repo", ""], /^Missing value for --repo$/],
    [["--constructor=x"], /^Unknown argument: --constructor$/],
  ]) assert.throws(() => parseCommandArgs(argv, options, null), { message }, argv.join(" "));
  // `queue remove` reads `--help=<value>` as help.
  assert.equal(parseQueueRemoveArgs(["--help=x"]).help, true);
});

test("--help=true is refused, so it does not drop the options after it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "primitives-help-"));
  for (const name of ["emit-fanout-dispatch", "emit-reviewer-blocked", "verify-fresh-review-context", "verify-briefing-prefixes", "verify-dispatch-prompt-layout", "retire-gate-round"]) {
    // The fan-out command checks its round key first, so the call carries one.
    const roundKey = name === "emit-fanout-dispatch" ? ["--repo", "o/n", "--pr", "1", "--gate", "draft_gate", "--head-sha", "a".repeat(40), "--tmp-root", dir] : [];
    const script = join(import.meta.dirname, "../../scripts/github", `${name}.mjs`);
    const { code, stderr } = await runNode(script, [...roundKey, "--help=true"], { cwd: dir });
    assert.equal(code, name === "retire-gate-round" ? 1 : 2, name);
    assert.match(stderr, /Unknown argument: --help=true/, name);
    // A grouped -hs ends the parsing too: it prints the usage and runs nothing.
    const grouped = await runNode(script, [...roundKey, "-hs"], { cwd: dir });
    assert.equal(grouped.code, 0, name);
    assert.match(grouped.stdout, /^Usage: /, name);
  }
  await rm(dir, { recursive: true, force: true });
});

test("buildParseError attaches usage to returned errors", () => {
  const parseError = buildParseError("usage text");
  const error = parseError("bad flag");

  assert.equal(error.message, "bad flag");
  assert.equal(error.usage, "usage text");
});

// formatCliError (issue #548 shared helper, short-error contract): an
// argument error's stderr JSON carries a one-line `hint`, never the full
// (potentially multi-KB) usage text a parseError()/buildParseError() error
// carries on its own `.usage` property. `--help` is unaffected — every
// caller prints `USAGE` directly, never through this function.
test("formatCliError renders a short hint (not the full usage text) for an error carrying .usage", () => {
  const error = buildParseError("Usage: some-script.mjs --very --long --usage --block".repeat(50))("Missing required argument: --repo");
  const payload = JSON.parse(formatCliError(error));

  assert.deepEqual(Object.keys(payload), ["ok", "error", "hint"]);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, "Missing required argument: --repo");
  assert.equal(payload.hint, "run with --help for usage");
  assert.equal("usage" in payload, false);
});

test("formatCliError omits \"hint\" for a plain runtime error with no usage", () => {
  const payload = JSON.parse(formatCliError(new Error("Network error")));

  assert.deepEqual(payload, { ok: false, error: "Network error" });
  assert.equal("hint" in payload, false);
});

test("formatCliError falls back to the { usage } option's PRESENCE (never its text) when the error itself carries none", () => {
  const payload = JSON.parse(formatCliError(new Error("bad flag"), { usage: "Usage: some-script.mjs ..." }));

  assert.deepEqual(payload, { ok: false, error: "bad flag", hint: "run with --help for usage" });
});

test("formatCliError stringifies a non-Error thrown value without a hint", () => {
  const payload = JSON.parse(formatCliError("plain string error"));

  assert.deepEqual(payload, { ok: false, error: "plain string error" });
});

// ── requireTokenValue / parseCliTokens (node:util.parseArgs adapters, #808) ──

test("requireTokenValue returns the token value", () => {
  assert.equal(requireTokenValue({ rawName: "--repo", value: "owner/name" }), "owner/name");
});

test("requireTokenValue rejects a missing value with the legacy message", () => {
  assert.throws(
    () => requireTokenValue({ rawName: "--repo", value: undefined }, (m) => Object.assign(new Error(m), { usage: "u" })),
    (error) => error.message === "Missing value for --repo" && error.usage === "u",
  );
});

test("requireTokenValue rejects an empty value", () => {
  assert.throws(
    () => requireTokenValue({ rawName: "--repo", value: "" }),
    (error) => error.message === "Missing value for --repo",
  );
});

test("requireTokenValue rejects a flag-like value (default --flagPattern)", () => {
  assert.throws(
    () => requireTokenValue({ rawName: "--repo", value: "--pr" }),
    (error) => error.message === "Missing value for --repo",
  );
});

test("requireTokenValue accepts a single-dash value under the default pattern but rejects it under /^-/", () => {
  // Default /^--/ only rejects double-dash values, so a single-dash value passes.
  assert.equal(requireTokenValue({ rawName: "--branch", value: "-x" }), "-x");
  // A stricter /^-/ pattern rejects it (the short-flag-like case).
  assert.throws(
    () => requireTokenValue({ rawName: "--branch", value: "-x" }, null, { flagPattern: /^-/u }),
    (error) => error.message === "Missing value for --branch",
  );
});

test("parseCliTokens collects option values and rejects unknown flags / positionals", () => {
  const options = { repo: { type: "string" }, json: { type: "boolean" } };
  const { values, positionals } = parseCliTokens(["--repo", "owner/name", "--json"], options);
  assert.equal(values.get("repo"), "owner/name");
  assert.equal(values.get("json"), true);
  assert.deepEqual(positionals, []);

  assert.throws(() => parseCliTokens(["--bogus"], options), (e) => e.message === "Unknown argument: --bogus");
  assert.throws(() => parseCliTokens(["extra"], options), (e) => e.message === "Unknown argument: extra");
});

test("parseCliTokens sets a bare boolean flag true but honors an explicit =false", () => {
  const options = { json: { type: "boolean" } };
  assert.equal(parseCliTokens(["--json"], options).values.get("json"), true);
  assert.equal(parseCliTokens(["--json=false"], options).values.get("json"), false);
  assert.equal(parseCliTokens(["--json=true"], options).values.get("json"), true);
});

test("parseCliTokens keeps positionals when allowed and rejects flag-like option values", () => {
  const options = { repo: { type: "string" } };
  const { positionals } = parseCliTokens(["cmd"], options, null, { allowPositionals: true });
  assert.deepEqual(positionals, ["cmd"]);
  assert.throws(
    () => parseCliTokens(["--repo", "--json"], options),
    (e) => e.message === "Missing value for --repo",
  );
});

test("parseCliTokens reads the option table: repeats, integers, slug, required, inline and blank values", () => {
  const options = {
    help: { type: "boolean", short: "h", inline: "refuse" },
    repo: { type: "string", repo: true, required: true },
    label: { type: "string", multiple: true },
    limit: { type: "string", integer: 1 },
    skip: { type: "string", integer: 0 },
    quiet: { type: "boolean", inline: "ignore" },
    item: { type: "string", blank: "omit" },
  };
  const parse = (...argv) => Object.fromEntries(parseCliTokens(argv, options).values);
  assert.deepEqual(
    parse("--repo", "o/r", "--label", "a", "--label=b", "--limit", "2", "--skip", "0", "--quiet=false", "--item", " "),
    { repo: "o/r", label: ["a", "b"], limit: 2, skip: 0, quiet: true },
  );
  assert.deepEqual(parse("--repo", " o/r "), { repo: "o/r" });
  // --help ends the parsing: the later words and the missing --repo are not read.
  assert.deepEqual(parse("--help", "--bogus"), { help: true });
  for (const [argv, message] of [
    [[], "--repo is required"],
    [["--repo", "o"], "--repo must match <owner/name>"],
    [["--limit", "0"], '--limit must be a positive integer, got "0"'],
    [["--skip", "-1"], '--skip must be a non-negative integer, got "-1"'],
    [["--repo", "--quiet"], "Missing value for --repo"],
    [["--skip=1.5"], '--skip must be a non-negative integer, got "1.5"'],
    [["--help=false"], "Unknown argument: --help=false"],
    [["--bogus", "--help"], "Unknown argument: --bogus"],
  ]) {
    assert.throws(() => parse(...argv), { message }, argv.join(" "));
  }
  assert.throws(() => parseCliTokens(["x"], options, null, { flagPattern: /^-/u, positionalLabel: "Unexpected argument" }), { message: "Unexpected argument: x" });
});

test("parsePositiveInteger validates positive integers with custom error", () => {
  assert.throws(
    () => parsePositiveInteger("0", "--limit", (message) => Object.assign(new Error(message), { usage: "usage" })),
    (error) => error.message === "--limit must be a positive integer" && error.usage === "usage",
  );
  assert.equal(parsePositiveInteger("7", "--limit"), 7);
});

test("parseNonNegativeInteger accepts zero and rejects invalid values", () => {
  assert.equal(parseNonNegativeInteger("0", "--timeout-ms"), 0);
  assert.throws(
    () => parseNonNegativeInteger("abc", "--timeout-ms", (message) => Object.assign(new Error(message), { usage: "usage" })),
    (error) => error.message === '--timeout-ms must be a non-negative integer, got "abc"' && error.usage === "usage",
  );
});

test("parseIssueNumber validates issue numbers with custom error", () => {
  assert.throws(
    () => parseIssueNumber("0", (message) => Object.assign(new Error(message), { usage: "usage" })),
    (error) => error.message === "--issue must be a positive integer" && error.usage === "usage",
  );
  assert.equal(parseIssueNumber("42"), 42);
});

test("parsePrNumber validates positive integer with custom error", () => {
  assert.throws(
    () => parsePrNumber("0", (message) => Object.assign(new Error(message), { usage: "usage" })),
    (error) => error.message === "--pr must be a positive integer" && error.usage === "usage",
  );
});

test("runChild captures stdout and stderr", async () => {
  const result = await runChild(
    (Bun.which("node") ?? "node"),
    ["-e", "process.stdout.write('ok'); process.stderr.write('warn');"],
    process.env,
  );

  assert.equal(result.code, 0);
  assert.equal(result.stdout, "ok");
  assert.equal(result.stderr, "warn");
});

test("runChild runs the child in the cwd option", async () => {
  const dir = await mkdtemp(join(tmpdir(), "primitives-cwd-"));
  try {
    const result = await runChild(
      (Bun.which("node") ?? "node"),
      ["-e", "process.stdout.write(process.cwd()); process.stderr.write(process.env.TEST_TOKEN);"],
      { ...process.env, TEST_TOKEN: "seen" },
      undefined,
      { cwd: dir },
    );
    assert.equal(result.code, 0);
    assert.equal(realpathSync(result.stdout), realpathSync(dir));
    assert.equal(result.stderr, "seen");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runChild returns the exit code and stderr on a non-zero exit", async () => {
  const result = await runChild((Bun.which("node") ?? "node"), ["-e", "process.stderr.write('boom'); process.exit(4);"]);
  assert.equal(result.code, 4);
  assert.equal(result.stderr, "boom");
});

test("shellQuote keeps a safe value bare, single-quotes an unsafe one and escapes an apostrophe", () => {
  assert.equal(shellQuote("/a/b-c.d"), "/a/b-c.d");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
});

test("assertPlausibleRef rejects a non-string, empty, dashed or dotted ref and takes an error factory", () => {
  for (const bad of [undefined, "", "-x", "a..b"]) assert.throws(() => assertPlausibleRef(bad, "--base"), /--base must be a plausible git ref/);
  assert.doesNotThrow(() => assertPlausibleRef("origin/main", "--base"));
  assert.throws(() => assertPlausibleRef("-x", "--base", (message) => new TypeError(message)), TypeError);
});

test("assertGhSuccess throws the stderr, or the exit code when stderr is empty", () => {
  assert.doesNotThrow(() => assertGhSuccess({ code: 0, stdout: "", stderr: "" }));
  assert.throws(() => assertGhSuccess({ code: 1, stdout: "", stderr: "bad\n" }), /gh command failed: bad$/);
  assert.throws(() => assertGhSuccess({ code: 7, stdout: "", stderr: "" }), /exit code 7/);
  assert.throws(() => assertGhSuccess({ code: 1, stdout: "", stderr: "bad" }, "gh issue view"), /^Error: gh issue view failed: bad$/);
});

test("booleanFlagValue: absent, bare, true and 1 enable; false and 0 disable", () => {
  for (const v of [undefined, true, "true", "TRUE", "1"]) assert.equal(booleanFlagValue(v), true);
  for (const v of ["false", "0", "", false]) assert.equal(booleanFlagValue(v), false);
});

test("resolveBodyOrFile refuses null and empty bodies unless allowEmptyBody", async () => {
  const dir = await mkdtemp(join(tmpdir(), "primitives-body-"));
  try {
    await assert.rejects(() => resolveBodyOrFile({ body: "null" }), /--body is only `null`/);
    const nullFile = join(dir, "null.md");
    await writeFile(nullFile, "null\n");
    await assert.rejects(() => resolveBodyOrFile({ bodyFile: nullFile }), /--body-file .* is only `null`/);
    assert.equal((await resolveBodyOrFile({ bodyFile: nullFile, allowEmptyBody: true })).trim(), "null");
    const emptyFile = join(dir, "empty.md");
    await writeFile(emptyFile, "  \n");
    await assert.rejects(() => resolveBodyOrFile({ bodyFile: emptyFile }), /is empty/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
