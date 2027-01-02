import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as cacheFs from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ASYNC_CONTEXT_ENV_MARKERS, CLAUDE_HARNESS_MARKER, ensureLaneRunContext } from "@dev-loops/core/loop/run-context";
import { buildGrantQuestion, writeApprovalRecord } from "@dev-loops/core/github/ask-merge-approval";
import { resolveScriptPath } from "../scripts/lib/command-routes.mts";
import { writePrePrReviewRecord } from "../scripts/loop/_pre-pr-review-record.mts";
import { dispatchPromptLayoutRecordPath } from "../scripts/github/record-dispatch-prompt-layout.mts";
import { buildGateFaninLedgerPath } from "../scripts/github/_gate-artifact-paths.mts";
import { writeSealed } from "../scripts/github/_gate-artifact-seal.mts";
import { formatCliError } from "../scripts/_core-helpers.mts";
import { installGhBridge } from "./_github-fake.mjs";
import { githubPreloadEnv, runGhStub } from "./_github-fake-preload.mjs";

// The reads and writes of the package answer from `runChild` until the current test ends
// (`_gh-call-log-preload.mjs` removes the bridge). Returns `runChild`.
export function useGhBridge(runChild) {
  installGhBridge(runChild);
  return runChild;
}

// The fake GitHub of a merge case: `runtime.ghJson` holds the pull request, its comments, reviews, review requests,
// Gate evidence runs, closing issues and milestone issues; `runtime.runChild` answers every other `gh` call. Both are read
// at each call, so a test can replace them. `mergePr` takes neither.
export function useMergeFake(runtime) {
  useGhBridge(async (command, args, env, stdin) => {
    const line = args.join(" ");
    const fixture = (args[0] === "run" && args[1] === "list") || (args[0] === "issue" && args[1] === "view")
      || (args[0] === "pr" && args[1] === "view" && /headRefOid|mergeStateStatus|statusCheckRollup|closingIssuesReferences/.test(line))
      || (args[0] === "api" && !args.includes("--jq") && /\/(requested_reviewers|pulls\/\d+\/reviews|issues\/\d+\/comments|issues\?milestone=\d+&[^ ]*)(\?| |$)/.test(line));
    if (!fixture) {
      const answer = await runtime.runChild(command, args, env, stdin);
      // A head has no workflow runs unless `runChild` answers the read.
      return String(args.at(-1)).includes("/actions/runs?head_sha=") && answer.code === 0 && !answer.stdout
        ? { code: 0, stdout: "[{\"workflow_runs\":[]}]", stderr: "" } : answer;
    }
    // A thrown fixture read is a failed `gh` answer: its text picks the status that GitHub would send.
    try {
      return { code: 0, stdout: JSON.stringify(await runtime.ghJson(args)), stderr: "" };
    } catch (error) {
      return { code: 1, stdout: "", stderr: error.message };
    }
  });
  return runtime;
}

// The import line of `useGhBridge` for a driver script that a test writes and starts.
export const BRIDGE_IMPORT = `import { useGhBridge } from ${JSON.stringify(import.meta.url)};\n`;

// The spawned result shape without a child process, for a case that reads only the exit code, output and files.
// `env` replaces process.env for the call (undefined values are left out); a throw maps to exit 2 as in the CLI wrapper.
export async function runInProcess(entry, { cwd = process.cwd(), env } = {}) {
  const previousCwd = process.cwd();
  const previousEnv = { ...process.env };
  const useEnv = (next) => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)));
  };
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  let stdout = "";
  let stderr = "";
  try {
    process.chdir(cwd);
    if (env) useEnv(env);
    process.stdout.write = (chunk) => ((stdout += chunk), true);
    process.stderr.write = (chunk) => ((stderr += chunk), true);
    let status;
    try { status = await entry(); } catch (error) { stderr += `${formatCliError(error)}\n`; status = 2; }
    return { status, stdout, stderr };
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    if (env) useEnv(previousEnv);
    process.chdir(previousCwd);
  }
}

/** Builds a copy of packages/gh-wire in `dir` and returns its publishable `dist`; the checkout's own dist stays untouched. */
export function buildGhWireDist(dir) {
  const repo = path.resolve(import.meta.dirname, "..");
  const source = path.join(repo, "packages/gh-wire");
  for (const entry of ["package.json", "src"]) cacheFs.cpSync(path.join(source, entry), path.join(dir, entry), { recursive: true });
  linkGhWireNodeModules(dir);
  execFileSync("node", [path.join(source, "build.mjs"), dir], { stdio: "pipe", timeout: 120_000 });
  return path.join(dir, "dist");
}

/** Gives a copy of packages/gh-wire outside the repository its node_modules: the root's types and the package's own dependencies, which bun may keep apart. */
export function linkGhWireNodeModules(dir) {
  const repo = path.resolve(import.meta.dirname, "..");
  cacheFs.mkdirSync(path.join(dir, "node_modules"));
  for (const from of [path.join(repo, "node_modules"), path.join(repo, "packages/gh-wire/node_modules")]) {
    if (!cacheFs.existsSync(from)) continue;
    for (const name of cacheFs.readdirSync(from)) cacheFs.symlinkSync(path.join(from, name), path.join(dir, "node_modules", name));
  }
}

// Env overrides that point the ask-approval directory at an absent path, so a host hook key never makes a plain approve-merge comment need a record (MERGE-ASK-APPROVAL). Spread into an injected env object, never process.env.
export const NO_APPROVAL_KEY_ENV = { DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(os.tmpdir(), `dev-loops-no-approval-key-${process.pid}`) };

/**
 * An injected env with its own approval directory and a signer for round grants (GATE-EXEC-CAP-BRAKES). `grant({ gate, round, repo, pr, headSha })`
 * writes the signed record the ask hook writes for an exact Yes. Pass `env` to the gate seams; never use it as process.env.
 */
export function makeRoundGrantEnv() {
  const root = cacheFs.mkdtempSync(path.join(os.tmpdir(), "round-grant-"));
  const env = { ...process.env, DEVLOOPS_APPROVAL_TEST_MODE: "1", DEVLOOPS_APPROVAL_DIR: path.join(root, "merge-approvals") };
  const grant = (facts) => writeApprovalRecord({ approval: { repo: facts.repo, pr: facts.pr, headSha: facts.headSha, patchId: null, question: buildGrantQuestion(facts), answer: "Yes" }, session: "test" }, env);
  return { env, root, grant };
}

