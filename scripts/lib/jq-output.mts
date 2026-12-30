// Shared --jq / --silent output helper for the JSON-emitting dev-loops scripts.
// One helper applied uniformly so the loop never falls back to
// `gh api | python3` or inline `node -e` to read tool JSON.
// BASE-JQ-OUTPUT-GUARANTEE: emitResult is the single shared emit path every
// JSON-emitting command routes through (enforced by the jq-output-base-guarantee
// contract test).
//
// Convention (also documented in skills/dev-loop/SKILL.md):
//   prefer the dev-loops subcommand
//     -> `--silent`/`-s` for a yes/no status check (zero output, exit code only)
//     -> `--jq <filter>` to extract a field from the result
//     -> `gh --jq` on a raw gh call
//     -> NEVER `| python3` or `node -e`.
//
// jq subset (NOT full jq — fails closed clearly on anything outside this):
//   .                identity
//   .field           field access (also .a.b.c chains)
//   .field[]         iterate an array field
//   .[]              iterate an array / object values
//   .[N] / .field[N] index access
//   a | b            pipe
//   select(<pred>)   filter the current value(s) by a predicate
//   length           count of array/string/object
//   keys             sorted object keys (or array indices)
//   predicates inside select: .x == <lit>, !=, <, <=, >, >=, and a bare path
//                  (truthy test). <lit> is a JSON string/number/true/false/null.
// Anything else -> JqFilterError (fail closed).

// Import from the node:-pure copy, NOT ../_core-helpers.mjs: that re-exports
// from @dev-loops/core, and jq-output sits on the release-script import closure
// (verify-release-approval imports it), which the release workflows load with
// bare `node` before any install. See scripts/lib/format-cli-error.mjs.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { formatCliError } from "./format-cli-error.mts";
import { JqFilterError, evaluateJqFilter, assertJqFilterSyntax } from "./jq-filter.mts";

/** A writable stream, or the sink of a test. */
export interface Sink {
  write(text: string): unknown;
}

/** The parsed output options that every command has. */
export interface OutputOptions {
  help?: boolean;
  jq?: string;
  silent?: boolean;
  fields?: string;
}

/** What a command can inject into the runner; a command adds its own seams to it. */
export interface CommandIo {
  cwd?: string;
  stdout?: Sink;
  stderr?: Sink;
  env?: NodeJS.ProcessEnv;
  ghCommand?: string;
  run?: unknown;
}

/** The second argument of an operation. */
export interface CommandContext {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  ghCommand: string;
  run: unknown;
  stderr: Sink;
  stdout: Sink;
  trust?: unknown;
}

/** The table of one command; runCommandCli lists what each value does. */
export interface CommandShell<O extends OutputOptions, R, S extends object = object> {
  usage: string | ((options: O) => string);
  parse: (argv: string[]) => O;
  operate: (options: O, context: CommandContext & S) => R | Promise<R>;
  argumentExit?: number;
  formatArgumentError?: (error: unknown) => string;
  outputToStderr?: (result: R) => boolean;
  loadTrust?: (options: O, context: CommandContext & S) => unknown;
  formatError?: (error: unknown) => string;
  errorExit?: (error: unknown) => number;
  render?: (result: R, options: O) => string | undefined;
  jqRootKey?: string;
  strictPaths?: boolean;
  exitCode?: (result: R, options: O, code: number) => number;
  outFile?: (options: O) => string | undefined;
  afterOutput?: (context: CommandContext & S) => void | Promise<void>;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

// One-level listing of the real paths in a result, for the missing-path error.
function describeOutputPaths(result: unknown) {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return ".";
  const paths: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const sub of Object.keys(value)) paths.push(`.${key}.${sub}`);
    } else {
      paths.push(`.${key}`);
    }
  }
  return paths.join(", ");
}

// jq truthiness for --silent: matches `jq -e` exit semantics — the status is
// based on the LAST output value (empty output is falsy; a value is truthy
// unless it is null or false).
function streamIsTruthy(stream: unknown[]) {
  if (stream.length === 0) return false;
  const last = stream[stream.length - 1];
  return last !== null && last !== false && last !== undefined;
}

