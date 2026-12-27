import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { recordGhCall } from "../github/gh-call-log.mjs";
import { assertWritableBody } from "../github/issue-ops.mjs";

/**
 * Shared CLI primitives for arg parsing, validation, and child process execution.
 * Extracted from scripts/_cli-primitives.mjs per issue #548 Phase 2.
 */

/**
 * Parse argv with node:util parseArgs while preserving the legacy hand-rolled
 * parser semantics that several callers depend on:
 *
 * - Unknown options/positionals throw `Unknown argument: <raw>`.
 * - A string option whose value is missing or looks like another flag throws
 *   `Missing value for <--flag>`.
 *
 * Returns a Map of canonical option name -> value (last-wins for repeats, which
 * matches the legacy while/shift loops that simply reassigned on each match).
 *
 * @param {string[]} argv
 * @param {Record<string, { type: "string" | "boolean", short?: string }>} options
 * @param {(message: string) => Error} [parseError]
 * @param {{ allowPositionals?: boolean, flagPattern?: RegExp }} [config]
 * @returns {{ values: Map<string, string | boolean>, positionals: string[] }}
 */
export function parseCliTokens(argv, options, parseError = null, { allowPositionals = false, flagPattern = /^--/u, help = false } = {}) {
  const { tokens } = parseArgs({
    args: [...argv],
    options,
    allowPositionals: true,
    strict: false,
    tokens: true,
  });

  const values = new Map();
  const positionals = [];

  for (const token of tokens) {
    if (token.kind === "positional") {
      if (allowPositionals) {
        positionals.push(token.value);
        continue;
      }
      throw unknownArgumentError(token.value, parseError, { help });
    }

    if (token.kind !== "option") {
      continue;
    }

    const spec = options[token.name];
    if (!spec) {
      throw unknownArgumentError(token.rawName, parseError, { help });
    }

    if (spec.type === "boolean") {
      // A bare boolean flag carries no value (parseArgs → undefined) and means true;
      // an explicit inline value (e.g. --flag=false) is honored rather than forced true.
      values.set(token.name, token.value === undefined ? true : token.value !== "false");
      continue;
    }

    const value = token.value;
    if (typeof value !== "string" || value.length === 0 || flagPattern.test(value)) {
      throw toCliError(`Missing value for ${token.rawName}`, parseError);
    }
    values.set(token.name, value);
  }

  return { values, positionals };
}

/**
 * Builds the unknown-flag refusal with its recovery (RECOVERY-COMMAND-REQUIRED).
 * The message is `Unknown argument: <flag>`.
 *
 * @param {string} flag
 * @param {(message: string) => Error} [parseError]
 * @returns {Error}
 */
export function unknownArgumentError(flag, parseError = null, { help = false } = {}) {
  return Object.assign(toCliError(`Unknown argument: ${flag}`, parseError), {
    // Only a script with a --help branch may name it.
    recovery: `Rerun without ${flag} and any value given with it; ${help ? "run the script with --help to list the accepted flags" : "use only the flags the script documents"}.`,
  });
}

/**
 * Maps a strict node:util parseArgs unknown-option error (ERR_PARSE_ARGS_UNKNOWN_OPTION)
 * and unexpected-positional error (ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL) to unknownArgumentError; rethrows any other error.
 *
 * @param {Error} error
 * @returns {never}
 */
export function rethrowParseArgsError(error, { help = false } = {}) {
  if (error?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    // A flag may contain quotes, so take everything between the opening quote and Node's fixed suffix.
    throw unknownArgumentError(/^Unknown option '(.*?)'(?:\. To specify|$)/su.exec(error.message)?.[1] ?? "the flag", null, { help });
  }
  if (error?.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
    // A positional may contain quotes, so take everything between the opening quote and the fixed suffix.
    throw unknownArgumentError(/^Unexpected argument '(.*)'\. This command/su.exec(error.message)?.[1] ?? "the flag", null, { help });
  }
  throw error;
}