export function ensureWritableNpmCacheEnv(env, { run = execFileSync, fs = cacheFs } = {}) {
  if (Object.hasOwn(env, "npm_config_cache")) return env;
  let defaultCache = "unresolved default";
  const probe = (cache) => {
    const directory = path.join(cache, "_cacache", "tmp");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, `dev-loops-probe-${randomUUID()}`);
    fs.writeFileSync(file, "", { flag: "wx" });
    fs.unlinkSync(file);
  };
  try {
    defaultCache = run("npm", ["config", "get", "cache"], { env, encoding: "utf8" }).trim();
    if (!defaultCache) throw new Error("empty npm cache path");
    probe(defaultCache);
    return env;
  } catch {
    try {
      const cache = fs.mkdtempSync(path.join(os.tmpdir(), "dev-loops-npm-cache-"));
      probe(cache);
      return { ...env, npm_config_cache: cache };
    } catch {
      throw new Error(`npm cache setup: no writable cache directory (${defaultCache}, ${os.tmpdir()}) (OPS-WRITABLE-TOOL-CACHE)`);
    }
  }
}

// Bind a compact work-order reference into a dispatch-prompt record, as
// emit-fanout-dispatch.mjs does after composing a unit (#2416).
export async function bindCompactReference(tmpRoot, scope, headSha, gate = "draft_gate") {
  const recordPath = dispatchPromptLayoutRecordPath(tmpRoot, scope, headSha);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  record.compactReference = { workOrderRef: `review:o/r#1:${gate}:${headSha}:${scope}`, workOrderDigest: "sha256:d", executionIdentity: "r1-ab-u0" };
  await writeFile(recordPath, JSON.stringify(record), "utf8");
}

// Create an mkdtemp'd directory under os.tmpdir(), run `fn(dir)`, and always
// remove it afterward (even on throw/rejection). Shared across suites so a
// per-test temp fixture is one line instead of a hand-rolled mkdtemp/try/
// finally/rm block. Pass `prefix` to keep a suite's directory names
// recognizable (defaults to a generic marker for suites that don't care).
export async function withTempDir(fn, { prefix = "dev-loops-test-" } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Stamp comment/review fixtures with a trusted author so the detector trust filter keeps them.
// Strings are parsed as JSON (returned unchanged on parse failure); objects with a string `body`
// and no author keys get a trusted MEMBER `user`. Do not use for fixtures asserting untrusted input.
const AUTHOR_KEYS = ["user", "author", "authorAssociation", "author_association"];
export function trustCommentFixtures(value) {
  if (typeof value === "string") {
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
    return JSON.stringify(trustCommentFixtures(parsed)) + (value.endsWith("\n") ? "\n" : "");
  }
  if (Array.isArray(value)) return value.map(trustCommentFixtures);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) out[key] = trustCommentFixtures(entry);
    if (typeof out.body === "string" && !AUTHOR_KEYS.some((key) => key in out)) {
      out.user = { login: "fixture-maintainer", type: "User" };
      out.author_association = "MEMBER";
    }
    return out;
  }
  return value;
}

export function trustGhEntries(entries) {
  return entries.map((entry) => ("stdout" in entry ? { ...entry, stdout: trustCommentFixtures(entry.stdout) } : entry));
}