// Single source of truth for the invalid-filter stderr envelope, shared by
// emitResult's own (data-dependent-inclusive) error path and the parse-time
// preflightJqFilter check below, so the two byte-for-byte agree.
function formatJqFilterErrorEnvelope(error: JqFilterError) {
  return JSON.stringify({ ok: false, error: `--jq (BASE-JQ-OUTPUT-GUARANTEE): ${error.message}` });
}

// Fail-fast --jq syntax preflight for mutation wrappers: call this AFTER
// argument parsing but BEFORE the wrapper's mutation runs. A syntactically
// invalid filter writes the exact stderr envelope emitResult's own
// JqFilterError branch would produce and returns 2 — the caller should
// return that code immediately, skipping the mutation. `undefined` means
// `jq` is absent or syntactically valid; the wrapper proceeds normally (its
// own eventual emitResult call still handles data-dependent jq errors and
// the success/failure path, unchanged).
export function preflightJqFilter(jq: string | undefined, { stderr = process.stderr }: { stderr?: Sink } = {}) {
  if (jq === undefined) return undefined;
  try {
    assertJqFilterSyntax(jq);
    return undefined;
  } catch (error) {
    if (!(error instanceof JqFilterError)) throw error;
    stderr.write(`${formatJqFilterErrorEnvelope(error)}\n`);
    return 2;
  }
}

// Fail-fast --fields preflight for mutation wrappers: call this AFTER
// argument parsing but BEFORE the wrapper's mutation runs, mirroring
// preflightJqFilter above. `undefined` means there is nothing to validate
// (fields omitted) or the spec is syntactically valid; the wrapper proceeds
// normally (its own eventual emitResult call still handles data-dependent
// --fields errors — unknown field, non-scalar value, embedded tab/newline —
// unchanged). Only the two SYNTACTIC, data-independent failures fail closed
// here: combining --fields with --jq/--silent, and a malformed/empty field
// list. Writes the exact stderr envelope emitResult's own --fields branch
// would produce (formatFieldsErrorEnvelope, the one shared formatter) and
// returns 2 — the caller should return that code immediately, skipping the
// mutation.
export function preflightFieldsSpec(
  fields: string | undefined,
  { jq = undefined, silent = false, stderr = process.stderr }: { jq?: string; silent?: boolean; stderr?: Sink } = {},
) {
  if (fields === undefined) return undefined;
  if (jq !== undefined || silent) {
    const conflict = jq !== undefined ? "--jq" : "--silent";
    stderr.write(`${formatFieldsErrorEnvelope(new JqFilterError(`cannot combine with ${conflict}`))}\n`);
    return 2;
  }
  try {
    assertFieldsSpecSyntax(fields);
    return undefined;
  } catch (error) {
    if (!(error instanceof JqFilterError)) throw error;
    stderr.write(`${formatFieldsErrorEnvelope(error)}\n`);
    return 2;
  }
}

function renderJqStream(stream: unknown[]) {
  // jq prints each value on its own line; single value => just that value.
  return stream
    .map((v) => (typeof v === "string" ? v : JSON.stringify(v ?? null)))
    .join("\n");
}

// Single source of truth for the --fields stderr envelope, mirroring the --jq
// one so the two fail-closed paths read identically (same rule ID, same shape).
function formatFieldsErrorEnvelope(error: JqFilterError) {
  return JSON.stringify({ ok: false, error: `--fields (BASE-JQ-OUTPUT-GUARANTEE): ${error.message}` });
}

// Validate a --fields spec's SYNTAX only, independent of any data: split into
// names, reject an empty/malformed list (empty spec, empty entry like
// `a,,b`), and reject any name outside the top-level-scalar name grammar.
// Throws JqFilterError on malformed syntax. Data-dependent failures (unknown
// field, non-scalar value, embedded tab/newline) need real data and are NOT
// checked here — they stay in renderFieldsTsv below. This is the one source
// of truth for --fields syntax both renderFieldsTsv (real render) and
// preflightFieldsSpec (parse-time pre-validation) build on, so the two can
// never drift apart. Returns the parsed field names on success.
function assertFieldsSpecSyntax(fieldsSpec: string) {
  const names = fieldsSpec.split(",").map((s) => s.trim());
  if (names.length === 0 || names.some((n) => n === "")) {
    throw new JqFilterError("requires a comma-separated list of field names");
  }
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new JqFilterError(`unsupported field name (top-level scalar fields only): ${name}`);
    }
  }
  return names;
}