function toCliError(message, parseError) {
  if (typeof parseError === "function") {
    return parseError(message);
  }
  return new Error(message);
}

/**
 * Validates the value attached to a parsed node:util parseArgs option token
 * (`tokens: true`), rejecting missing or flag-like values with
 * `Missing value for <--flag>`.
 *
 * @param {{ value?: string, rawName?: string }} token - a parseArgs option token
 * @param {(message: string) => Error} [parseError]
 * @param {{ flagPattern?: RegExp }} [config]
 * @returns {string}
 */
export function requireTokenValue(token, parseError = null, { flagPattern = /^--/u } = {}) {
  const value = token?.value;
  if (typeof value !== "string" || value.length === 0 || flagPattern.test(value)) {
    throw toCliError(`Missing value for ${token?.rawName}`, parseError);
  }
  return value;
}

export function parsePositiveInteger(value, flag, parseError = null) {
  if (!/^\d+$/.test(value) || Number(value) === 0) {
    throw toCliError(`${flag} must be a positive integer`, parseError);
  }
  return Number(value);
}

export function parseNonNegativeInteger(value, flag, parseError = null) {
  if (!/^\d+$/.test(value)) {
    throw toCliError(`${flag} must be a non-negative integer, got "${value}"`, parseError);
  }
  return Number(value);
}

export function parsePrNumber(value, parseError = null) {
  return parsePositiveInteger(value, "--pr", parseError);
}

export function parseIssueNumber(value, parseError = null) {
  return parsePositiveInteger(value, "--issue", parseError);
}

// Parse a comma-separated allowlist of numeric issue/PR ids (e.g. `1670,9000`
// from an `--allowed-refs` CLI option). Returns the ids as deduped numeric
// strings, empty array for an empty/whitespace-only input. Rejects any
// non-numeric (or zero) entry so a typo can never silently allowlist nothing.
export function parseAllowedRefsCsv(value, flag, parseError = null) {
  const parts = String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const ids = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part) || Number(part) === 0) {
      throw toCliError(`${flag} must be a comma-separated list of positive integers (got ${JSON.stringify(part)})`, parseError);
    }
    if (!ids.includes(part)) {
      ids.push(part);
    }
  }
  return ids;
}

// `stdinText` is optional and additive: omit it and stdin stays closed exactly
// as before. Supply it (a `gh api ... --input -` payload) and it is piped in,
// so a caller that needs stdin no longer has to reach for a second, separately
// injected runner — every gh call in a script can route through the ONE
// runChild its tests already stub.
// `timeoutMs` is optional and additive: when set, spawn kills the child at the bound, so the close handler settles with a signal exit and `timedOut: true`.
// Every default-runner `gh` call takes a gh-throttle slot first.
// A secondary rate limit or pre-send transport failure backs off once, retakes a slot and retries; a second secondary limit throws RATE_LIMITED, and a second transport failure returns the failed result unchanged.
// `sleep` is a test seam. gh-throttle and gh are imported lazily to avoid an import cycle.
// `cwd` is optional: it sets the child's working directory and the checkout the gh slot is taken for.
export async function runChild(command, args, env = process.env, stdinText = undefined, { timeoutMs, sleep, cwd, remainingMs } = {}) {
  const timeLeft = (delayMs = 0) => {
    const left = remainingMs?.() ?? Infinity;
    if (left <= delayMs) throw Object.assign(new Error("The GitHub read could not finish within the remaining wait budget."), { code: "GH_TIMEOUT" });
    return left;
  };
  const boundedSleep = remainingMs ? (ms) => {
    timeLeft(ms);
    return (sleep ?? delay)(ms);
  } : undefined;
  const once = async () => {
    timeLeft();
    if (command === "gh") await (await import("../github/gh-throttle.mjs")).takeGhSlot({ env, cwd, sleep: boundedSleep });
    const budget = timeLeft();
    const childTimeout = remainingMs ? Math.ceil(Math.min(timeoutMs ?? Infinity, budget)) : timeoutMs;
    return spawnChild(command, args, env, stdinText, childTimeout, cwd);
  };
  if (command !== "gh") return once();
  return (await import("../github/gh.mjs")).withSecondaryLimitBackoff(once, { sleep: boundedSleep ?? sleep });
}