// Build a test env that strips the ambient async-context markers from process.env.
//
// The dev-loop async path resolves an active run id from the run-id carriers
// (DEVLOOPS_RUN_ID, then the legacy pi-subagents <= 0.64 alias) in precedence order, and
// synthesizes one from the native pi-subagents >= 0.65 markers when no run-id carrier is set
// (see packages/core/src/loop/run-context.mjs). Under a Pi async-subagent session the runtime
// injects those native markers into the child env, so a test env built via
// `{ ...process.env, DEVLOOPS_RUN_ID: "" }` still resolves a run id and the suite behaves as
// if in a production async context — green in CI (no Pi markers), failing in a local worktree
// under Pi. Route gh/run-id test env construction through this helper so every ambient
// async-context marker (any run-id carrier AND the native Pi markers) is stripped, then apply
// explicit overrides on top. CI is unaffected because it carries none of them; overriding
// suites that intend an active run id pass `DEVLOOPS_RUN_ID` explicitly in overrides and it
// wins. Marker names come from the shared ASYNC_CONTEXT_ENV_MARKERS contract (the adapter
// boundary owns the Pi marker literals), keeping this helper harness-agnostic.
//
// @param {Record<string, string|undefined>} [overrides]
// @returns {Record<string, string|undefined>}
export function runIdFreeEnv(overrides = {}) {
  const base = { ...process.env };
  for (const marker of ASYNC_CONTEXT_ENV_MARKERS) delete base[marker];
  // CLAUDECODE switches emitted CLI text to the launcher form; tests that pin the bare form must not inherit it.
  delete base[CLAUDE_HARNESS_MARKER];
  const env = { ...base, ...overrides };
  // The adapter boundary owns the marker literals; overrides may also unset a
  // key by passing `undefined` (matching resolverTestEnv's established
  // behavior). Drop undefined values so the env never carries a non-string
  // entry that child_process.spawn would reject.
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

// Runs an in-process test body with CLAUDECODE unset, then restores it. renderCliText and
// cliError rewrite bare `dev-loops <cmd>` text to the `dev-loops-run` launcher form under
// CLAUDECODE=1, so tests that pin the bare form must not inherit it from a Claude Code session.
export async function withoutClaudeCode(fn) {
  const saved = process.env.CLAUDECODE;
  delete process.env.CLAUDECODE;
  try {
    return await fn();
  } finally {
    if (saved !== undefined) process.env.CLAUDECODE = saved;
  }
}

/** Answers the second CI read of a head green, outside the call order, unless an entry declares a check run. */
export function answerCurrentHeadCi(runChild, entries) {
  if (entries.some((entry) => (entry.assertArgs ?? []).some((arg) => arg.includes("check-runs")))) return runChild;
  return async (cmd, args = [], ...rest) => {
    const read = args.find((arg) => /\/commits\/[^/]+\/(check-runs|status)\?per_page=100$/.test(arg));
    if (cmd !== "gh" || !read) return runChild(cmd, args, ...rest);
    // A run without a name passes the filter for PR-visible check names, whatever the rollup lists.
    const body = read.includes("check-runs") ? { check_runs: [{ status: "completed", conclusion: "success" }] } : { statuses: [] };
    return { code: 0, stdout: JSON.stringify([body]), stderr: "" };
  };
}

function replayedRollupView(stdout) {
  try {
    const view = JSON.parse(stdout);
    return JSON.stringify({ headRefOid: view.headRefOid, statusCheckRollup: view.statusCheckRollup ?? [] });
  } catch {
    return null;
  }
}

// In-process replacement for the PATH-installed gh stub (buildGhStubScript /
// writeGhStub). Returns `{ runChild, calls }` where `runChild(command, args, env,
// stdinText)` replays the SAME sequential semantics the PATH stub implements, but
// without spawning a node subprocess per gh call. Inject it via a script's
// `{ env, ghCommand, runChild }` context so the CLI logic runs in-process while
// every gh call is answered from `entries` in order. Assertion failures return the
// SAME non-zero exit codes the PATH stub exits with, so the script's own error path
// fires identically (a gh call past the end of `entries`, without
// repeatLastOnOverflow, returns exit code 97). Only `git` among non-gh commands
// resolves to a hermetic empty success — shadowing the incidental read-only metadata
// reads — while every other non-git/non-gh command throws loudly.
export function makeGhMock(entries = [], {
  command = "gh",
  repeatLastOnOverflow = false,
  matchMode = entries.some((entry) => entry.matchByClaims === true) ? "claims" : "sequential",
} = {}) {
  const calls = [];
  let counter = 0;
  const claimed = new Set();
  // The last PR view that held a rollup. It answers the second rollup read of the loop state readers
  // (an unchanged head and rollup), unless a fixture scripts that read.
  let lastView = null;
  const runChild = async (cmd, args = [], _env, stdinText = "") => {
    if (cmd === command && lastView !== null && args[1] === "view" && args.at(-1) === "headRefOid,statusCheckRollup"
      && !entries.some((entry) => entry.assertArgs?.includes("headRefOid,statusCheckRollup"))) {
      return { code: 0, stdout: lastView, stderr: "" };
    }
    // A head has no workflow runs unless a fixture scripts the read; the default consumes and records nothing.
    if (cmd === command && String(args.at(-1)).includes("/actions/runs?head_sha=") && !entries.some((entry) => [...(entry.assertArgs ?? []), ...(entry.assertArgContains ?? [])].some((arg) => arg.includes("/actions/runs")))) {
      return { code: 0, stdout: "[{\"workflow_runs\":[]}]", stderr: "" };
    }
    calls.push({ command: cmd, args: [...args], stdinText: stdinText ?? "" });
    if (cmd !== command) {
      // Safety guard: the mock answers the stubbed command (gh) from `entries`
      // and hermetically resolves `git` to an empty success (the porcelain
      // status/no-conflicts default) so no real working tree is inspected. Any
      // OTHER command reaching runChild is unexpected — throw loudly so a stray
      // subprocess spawn can never pass silently.
      if (cmd === "git") {
        return { code: 0, stdout: "", stderr: "" };
      }
      throw new Error(`makeGhMock: unexpected command through runChild: ${cmd} ${args.join(" ")}`);
    }
    const current = counter;
    const matchesEntry = (entry) =>
      (entry.assertArgs ?? []).every((expected) => args.includes(expected))
      && (entry.assertArgContains ?? []).every((expected) => args.some((arg) => arg.includes(expected)))
      && (entry.assertArgNotContains ?? []).every((forbidden) => args.every((arg) => !arg.includes(forbidden)))
      && (entry.assertStdinIncludes ?? []).every((expected) => String(stdinText).includes(expected))
      && (entry.assertStdinNotIncludes ?? []).every((forbidden) => !String(stdinText).includes(forbidden));
    const claimedIndex = matchMode === "claims"
      ? entries.findIndex((entry, index) => !claimed.has(index) && matchesEntry(entry))
      : -1;
    if (matchMode === "claims" && claimedIndex === -1) {
      return { code: 97, stdout: "", stderr: `no unclaimed gh fixture matched: ${args.join(" ")}\n` };
    }
    if (matchMode !== "claims" && current >= entries.length && (!repeatLastOnOverflow || entries.length === 0)) {
      return { code: 97, stdout: "", stderr: `unexpected extra gh call #${current + 1}: ${args.join(" ")}\n` };
    }
    const index = matchMode === "claims" ? claimedIndex : Math.min(current, entries.length - 1);
    const entry = entries[index];
    if (matchMode === "claims") claimed.add(index);
    counter = current + 1;
    if (entry.assertArgs) {
      for (const expected of entry.assertArgs) {
        if (!args.includes(expected)) {
          return { code: 98, stdout: "", stderr: `missing expected gh arg: ${expected}${args.length > 0 ? `\nactual: ${args.join(" ")}` : ""}\n` };
        }
      }
    }
    if (entry.assertStdinIncludes) {
      for (const expected of entry.assertStdinIncludes) {
        if (!String(stdinText).includes(expected)) {
          return { code: 96, stdout: "", stderr: `missing expected stdin text: ${expected}\n` };
        }
      }
    }
    if (entry.assertStdinNotIncludes) {
      for (const forbidden of entry.assertStdinNotIncludes) {
        if (String(stdinText).includes(forbidden)) {
          return { code: 95, stdout: "", stderr: `unexpected stdin text: ${forbidden}\n` };
        }
      }
    }
    if (entry.assertArgContains) {
      for (const expected of entry.assertArgContains) {
        if (!args.some((a) => a.includes(expected))) {
          return { code: 94, stdout: "", stderr: `missing expected arg substring: ${expected}\nactual: ${args.join(" ")}\n` };
        }
      }
    }
    if (entry.assertArgNotContains) {
      for (const forbidden of entry.assertArgNotContains) {
        if (args.some((a) => a.includes(forbidden))) {
          return { code: 93, stdout: "", stderr: `unexpected arg substring: ${forbidden}\n` };
        }
      }
    }
    // A function `stdout` answers from the calls so far (a reread that sees an earlier write).
    const stdout = (typeof entry.stdout === "function" ? entry.stdout({ calls }) : entry.stdout) ?? "";
    if (args[0] === "pr" && args[1] === "view" && String(args.at(-1)).includes("statusCheckRollup")) {
      lastView = replayedRollupView(stdout);
    }
    return { code: entry.exitCode ?? 0, stdout, stderr: entry.stderr ?? "" };
  };
  // The reads and writes of the package answer from the same entries.
  if (command === "gh") useGhBridge(runChild);
  return { runChild, calls };
}

// The exit code that a runner command sets (0 when it sets none); the caller's own code stays.
// Its output goes where the caller's io or stream capture puts it.
export async function runForCode(runCli, argv, io) {
  const previous = process.exitCode;
  process.exitCode = 0;
  try {
    await runCli(argv, io);
    return process.exitCode ?? 0;
  } finally {
    process.exitCode = previous ?? 0;
  }
}

// Runs a real CLI entry in this process and reports what a subprocess run would: the process
// streams are captured too, for writes that do not take the runtime's stdout/stderr.
export async function runMain(main, argv, runtime = {}) {
  let out = "";
  let err = "";
  const write = (append) => (chunk, encoding, cb) => {
    append(String(chunk));
    (typeof encoding === "function" ? encoding : cb)?.();
    return true;
  };
  const stdout = { write: write((text) => { out += text; }) };
  const stderr = { write: write((text) => { err += text; }) };
  const original = { out: process.stdout.write, err: process.stderr.write, exitCode: process.exitCode };
  process.stdout.write = stdout.write;
  process.stderr.write = stderr.write;
  process.exitCode = 0;
  try {
    const returned = await main(argv, { stdout, stderr, ...runtime });
    const code = typeof returned === "number" ? returned : Number(process.exitCode ?? 0);
    return { code, stdout: out, stderr: err };
  } finally {
    process.stdout.write = original.out;
    process.stderr.write = original.err;
    process.exitCode = original.exitCode ?? 0;
  }
}

// Answers, for a fixture that does not declare them, the two reads a review request makes:
// the PR comment check (no comments), internal-only detection (no changed files) and the gate-comment read
// of the round reset (no gate comment).
export function withReviewRequestDefaults(entries, runChild) {
  const declares = (...wanted) => entries.some((entry) => wanted.every((arg) => entry.assertArgs?.includes(arg)));
  return useGhBridge(async (cmd, args = [], ...rest) => {
    const comments = args[0] === "api" && /\/issues\/\d+\/comments$/u.test(args[1] ?? "") && args.at(-1) === ".[]";
    // Internal-only detection reads the files with the paged read (`pr diff` here).
    const files = args[0] === "pr" && args[1] === "diff" && !declares("diff");
    if (cmd === "gh" && ((comments && !declares(args[1], ".[]")) || files)) {
      return { code: 0, stdout: "", stderr: "" };
    }
    const gateRead = args.find((arg) => /\/(issues\/\d+\/comments|pulls\/\d+\/reviews)\?per_page=100$/u.test(arg));
    if (cmd === "gh" && gateRead && !declares(gateRead)) return { code: 0, stdout: "[[]]\n", stderr: "" };
    return runChild(cmd, args, ...rest);
  });
}

// In-memory stdout/stderr sink for CLI-level tests that pass a `{ write, get }`
// stream stand-in instead of process.stdout/stderr. Distinct from makeGhMock/
// writeGhStub (which stub the `gh` command itself): this only captures what a
// script writes to a stream so a test can assert on it.
export function captureStream() {
  let data = "";
  return { write: (s) => { data += s; }, get: () => data };
}

// `runForCode` with the command bound first.
export const exitCodeOf = (runCli) => (argv, io) => runForCode(runCli, argv, io);

// In-memory `run(cmd, args)` stub for scripts/github/*.mjs unit tests that
// inject a two-arg `run` (not makeGhMock's four-arg `runChild`, and without
// makeGhMock's PATH-stub-parity exit-code-on-overflow contract or its
// hermetic `git` passthrough). Two entry shapes:
//   - order-based: entries are plain { code, stdout, stderr } and are
//     consumed one per call, in array order; pass `repeatLastOnOverflow: true`
//     to keep replaying the last entry forever instead of throwing once
//     entries run out (a fixed-response/single-payload stub).
//   - predicate-routed: entries are { match: (args) => boolean, resp: { code,
//     stdout, stderr } }; the first entry whose `match` returns true for a
//     given call answers it, regardless of call order (a same-signature
//     drop-in for the fetch-ci-logs-style command-matcher stub).
// Both throw (not an encoded exit code) when a call goes unanswered, matching
// the throw-based contract every converted local `stubGh` already used.
export function makeGhStub(entries = [], { repeatLastOnOverflow = false } = {}) {
  const calls = [];
  let counter = 0;
  const toResult = (resp) => ({ code: resp.code ?? 0, stdout: resp.stdout ?? "", stderr: resp.stderr ?? "" });
  const run = async (_cmd, args) => {
    calls.push(args);
    if (entries.length > 0 && typeof entries[0].match === "function") {
      const found = entries.find((entry) => entry.match(args));
      if (!found) throw new Error(`Unexpected gh call: ${args.join(" ")}`);
      return toResult(found.resp ?? {});
    }
    if (counter >= entries.length) {
      if (repeatLastOnOverflow && entries.length > 0) return toResult(entries[entries.length - 1]);
      throw new Error(`Unexpected gh call: ${args.join(" ")}`);
    }
    return toResult(entries[counter++]);
  };
  useGhBridge(run);
  return { run, calls };
}

// Shared JSON-response gh stub for read-command wrappers (view-issue/view-pr/
// list-issues): a success code serializes `payload` to stdout; a non-zero code
// emits empty stdout plus `stderr`, and the single entry repeats so a wrapper
// that calls gh more than once still resolves. Wrappers whose setup differs
// (a fixed non-JSON URL, a per-call stdout override, matcher entries) keep
// their own explicit stub instead of this helper.
export function makeJsonGhStub(payload, { code = 0, stderr = "" } = {}) {
  return makeGhStub([{ code, stdout: code === 0 ? JSON.stringify(payload) : "", stderr }], { repeatLastOnOverflow: true });
}

// Shared fixture body: minimal issue-less PR-body-as-spec content (no linked
// issue) that satisfies the refinement check, matching an ordinary sanctioned
// draft PR. Tests exercising draft/ready or gate-posting logic downstream of
// the refinement check reuse this instead of the check's own content itself.
export const DEFAULT_TEST_PR_BODY = [
  "## Objective",
  "",
  "Test fixture body.",
  "",
  "## In scope",
  "",
  "- the change under test",
  "",
  "## Explicit non-goals",
  "",
  "- n/a",
  "",
  "## Acceptance criteria",
  "",
  "- [ ] covered by the test",
  "",
  "## Definition of done",
  "",
  "- [ ] tests pass",
  "",
  "## Open questions/risks",
  "",
  "- none",
  "",
].join("\n");

// ---------------------------------------------------------------------------
// Real-git fixture for the size-budget check (readyForReview / pre-pr-ready-
// gate wire computeSizeBudget over an ACTUAL local `git diff`, not a gh-stub
// response — see scripts/loop/check-size-budget.mjs's evaluatePrSizeBudget).
// Builds a tiny two-commit repo at `workDir`: a base commit, then a
// `refs/remotes/origin/<baseBranch>` ref pinned to it (the state a real
// `git fetch origin <base>` would leave, without touching the network), then
// one small head commit on top. Returns the real head SHA so the gh-stub PR
// payload's headRefOid can match what git actually computed — required
// because check-size-budget.mjs's diff-capture calls real `git`, not the gh
// stub.
// ---------------------------------------------------------------------------

const GIT_FIXTURE_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  // Mirror the isolation captureSizeBudgetDiff's gitEnvNoDirOverrides
  // applies in production: an ambient GIT_DIR/GIT_WORK_TREE would redirect
  // this fixture's init/add/commit calls into a different repo entirely.
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  // Ignore the machine global/system git config and global excludes so a
  // fixture repo sees only its own .gitignore.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

export function runGitFixture(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_FIXTURE_ENV });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
  }
  return result.stdout.trim();
}