// --fields: the sanctioned multi-field read. Returns the named TOP-LEVEL scalar
// fields as one tab-separated line, in the requested order, so a caller can run
// `IFS=$'\t' read -r A B C < <(cmd --fields a,b,c)` — no inline interpreter and
// no jq object-projection (both banned), so one intended read is one CLI call.
// Fails closed (JqFilterError) on an unknown field, a non-scalar (object/array)
// field, a value whose text would break the single-line TSV (embedded
// tab/newline), or an empty/malformed field list — matching the jq-subset
// fail-closed posture. Top-level scalar fields only (Non-goals: no nested access).
function renderFieldsTsv(result: unknown, fieldsSpec: string) {
  const names = assertFieldsSpecSyntax(fieldsSpec);
  const cells: string[] = [];
  for (const name of names) {
    // An own key holding undefined (an absent optional such as `recovery`) is no field either.
    if (!isObject(result) || !Object.prototype.hasOwnProperty.call(result, name) || result[name] === undefined) {
      throw new JqFilterError(`unknown field: ${name}`);
    }
    const value = result[name];
    if (value !== null && typeof value === "object") {
      throw new JqFilterError(`non-scalar field (object/array not supported): ${name}`);
    }
    const cell = value === null ? "" : String(value);
    if (cell.includes("\t") || cell.includes("\n")) {
      throw new JqFilterError(`field value breaks tab-separated output (embedded tab/newline): ${name}`);
    }
    cells.push(cell);
  }
  return cells.join("\t");
}

// Standard option block to merge into a parseArgs `options` map so every script
// exposes the same flags.
export const JQ_OUTPUT_PARSE_OPTIONS: {
  jq: { type: "string" };
  silent: { type: "boolean"; short: string };
  fields: { type: "string" };
} = {
  jq: { type: "string" },
  silent: { type: "boolean", short: "s" },
  fields: { type: "string" },
};

// The error envelope line a script's USAGE documents; it mirrors formatCliError's keys (`hint` appears when the error carries usage, `recovery` when it carries a recovery command).
export const JQ_OUTPUT_ERROR_ENVELOPE = '{ "ok": false, "error": "...", "recovery"?: "...", "hint"?: "..." }';

// Shared USAGE fragment so every script documents the flags identically.
export const JQ_OUTPUT_USAGE = `Output filtering:
  --jq <filter>             Apply a jq-subset filter to the result and print it
                            (field access, .[]/.[N], pipes, select(...), ==,!=,<,<=,>,>=, length, keys).
                            Invalid filter fails closed (stderr + exit 2).
  --silent, -s              Suppress stdout; map result to exit code only
                            (0 = pass/truthy, 1 = fail/falsy). Composes with --jq as a predicate.
  --fields <a,b,c>          Print the named top-level scalar fields as one
                            tab-separated line in the requested order, directly
                            shell-consumable. Use \`cut -f<n>\` when a field may
                            be null/empty: it handles an empty/leading cell
                            correctly. \`IFS=$'\\t' read -r A B C\` is safe only
                            when every cell is known non-empty (empty/leading
                            tabs are IFS whitespace and get collapsed, so a
                            null cell misbinds the rest).
                            Unknown/non-scalar field, or combining with
                            --jq/--silent, fails closed (stderr + exit 2).`;

// Shared token-matcher for scripts that hand-roll a `parseArgs({ tokens: true })`
// loop (rather than reading `values.jq`/`values.silent` off a strict parse).
// Call once per `option` token: `if (matchJqOutputToken(token, options)) continue;`.
// `requireValue` extracts the `--jq <value>` argument; pass the script's own
// value-extraction function (e.g. `(t) => requireTokenValue(t, parseError)`) to
// preserve its existing error semantics. Defaults to the raw token value.
export function matchJqOutputToken<T extends { name: string; value?: string }>(
  token: T,
  options: OutputOptions,
  requireValue: (token: T) => string | undefined = (t) => t.value,
) {
  if (token.name === "jq") {
    options.jq = requireValue(token);
    return true;
  }
  if (token.name === "silent") {
    options.silent = true;
    return true;
  }
  if (token.name === "fields") {
    options.fields = requireValue(token);
    return true;
  }
  return false;
}