function spawnChild(command, args, env, stdinText, timeoutMs, cwd) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(command, args, { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    // Decode on the stream, so a character split between two chunks stays whole.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    }
    child.on("error", reject);
    child.on("close", (code) => {
      // `child.killed` is true only when this process sent the signal, so the spawn timer's kill is the one a signal death can be told from.
      resolve(timeoutMs !== undefined && child.killed ? { code, stdout, stderr, timedOut: true } : { code, stdout, stderr });
      if (command === "gh") recordGhCall(args, { durationMs: Date.now() - startedAt, status: code ?? 1, stderr });
    });
  });
}

/**
 * Resolve a `--body <text>` / `--body-file <path>` pair to the actual body
 * string, the one file-reading step every `--body-file` CLI flag in this repo
 * needs: read the file (or stdin, when `allowStdin` and `bodyFile === "-"`)
 * and FAIL CLOSED (throw) on an empty/whitespace-only result, so a blank or
 * unreadable `--body-file` can never silently clear a PR/comment body. When
 * `bodyFile` is absent, `body` is returned unchanged (no emptiness check —
 * callers that must reject an empty inline `--body` do that themselves,
 * since not every caller enforces it).
 *
 * @param {object} input
 * @param {string} [input.body] — inline body value, returned as-is when no bodyFile
 * @param {string} [input.bodyFile] — path to read the body from ("-" = stdin, when allowStdin)
 * @param {boolean} [input.allowEmptyBody] — skip the empty/`null` refusal (`--allow-empty-body`); default false
 * @param {string} [input.emptyBodyRemedy] — recovery text appended to the `null` refusal; default names `--allow-empty-body`
 * @param {boolean} [input.allowStdin] — honor `bodyFile === "-"` as stdin (fd 0); default false
 * @returns {Promise<string | undefined>}
 */
export async function resolveBodyOrFile({ body, bodyFile, allowStdin = false, allowEmptyBody = false, emptyBodyRemedy } = {}) {
  if (bodyFile === undefined || bodyFile === null) {
    if (body !== undefined) assertWritableBody(body, "--body", allowEmptyBody, emptyBodyRemedy);
    return body;
  }
  // fs/promises readFile does not accept an integer fd, so stdin (fd 0) is
  // read synchronously via readFileSync, which does accept one.
  const content = allowStdin && bodyFile === "-" ? readFileSync(0, "utf8") : await readFile(bodyFile, "utf8");
  assertWritableBody(content, `--body-file ${bodyFile}`, allowEmptyBody, emptyBodyRemedy);
  return content;
}

// POSIX single-quote a value so a pasted command reproduces the exact bytes; a value of only safe characters stays bare.
export const shellQuote = (value) => {
  const text = String(value);
  return /^[\w./:=@-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
};

export function assertPlausibleRef(ref, label, onError = (message) => new Error(message)) {
  if (typeof ref !== "string" || ref.length === 0 || ref.startsWith("-") || ref.includes("..")) {
    throw onError(`${label} must be a plausible git ref (no leading '-', no '..')`);
  }
}

/** One assertion for every gh invocation that returns a runChild result. */
export function assertGhSuccess(result, label = "gh command") {
  if (result.code !== 0) {
    throw new Error(`${label} failed: ${result.stderr.trim() || `exit code ${result.code}`}`);
  }
}

/** A boolean CLI flag value: absent or bare means true, `true`/`1` mean true, anything else (`false`, `0`) means false. */
export const booleanFlagValue = (v) => v === undefined || v === true || /^(?:true|1)$/iu.test(String(v));