/**
 * Common `git init` + identity + optional initial commit + optional remote
 * fixture. Identity ("Test <test@example.com>") is written into repo-local
 * config right after init so it persists for every later git command against
 * the repo — including a caller's own env-less git helper — not just the
 * commands this helper spawns through GIT_FIXTURE_ENV; a hermetic CI runner
 * has no global user.* to fall back on.
 * @param {string} dir — an existing empty directory (e.g. a mkdtemp result)
 * @param {{ remote?: string, branch?: string, commit?: string|null }} [opts]
 *   `commit` is the initial commit message (default "init"); pass `null` to
 *   skip the initial commit (an init-only, or init+remote-only, fixture).
 */
export function initGitFixture(dir, { remote, branch, commit = "init" } = {}) {
  runGitFixture(dir, branch ? ["init", "-q", "-b", branch] : ["init", "-q"]);
  // Persist identity into repo-local config (see the JSDoc above for why env
  // identity alone is not enough for env-less callers on a hermetic runner).
  runGitFixture(dir, ["config", "user.email", "test@example.com"]);
  runGitFixture(dir, ["config", "user.name", "Test"]);
  if (commit !== null) runGitFixture(dir, ["commit", "-q", "--allow-empty", "-m", commit]);
  if (remote) runGitFixture(dir, ["remote", "add", "origin", remote]);
}