// Apply --jq / --silent to a result object and emit. Returns the exit code the
// CLI should use (0 success / truthy, 1 falsy or non-ok, 2 invalid filter).
// Without jq/silent the result is printed verbatim as JSON (unchanged shape).
//
//   ok: success of the underlying result (defaults to result.ok !== false).
export function emitResult(
  result: unknown,
  {
    jq = undefined,
    silent = false,
    fields = undefined,
    jqRoot = undefined,
    strictPaths = false,
    stdout = process.stdout,
    stderr = process.stderr,
    ok = !(isObject(result) && result.ok === false),
    out = undefined,
  }: {
    jq?: string;
    silent?: boolean;
    fields?: string;
    jqRoot?: unknown;
    strictPaths?: boolean;
    stdout?: Sink;
    stderr?: Sink;
    ok?: boolean;
    out?: string;
  } = {},
) {
  // `out` saves the full result JSON before any --jq/--silent handling, so a lane
  // that cannot redirect stdout still hands the file to the next stage. A write
  // error throws before anything reaches stdout.
  if (out !== undefined) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result)}\n`);
  }
  if (fields !== undefined) {
    // --fields is a standalone read mode. Combining it with --jq or --silent has
    // no coherent meaning, so fail closed rather than silently pick a winner.
    if (jq !== undefined || silent) {
      const conflict = jq !== undefined ? "--jq" : "--silent";
      stderr.write(
        `${formatFieldsErrorEnvelope(new JqFilterError(`cannot combine with ${conflict}`))}\n`,
      );
      return 2;
    }
    let line;
    try {
      line = renderFieldsTsv(jqRoot ?? result, fields);
    } catch (error) {
      if (error instanceof JqFilterError) {
        stderr.write(`${formatFieldsErrorEnvelope(error)}\n`);
        return 2;
      }
      throw error;
    }
    stdout.write(`${line}\n`);
    return ok ? 0 : 1;
  }
  if (jq !== undefined) {
    let stream;
    try {
      stream = evaluateJqFilter(jqRoot ?? result, jq, { strict: strictPaths });
    } catch (error) {
      if (error instanceof JqFilterError) {
        // Fail closed, distinct from a clean "predicate false". Exit 2.
        if (error.missingPath !== undefined) {
          error.message += `; real paths: ${describeOutputPaths(result)}`;
        }
        stderr.write(`${formatJqFilterErrorEnvelope(error)}\n`);
        return 2;
      }
      throw error;
    }
    if (silent) {
      return streamIsTruthy(stream) ? 0 : 1;
    }
    stdout.write(`${renderJqStream(stream)}\n`);
    return ok ? 0 : 1;
  }
  if (silent) {
    return ok ? 0 : 1;
  }
  stdout.write(`${JSON.stringify(result)}\n`);
  return ok ? 0 : 1;
}

// The exit code that emitResult gives for a result, with no output: a command refuses its output selector before it writes state.
export function outputStatus(result: unknown, { jq, silent, fields }: OutputOptions) {
  const sink = { write: () => {} };
  return emitResult(result, { jq, silent, fields, stdout: sink, stderr: sink });
}

// The options every command on runCommandCli has: `--help=<value>` is refused, `--silent=<value>` still means silent.
export const COMMAND_OPTIONS: {
  help: { type: "boolean"; short: string; inline: "refuse" };
  jq: { type: "string" };
  silent: { type: "boolean"; short: string; inline: "ignore" };
  fields: { type: "string" };
} = {
  help: { type: "boolean", short: "h", inline: "refuse" },
  ...JQ_OUTPUT_PARSE_OPTIONS,
  silent: { ...JQ_OUTPUT_PARSE_OPTIONS.silent, inline: "ignore" },
};

// --jq and --fields of a command that accepts a value with one leading dash.
export const ONE_DASH_OUTPUT_OPTIONS: {
  jq: { type: "string"; flagPattern: RegExp };
  fields: { type: "string"; flagPattern: RegExp };
} = {
  jq: { type: "string", flagPattern: /^--/u },
  fields: { type: "string", flagPattern: /^--/u },
};

// The error envelope with the error code, which the queue commands print for a failed operation.
export function formatCodedError(error: unknown) {
  const { message, code } = isObject(error) ? error : {};
  return JSON.stringify({ ok: false, error: message, code: code ?? "UNKNOWN" });
}

// The one shell of a command. It owns help, the output check before the
// operation, the optional load of the trust settings, the output, the error form
// and the exit code. The command keeps its usage text, its parser and its
// operation. The values of the table:
//   usage          printed verbatim on --help; a function picks the text of a subcommand
//   parse          argv -> options; a throw is an argument error, printed by formatCliError
//   operate        (options, { env, ghCommand, run, stderr, stdout, trust?, ...seams }) -> result;
//                  stderr takes progress lines and the error of a failed cleanup after a complete result;
//                  stdout takes the line stream of a long-running command
//   argumentExit   exit code of an argument error (default 1)
//   formatArgumentError  the line of an argument error, for a command with a plain-text form
//   outputToStderr (result) -> true writes the emitted result, or the rendered
//                  text, to stderr
//   loadTrust      (options, context) -> the trust settings, passed on as context.trust
//   formatError    the line of a failed operation (default: { ok: false, error }, without
//                  the usage hint, so a caller does not read it as an argument error)
//   errorExit      (error) -> exit code of a failed operation (default 1)
//   render         (result, options) -> text that replaces the output, or undefined
//   jqRootKey      the object under this key is merged under the envelope, so
//                  `.body` and `.issue.body` read the same value
//   strictPaths    a --jq path that matches no field is an error (default true)
//   exitCode       (result, options, code) -> another exit code of an emitted result
//                  (code is 0 for a rendered text)
//   outFile        (options) -> a path that also gets the full result JSON
//   afterOutput    (context) -> work that runs after the emitted result, for a slow best-effort step
// `run` is threaded through when injected (tests) and otherwise left undefined, so
// each operation's own `runChild` default applies.
export async function runCommandCli<O extends OutputOptions, R, S extends object = object>(
  { usage, parse, operate, argumentExit = 1, formatArgumentError = formatCliError, outputToStderr, loadTrust, formatError, errorExit, render, jqRootKey, strictPaths = true, exitCode, outFile, afterOutput }: CommandShell<O, R, S>,
  argv: string[],
  io?: CommandIo & S,
): Promise<number> {
  const { stdout = process.stdout, stderr = process.stderr, env = process.env, ghCommand = "gh", run, ...seams } = io ?? {};
  let options: O;
  try {
    options = parse(argv);
  } catch (error) {
    stderr.write(`${formatArgumentError(error)}\n`);
    return argumentExit;
  }
  if (options.help) {
    stdout.write(typeof usage === "function" ? usage(options) : usage);
    return 0;
  }
  const refused = preflightFieldsSpec(options.fields, { jq: options.jq, silent: options.silent, stderr }) ?? preflightJqFilter(options.jq, { stderr });
  if (refused !== undefined) return refused;
  let result, text;
  // The rest of `io` holds the seams of the command.
  const context = { env, ghCommand, run, stderr, stdout, ...seams } as CommandContext & S;
  try {
    if (loadTrust) context.trust = await loadTrust(options, context);
    result = await operate(options, context);
    text = render?.(result, options);
  } catch (error) {
    stderr.write(`${formatError ? formatError(error) : JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    return errorExit ? errorExit(error) : 1;
  }
  if (text !== undefined) {
    (outputToStderr?.(result) ? stderr : stdout).write(text);
    return exitCode ? exitCode(result, options, 0) : 0;
  }
  const inner = jqRootKey === undefined || !isObject(result) ? undefined : result[jqRootKey];
  const jqRoot = isObject(inner) && !Array.isArray(inner) ? { ...inner, ...(result as object) } : undefined;
  let code;
  try {
    code = emitResult(result, { jq: options.jq, silent: options.silent, fields: options.fields, jqRoot, strictPaths, stdout: outputToStderr?.(result) ? stderr : stdout, stderr, out: outFile?.(options) });
  } catch (error) {
    // Only the `outFile` write can throw here.
    stderr.write(`${formatError ? formatError(error) : formatCliError(error)}\n`);
    return 1;
  }
  const finalCode = exitCode ? exitCode(result, options, code) : code;
  if (afterOutput) {
    // The exit code holds even when the process ends during the step. The step must not throw: the result is already out.
    process.exitCode = finalCode;
    await afterOutput(context);
  }
  return finalCode;
}
