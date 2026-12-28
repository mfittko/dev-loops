import { parseArgs } from "node:util";
import "../config/gh-settings.mts";
import { parseRepoSlug } from "../github/repo-slug.mts";

/**
 * Shared CLI primitives for arg parsing, validation, and child process execution.
 * Extracted from scripts/_cli-primitives.mjs per issue #548 Phase 2.
 */

/**
 * Parse argv with node:util parseArgs while preserving the legacy hand-rolled
 * parser semantics that several callers depend on:
 *
 * - Unknown options/positionals throw `Unknown argument: <raw>`; `positionalLabel` names a positional differently.
 * - A string option whose value is missing or looks like another flag throws
 *   `Missing value for <--flag>`.
 * - `--help` ends the parsing at once, so no later token or missing option refuses the call.
 *
 * An option of the table can also say:
 * - `multiple`: collect every value in an array.
 * - `required`: refuse a call without it (`true`, or the refusal text).
 * - `integer`: the smallest accepted value, 0 or 1; the value is a number.
 * - `repo`: the value is an `<owner/name>` slug.
 * - `inline` on a boolean: "refuse" or "ignore" an inline value such as `=false`; without it the value is read.
 * - `blank: "omit"`: an empty or whitespace value counts as absent.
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
export function parseCliTokens(argv, options, parseError = null, { allowPositionals = false, flagPattern = /^--/u, help = false, positionalLabel = null } = {}) {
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
      if (positionalLabel) throw toCliError(`${positionalLabel}: ${token.value}`, parseError);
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
      if (spec.inline === "refuse" && token.value !== undefined) {
        throw unknownArgumentError(`${token.rawName}=${token.value}`, parseError, { help });
      }
      // A bare boolean flag carries no value (parseArgs → undefined) and means true;
      // an explicit inline value (e.g. --flag=false) is honored rather than forced true.
      const on = spec.inline === "ignore" || token.value === undefined || token.value !== "false";
      values.set(token.name, on);
      if (token.name === "help" && on) return { values, positionals };
      continue;
    }

    const value = token.value;
    if (spec.blank === "omit" && !value?.trim()) continue;
    if (typeof value !== "string" || value.length === 0 || flagPattern.test(value)) {
      throw toCliError(`Missing value for ${token.rawName}`, parseError);
    }
    const typed = readOptionValue(value, token.rawName, spec, parseError);
    values.set(token.name, spec.multiple ? [...(values.get(token.name) ?? []), typed] : typed);
  }

  for (const [name, spec] of Object.entries(options)) {
    if (spec.required && !values.has(name)) {
      throw toCliError(spec.required === true ? `--${name} is required` : spec.required, parseError);
    }
  }

  return { values, positionals };
}

function readOptionValue(value, rawName, spec, parseError) {
  if (spec.integer !== undefined) {
    const number = Number(value);
    if (!Number.isInteger(number) || number < spec.integer) {
      throw toCliError(`${rawName} must be a ${spec.integer === 0 ? "non-negative" : "positive"} integer, got "${value}"`, parseError);
    }
    return number;
  }
  if (spec.repo) {
    try {
      parseRepoSlug(value, { errorMessage: `${rawName} must match <owner/name>` });
    } catch (error) {
      throw toCliError(error.message, parseError);
    }
  }
  return value;
}

/**
 * The parser of a command that runs on runCommandCli: the values as one object with camel-case keys
 * (`older-than` becomes `olderThan`), positionals in `_positional` when the command allows them.
 */
export function parseCommandArgs(argv, options, parseError, { allowPositionals = false } = {}) {
  const { values, positionals } = parseCliTokens(argv, options, parseError, { allowPositionals, flagPattern: /^-/u, help: true, positionalLabel: "Unexpected argument" });
  const args = Object.fromEntries([...values].map(([name, value]) => [name.replace(/-(\w)/gu, (_match, letter) => letter.toUpperCase()), value]));
  if (allowPositionals) args._positional = positionals;
  return args;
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

export { assertGhSuccess, runChild } from "../github/run-child.mts";

export { resolveBodyOrFile } from "../github/issue-writes.mts";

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

/** A boolean CLI flag value: absent or bare means true, `true`/`1` mean true, anything else (`false`, `0`) means false. */
export const booleanFlagValue = (v) => v === undefined || v === true || /^(?:true|1)$/iu.test(String(v));