// Merge a base branch that holds its own commit into the checked-out branch, as a base refresh does.
export function mergeBaseBranch(dir) {
  runGitFixture(dir, ["switch", "-q", "-c", "base"]);
  runGitFixture(dir, ["commit", "-q", "--allow-empty", "-m", "base work"]);
  runGitFixture(dir, ["switch", "-q", "-"]);
  runGitFixture(dir, ["merge", "-q", "--no-ff", "-m", "merge base", "base"]);
}

// A real commit outside the history of HEAD, as the old head of a rebased branch is.
export function rewrittenCommit(dir) {
  return runGitFixture(dir, ["commit-tree", "HEAD^{tree}", "-m", "rewritten"]);
}

/**
 * Give a repo with a commit a local bare `origin` (kept inside `.git`) whose default branch is the
 * current branch, so the entry scripts' default-branch trust-config read resolves offline.
 * A repo that already has a github.com `origin` keeps its slug (https is rewritten to the ssh form) and fetches
 * through a `core.sshCommand` stub that serves the local bare repo.
 */
export function addLocalOrigin(dir) {
  // The first worktree is the main checkout: its branch is the default branch, also when dir is a linked worktree.
  const mainDir = runGitFixture(dir, ["worktree", "list", "--porcelain"]).split("\n")[0].slice("worktree ".length);
  const branch = runGitFixture(mainDir, ["branch", "--show-current"]);
  const gitDir = runGitFixture(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const bare = path.join(gitDir, "fake-origin.git");
  runGitFixture(dir, ["init", "-q", "--bare", bare]);
  const url = spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd: dir, encoding: "utf8", env: GIT_FIXTURE_ENV }).stdout.trim();
  if (url) {
    const stub = path.join(gitDir, "fake-ssh.sh");
    cacheFs.writeFileSync(stub, `#!/bin/sh\nexec git upload-pack '${bare}'\n`, { mode: 0o755 });
    runGitFixture(dir, ["config", "core.sshCommand", stub]);
    if (url.startsWith("https://github.com/")) runGitFixture(dir, ["config", "url.git@github.com:.insteadOf", "https://github.com/"]);
  } else runGitFixture(dir, ["remote", "add", "origin", bare]);
  runGitFixture(dir, ["push", "-q", bare, `refs/heads/${branch}:refs/heads/${branch}`]);
  runGitFixture(dir, ["fetch", "-q", "origin"]);
  runGitFixture(dir, ["remote", "set-head", "origin", branch]);
}

/**
 * @param {string} workDir — an existing empty directory (e.g. a mkdtemp result)
 * @param {{
 *   baseBranch?: string,
 *   devloopsYaml?: string|null — written into the BASE commit (not the diff)
 *     so a gates.size override never itself counts toward logic LOC,
 *   headFiles?: Array<{ path: string, content: string }> — files the head
 *     commit adds; defaults to one small code file (an under-budget diff),
 * }} [opts]
 * @returns {{ headSha: string, baseBranch: string }}
 */
export async function initSizeBudgetFixtureRepo(workDir, {
  baseBranch = "main",
  devloopsYaml = null,
  headFiles = [{ path: "src/example.mjs", content: "export function example() {\n  return 1;\n}\n" }],
} = {}) {
  runGitFixture(workDir, ["init", "-q", "-b", baseBranch]);
  runGitFixture(workDir, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(workDir, "README.md"), "base fixture\n", "utf8");
  if (devloopsYaml) await writeFile(path.join(workDir, ".devloops"), devloopsYaml, "utf8");
  runGitFixture(workDir, ["add", "."]);
  runGitFixture(workDir, ["commit", "-q", "-m", "base"]);
  const baseSha = runGitFixture(workDir, ["rev-parse", "HEAD"]);
  runGitFixture(workDir, ["update-ref", `refs/remotes/origin/${baseBranch}`, baseSha]);

  for (const file of headFiles) {
    await mkdir(path.dirname(path.join(workDir, file.path)), { recursive: true });
    await writeFile(path.join(workDir, file.path), file.content, "utf8");
  }
  runGitFixture(workDir, ["add", "."]);
  runGitFixture(workDir, ["commit", "-q", "-m", "head"]);
  const headSha = runGitFixture(workDir, ["rev-parse", "HEAD"]);
  return { headSha, baseBranch };
}

/** A code-file body whose line count is >= `count` changed (added) lines — for
 * size-budget fixtures that need to cross a specific LOC threshold. */
export function repeatedLinesContent(count, { prefix = "const x" } = {}) {
  const lines = [];
  for (let i = 0; i < count; i += 1) lines.push(`${prefix}${i} = ${i};`);
  return `${lines.join("\n")}\n`;
}

/**
 * An actions/checkout pull_request clone has no `refs/remotes/origin/*` and no `origin/HEAD`, which the fail-closed trust-config load needs.
 * Create `origin/main` from HEAD when absent, then set the symbolic ref (refs, not config).
 * Only a GitHub Actions run (`GITHUB_ACTIONS=true`) writes refs into a real checkout; a dev checkout already has them.
 */
export function ensureOriginHead(cwd) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_FIXTURE_ENV });
  const resolved = () => git("symbolic-ref", "-q", "refs/remotes/origin/HEAD").status === 0 && git("rev-parse", "--verify", "-q", "refs/remotes/origin/HEAD^{commit}").status === 0;
  // Parallel test workers share this checkout: a loser of the ref-lock race retries until the winner's refs resolve.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (resolved()) return;
    // A pull_request checkout fetches no remote-tracking refs at all: publish HEAD as the trusted origin/main.
    if (git("rev-parse", "--verify", "-q", "refs/remotes/origin/main").status !== 0) git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("remote", "set-head", "origin", "main");
    if (resolved()) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error(`ensureOriginHead: refs/remotes/origin/HEAD and origin/main did not resolve in ${cwd}`);
}

/**
 * The entry scripts read the trust config from the default branch of the cwd checkout. Make a fixture cwd
 * resolvable offline: a non-git dir becomes a repo, and a repo with a commit but no `origin` gets a local one.
 */
export function ensureTrustConfigCheckout(cwd, scriptPath) {
  const source = scriptPath && resolveScriptPath(scriptPath, process.cwd());
  if (typeof cwd !== "string" || !existsSync(cwd) || (scriptPath && path.basename(scriptPath) !== "index.mjs" && !(existsSync(source) && /loadCommentTrustConfigOrExit\(|\.\.\.TRUST_REFUSAL/.test(cacheFs.readFileSync(source, "utf8"))))) return;
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_FIXTURE_ENV });
  if (git("rev-parse", "--git-dir").status !== 0) {
    initGitFixture(cwd, { branch: "main" });
    addLocalOrigin(cwd);
    return;
  }
  const url = git("config", "--get", "remote.origin.url").stdout.trim();
  // A fixture's fake github.com origin is rewritten only inside the OS temp dir, never in a real checkout.
  const fakeOrigin = /^(git@github\.com:|https:\/\/github\.com\/)/.test(url) && cacheFs.realpathSync(cwd).startsWith(cacheFs.realpathSync(os.tmpdir()) + path.sep);
  // Heal only the real test checkout, so temp fixtures behave the same in CI and locally.
  const isRepoRoot = cacheFs.realpathSync(git("rev-parse", "--show-toplevel").stdout.trim()) === cacheFs.realpathSync(path.resolve(import.meta.dirname, ".."));
  if (url && !fakeOrigin && isRepoRoot) ensureOriginHead(cwd);
  if ((url && !fakeOrigin) || git("rev-parse", "--verify", "HEAD").status !== 0 || git("symbolic-ref", "-q", "refs/remotes/origin/HEAD").status === 0) return;
  if (git("branch", "--show-current").stdout.trim()) addLocalOrigin(cwd);
}

export function runNode(scriptPath, args = [], options = {}) {
  ensureTrustConfigCheckout(options.cwd ?? process.cwd(), scriptPath);
  return new Promise((resolve, reject) => {
    const child = spawn(options.execPath ?? process.execPath, [scriptPath, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", reject);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.on("close", (code, signal) => {
      if (signal) {
        if (stderr && !stderr.endsWith("\n")) stderr += "\n";
        stderr += `runNode: child terminated by signal ${signal}\n`;
      }
      resolve({ code, signal, stdout, stderr });
    });

    child.stdin.end(options.stdinText ?? options.stdin ?? "");
  });
}

export async function writeJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

// The findings log writer takes provenance only from the keyed fan-in ledger (issue 2526).
// Seeds that ledger from writer options that carry `provenance` (a JSON string or an object):
// existing ledger fields are kept, the findings wrapper's verifiedItems, priorItems and
// followUpFromHead are copied, and `verdict` becomes overallVerdict. Returns the options to
// pass to writeGateFindingsLog, without `provenance` and `emitPlan`.
export async function seedFaninProvenance(options, { repoRoot }) {
  const { provenance, emitPlan: _emitPlan, ...rest } = options;
  const ledgerPath = path.resolve(repoRoot, buildGateFaninLedgerPath({ repo: rest.repo, pr: rest.pr, gate: rest.gate, headSha: rest.headSha, tmpRoot: rest.contextTmpRoot || "tmp" }));
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8").catch(() => "{}"));
  const rawFindings = rest.findingsFile !== undefined ? await readFile(path.resolve(repoRoot, rest.findingsFile), "utf8") : rest.findings;
  const wrapper = typeof rawFindings === "string" ? JSON.parse(rawFindings) : null;
  const copied = {};
  if (wrapper && !Array.isArray(wrapper)) {
    for (const key of ["verifiedItems", "priorItems", "followUpFromHead"]) if (wrapper[key] !== undefined) copied[key] = wrapper[key];
  }
  await mkdir(path.dirname(ledgerPath), { recursive: true });
  await writeSealed(ledgerPath, JSON.stringify({
    ...ledger,
    ...copied,
    ...(rest.verdict !== undefined ? { overallVerdict: rest.verdict } : {}),
    provenance: typeof provenance === "string" ? JSON.parse(provenance) : provenance,
  }));
  return { ...rest, executionMode: rest.executionMode ?? "fanout_fanin" };
}

// Standard env for tests that spawn or in-process-call the dev-loop startup
// resolver. The async-start contract (packages/core/src/loop/async-start-contract.mts)
// requires a recognized async-context marker (see run-context.mjs's
// ASYNC_CONTEXT_ENV_MARKERS)
// for async-dispatch strategies; hand-rolled env objects that omit it are
// green wherever an ambient marker happens to exist (a harness subagent
// session) and red in CI (where none does). Route every resolver-spawning
// test's env through this helper instead of hand-rolling the bypass/run-id
// keys.
//
// Pass `{ DEVLOOPS_RUN_ID: undefined }` to deliberately test the
// absent-marker fail-closed path — an explicit `undefined` override deletes
// the key rather than leaving it present-but-undefined.
export function resolverTestEnv(overrides = {}) {
  const env = {
    DEVLOOPS_WORKTREE_BYPASS: "1",
    DEVLOOPS_OWNERSHIP_BYPASS: "1",
    DEVLOOPS_RUN_ID: "test-run-resolver-env",
    ...overrides,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return env;
}

function buildGhStubScript() {
  return [
    "#!/usr/bin/env bun",
    'const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");',
    'const path = require("node:path");',
    'const sequencePath = process.env.GH_SEQUENCE_PATH;',
    'const counterPath = process.env.GH_COUNTER_PATH;',
    'const claimsDir = process.env.GH_CLAIMS_DIR;',
    'const ghLogPath = process.env.GH_LOG_PATH;',
    'const mode = process.env.GH_STUB_MODE || "sequential";',
    'const repeatLast = process.env.GH_REPEAT_LAST_ON_OVERFLOW === "1";',
    'const entries = JSON.parse(readFileSync(sequencePath, "utf8"));',
    'const actual = process.argv.slice(2);',
    'const fail = (code, message) => { process.stderr.write(`${message}\\n`); process.exit(code); };',
    // The same default as makeGhMock: no workflow runs, unless a fixture scripts the read.
    'if (String(actual.at(-1)).includes("/actions/runs?head_sha=") && !entries.some((e) => [...(e.assertArgs ?? []), ...(e.assertArgContains ?? [])].some((a) => a.includes("/actions/runs")))) { process.stdout.write("[{\\"workflow_runs\\":[]}]"); process.exit(0); }',
    // Same for the start check of `loop startup --issue`: no labels and an accepted P2 triage verdict, unless a fixture scripts the read.
    'if (actual[0] === "issue" && actual[1] === "view" && actual.at(-1) === "labels" && !entries.some((e) => (e.assertArgs ?? []).includes("labels"))) { process.stdout.write(JSON.stringify({ labels: [] })); process.exit(0); }',
    // The triage comment read answers only from an entry that names its query, so a plain `api graphql` entry never claims it.
    'const isTriageRead = actual.some((a) => a.includes("query TriageComments"));',
    'const readsTriage = (e) => (e.assertArgContains ?? []).includes("query TriageComments");',
    'if (isTriageRead && !entries.some(readsTriage)) { const issue = actual.find((a) => a.startsWith("number=")).slice(7); process.stdout.write(JSON.stringify([{ data: { repository: { issue: { comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: `<!-- dev-loops:triage-verdict issue=${issue} decision=accept level=P2 execution=j1-fixture -->`, createdAt: "2027-01-01T00:00:00Z", authorAssociation: "OWNER", author: { login: "fixture" } }] } } } } }])); process.exit(0); }',
    // The same second-rollup-read default as makeGhMock, kept on disk because each gh call is a process.
    'const viewPath = `${sequencePath}.view`;',
    'if (actual[1] === "view" && actual.at(-1) === "headRefOid,statusCheckRollup" && !entries.some((e) => e.assertArgs?.includes("headRefOid,statusCheckRollup"))) {',
    '  let view = null;',
    '  try { view = readFileSync(viewPath, "utf8"); } catch {}',
    '  if (view !== null) { process.stdout.write(view); process.exit(0); }',
    '}',
    'let entry = null;',
    'if (mode === "claims") {',
    '  for (let index = 0; index < entries.length; index += 1) {',
    '    const candidate = entries[index];',
    '    const expectedArgs = Array.isArray(candidate.assertArgs) ? candidate.assertArgs : [];',
    '    if (readsTriage(candidate) !== isTriageRead) continue;',
    '    if (!expectedArgs.every((expected) => actual.includes(expected))) continue;',
    '    try {',
    '      mkdirSync(path.join(claimsDir, String(index)));',
    '      entry = candidate;',
    '      break;',
    '    } catch {',
    '      continue;',
    '    }',
    '  }',
    '  if (entry == null) {',
    '    fail(97, `unexpected gh args: ${actual.join(" ")}`);',
    '  }',
    '} else {',
    '  const current = Number(readFileSync(counterPath, "utf8").trim() || "0");',
    '  if (current >= entries.length && (!repeatLast || entries.length === 0)) {',
    '    fail(97, `unexpected extra gh call #${current + 1}: ${actual.join(" ")}`);',
    '  }',
    '  const index = Math.min(current, entries.length - 1);',
    '  entry = entries[index];',
    '  writeFileSync(counterPath, String(current + 1));',
    '}',
    'if (ghLogPath) {',
    '  appendFileSync(ghLogPath, `${JSON.stringify(actual)}\\n`);',
    '}',
    'let stdin = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { stdin += chunk; });',
    'process.stdin.on("end", () => {',
    '  if (entry.assertArgs) {',
    '    for (const expected of entry.assertArgs) {',
    '      if (!actual.includes(expected)) {',
    '        fail(98, `missing expected gh arg: ${expected}${actual.length > 0 ? `\\nactual: ${actual.join(" ")}` : ""}`);',
    '      }',
    '    }',
    '  }',
    '  if (entry.assertStdinIncludes) {',
    '    for (const expected of entry.assertStdinIncludes) {',
    '      if (!stdin.includes(expected)) {',
    '        fail(96, `missing expected stdin text: ${expected}`);',
    '      }',
    '    }',
    '  }',
    '  if (entry.assertStdinNotIncludes) {',
    '    for (const forbidden of entry.assertStdinNotIncludes) {',
    '      if (stdin.includes(forbidden)) {',
    '        fail(95, `unexpected stdin text: ${forbidden}`);',
    '      }',
    '    }',
    '  }',
    '  if (entry.assertArgContains) {',
    '    for (const expected of entry.assertArgContains) {',
    '      if (!actual.some((a) => a.includes(expected))) {',
    '        fail(94, `missing expected arg substring: ${expected}\\nactual: ${actual.join(" ")}`);',
    '      }',
    '    }',
    '  }',
    '  if (entry.assertArgNotContains) {',
    '    for (const forbidden of entry.assertArgNotContains) {',
    '      if (actual.some((a) => a.includes(forbidden))) {',
    '        fail(93, `unexpected arg substring: ${forbidden}`);',
    '      }',
    '    }',
    '  }',
    '  if (entry.stderr) process.stderr.write(entry.stderr);',
    '  if (entry.stdout) process.stdout.write(entry.stdout);',
    '  if (actual[0] === "pr" && actual[1] === "view" && String(actual.at(-1)).includes("statusCheckRollup")) {',
    '    try {',
    '      const view = JSON.parse(entry.stdout);',
    '      writeFileSync(viewPath, JSON.stringify({ headRefOid: view.headRefOid, statusCheckRollup: view.statusCheckRollup ?? [] }));',
    '    } catch {}',
    '  }',
    '  process.exit(entry.exitCode ?? 0);',
    '});',
    "",
  ].join("\n");
}

export async function writeGhStub(tempDir, entries = [], {
  commandName = "gh",
  matchMode = "sequential",
  repeatLastOnOverflow = false,
  logCalls = false,
} = {}) {
  const sequencePath = path.join(tempDir, `${commandName}-sequence.json`);
  const ghPath = path.join(tempDir, commandName);
  const counterPath = matchMode === "claims" ? null : path.join(tempDir, `${commandName}-counter.txt`);
  const claimsDir = matchMode === "claims" ? path.join(tempDir, `${commandName}-claims`) : null;
  const ghLogPath = logCalls ? path.join(tempDir, `${commandName}-log.jsonl`) : null;

  await writeFile(sequencePath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  if (counterPath) {
    await writeFile(counterPath, "0\n", "utf8");
  }
  if (claimsDir) {
    await mkdir(claimsDir, { recursive: true });
  }
  if (ghLogPath) {
    await writeFile(ghLogPath, "", "utf8");
  }
  await writeFile(ghPath, buildGhStubScript(), "utf8");
  await chmod(ghPath, 0o755);

  const env = {
    ...(commandName === "gh" ? githubPreloadEnv(ghPath, runIdFreeEnv()) : runIdFreeEnv()),
    PATH: [tempDir, process.env.PATH ?? ""].filter(Boolean).join(path.delimiter),
    // Attest to the test-mode GitHub-write guard (issue #2216) that `gh` is
    // stubbed at the process boundary, so a subprocess that reaches a write
    // helper with the live in-process seam is not blocked as unstubbed.
    DEV_LOOPS_GH_STUB: "1",
    GH_SEQUENCE_PATH: sequencePath,
    GH_STUB_MODE: matchMode,
    GH_REPEAT_LAST_ON_OVERFLOW: repeatLastOnOverflow ? "1" : "0",
  };

  if (counterPath) {
    env.GH_COUNTER_PATH = counterPath;
  }
  if (claimsDir) {
    env.GH_CLAIMS_DIR = claimsDir;
  }
  if (ghLogPath) {
    env.GH_LOG_PATH = ghLogPath;
  }

  // A read of this process answers from the stub too, as `env` does for a started command.
  if (commandName === "gh") installGhBridge(runGhStub(ghPath, env));

  return {
    env,
    ghPath,
    ghLogPath,
    sequencePath,
    counterPath,
    claimsDir,
  };
}

// The environment of a spawned command that reads a PR with no labels from the fake GitHub.
export async function labellessGhEnv(tempDir) {
  return (await writeGhStub(tempDir, [{ stdout: '{"labels":[]}' }], { repeatLastOnOverflow: true })).env;
}

// pr create needs a pre-PR review record for the --head branch head. This helper writes a real one in
// the run's cwd. A run without a cwd gets a throwaway git fixture (the repo's own branches would
// shadow the test's --head names); a non-git tmp cwd is initialized first.
export async function runNodeWithPrePrRecord(scriptPath, args = [], options = {}) {
  const headIdx = args.findIndex((a) => a === "--head" || a === "-H");
  const head = headIdx >= 0 ? args[headIdx + 1] : null;
  let cwd = options.cwd;
  let fixture = null;
  if (!cwd) {
    fixture = await mkdtemp(path.join(os.tmpdir(), "dev-loops-create-pr-fixture-"));
    cwd = fixture;
  }
  const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: GIT_FIXTURE_ENV }).trim();
  let created = false;
  if (!options.noRecord && cwd && existsSync(cwd)) {
    try {
      let hasRepo = true;
      try { git("rev-parse", "--show-toplevel"); } catch { hasRepo = false; }
      if (!hasRepo && cwd.startsWith(os.tmpdir())) git("init", "-q", "-b", "main");
      try { git("rev-parse", "--verify", "HEAD^{commit}"); } catch {
        git("-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");
      }
      if (head) {
        try { git("rev-parse", "--verify", `${head}^{commit}`); } catch { git("branch", head); created = true; }
      }
      if (!head || git("rev-parse", `${head}^{commit}`) === git("rev-parse", "HEAD")) {
        writePrePrReviewRecord({ cwd, verdict: "clean", disposition: "none" });
      }
    } catch { /* not a usable git repo: the run reports its own failure */ }
  }
  try {
    return await runNode(scriptPath, args, { ...options, cwd });
  } finally {
    if (created && !fixture) git("branch", "-D", head);
    if (fixture) await rm(fixture, { recursive: true, force: true });
  }
}

// Issue 3224: run `fn` with the process cwd inside a fake linked worktree whose run-context file
// (minted by `loop startup --claim`) is the only run id source. Callers pass `env: runIdFreeEnv()`.
export async function withLaneRunContext(fn) {
  const cwd = cacheFs.realpathSync(await mkdtemp(path.join(os.tmpdir(), "lane-run-context-")));
  const previous = process.cwd();
  try {
    await writeFile(path.join(cwd, ".git"), "gitdir: ./.git-common/worktrees/lane\n");
    const lane = ensureLaneRunContext({ env: {}, cwd });
    process.chdir(cwd);
    return await fn({ cwd, runId: lane.runId });
  } finally {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  }
}

/** A source module under either extension. */
export const isSourceModule = (name) => /\.m[jt]s$/.test(name);

/** The `.mjs` command name of a source path, as allowlists and doc rows name it. */
export const commandName = (file) => file.replace(/\.mts$/, ".mjs");

/** Runs `fn` on a temp tree that holds `files` (relative path to text). */
export function withFiles(files, fn) {
  return withTempDir(async (dir) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), text);
    }
    return fn(dir);
  });
}

/** `spawnSync` for a fixture cwd: makes the cwd's default-branch trust-config read resolvable first. */
export function spawnSyncTrusted(command, args = [], options = {}) {
  ensureTrustConfigCheckout(options.cwd ?? process.cwd(), args[0]);
  return spawnSync(command, args, options);
}
