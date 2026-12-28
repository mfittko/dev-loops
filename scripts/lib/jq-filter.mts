// The filter language of --jq (a jq subset). scripts/lib/jq-output.mts applies it to a command result.
// node:-pure: this file is on the release-script import closure (see jq-output.mts).

export class JqFilterError extends Error {
  isJqFilterError = true;
  /** The path of a strict filter that matches no field. */
  missingPath?: string;

  constructor(message: string) {
    super(message);
    this.name = "JqFilterError";
  }
}

type PathStep = { field?: string; index?: number };
type Predicate =
  | { kind: "bare"; path: string }
  | { kind: "compare"; leftRaw: string; op: string; literal: string | number | boolean | null };

// A JSON object or array; its values are read by key.
const isObject = (value: unknown): value is Record<string | number, unknown> => value !== null && typeof value === "object";

// A jq "stream" is an array of values (jq filters are many-valued). We thread an
// array through each pipe stage. Identity is [value].

function parseLiteral(token: string): { ok: false } | { ok: true; value: string | number | boolean | null } {
  const trimmed = token.trim();
  if (trimmed === "true") return { ok: true, value: true };
  if (trimmed === "false") return { ok: true, value: false };
  if (trimmed === "null") return { ok: true, value: null };
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return { ok: true, value: Number(trimmed) };
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return { ok: true, value: trimmed.slice(1, -1) };
  }
  return { ok: false };
}

// Parse a path expression like `.`, `.a.b`, `.a[0].b`, `.[2]` into a step
// list. Pure syntax: never touches data. Throws JqFilterError on malformed
// path syntax. This is the syntactic core both resolvePath (real evaluation)
// and assertJqFilterSyntax (parse-time pre-validation, no data) build on, so
// the two never drift apart.
function parsePathSteps(path: string): PathStep[] {
  const trimmed = path.trim();
  if (trimmed === "") {
    // An empty path is never valid jq (no empty filter). Fail closed so
    // malformed predicates like `select()` or `==5` don't pass as identity.
    throw new JqFilterError("Empty path expression");
  }
  if (trimmed === ".") return [];
  if (!trimmed.startsWith(".")) {
    throw new JqFilterError(`Unsupported path (must start with '.'): ${path}`);
  }
  // Tokenize into .field and [index] steps.
  const stepRe = /\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g;
  // Root index access (`.[N]`) starts with a leading '.' that is not part of any
  // step token; consume it so the first `[N]` match aligns at the cursor.
  let lastIndex = trimmed.startsWith(".[") ? 1 : 0;
  stepRe.lastIndex = lastIndex;
  const steps: PathStep[] = [];
  let match;
  let consumedAny = false;
  while ((match = stepRe.exec(trimmed)) !== null) {
    if (match.index !== lastIndex) {
      throw new JqFilterError(`Unsupported path syntax near: ${trimmed.slice(lastIndex)}`);
    }
    lastIndex = stepRe.lastIndex;
    consumedAny = true;
    if (match[1] !== undefined) {
      steps.push({ field: match[1] });
    } else {
      steps.push({ index: Number(match[2]) });
    }
  }
  if (!consumedAny || lastIndex !== trimmed.length) {
    throw new JqFilterError(`Unsupported path syntax: ${path}`);
  }
  return steps;
}

// Resolve a single-value path expression against real data. Returns undefined
// for a missing path (jq yields null; we map missing->undefined then callers
// coerce). Throws JqFilterError on malformed path syntax (via parsePathSteps).
function resolvePath(value: unknown, path: string): unknown {
  const steps = parsePathSteps(path);
  let cursor = value;
  for (const step of steps) {
    if (cursor === undefined || cursor === null) {
      cursor = undefined;
      continue;
    }
    if (step.field !== undefined) {
      cursor = isObject(cursor) && !Array.isArray(cursor) ? cursor[step.field] : undefined;
    } else {
      cursor = Array.isArray(cursor) ? cursor[step.index!] : undefined;
    }
  }
  return cursor;
}

// Parse a select(...)/top-level predicate's syntax without touching data:
// a bare path (truthy test) or `<path> <op> <literal>`. Pure syntax; throws
// JqFilterError for malformed path/operand syntax. Data-dependent checks
// (order-comparing mismatched runtime types) happen later in evaluatePredicate,
// once real data is available.
function parsePredicateSyntax(predicate: string): Predicate {
  const cmpRe = /^(.*?)(==|!=|<=|>=|<|>)(.*)$/;
  const m = predicate.match(cmpRe);
  if (!m) {
    // Bare path => truthy test.
    parsePathSteps(predicate);
    return { kind: "bare", path: predicate };
  }
  const [, leftRaw, op, rightRaw] = m;
  parsePathSteps(leftRaw);
  const lit = parseLiteral(rightRaw);
  if (!lit.ok) {
    throw new JqFilterError(`Unsupported predicate operand: ${rightRaw.trim()}`);
  }
  return { kind: "compare", leftRaw, op, literal: lit.value };
}

function evaluatePredicate(value: unknown, predicate: string): boolean {
  const parsed = parsePredicateSyntax(predicate);
  if (parsed.kind === "bare") {
    const resolved = resolvePath(value, parsed.path);
    return resolved !== undefined && resolved !== null && resolved !== false;
  }
  // jq maps a missing path to null; resolvePath yields undefined -> normalize.
  const resolvedLeft = resolvePath(value, parsed.leftRaw);
  const left = resolvedLeft === undefined ? null : resolvedLeft;
  const right = parsed.literal;
  switch (parsed.op) {
    case "==":
      return left === right;
    case "!=":
      return left !== right;
    case "<":
    case "<=":
    case ">":
    case ">=": {
      // jq never coerces across types (number < string always); JS would. Fail
      // closed when operand types differ so numeric-string fields don't misfire.
      // jq sorts null below every other value (documented: select(.x > 10) on a null x is false).
      if (left === null && right !== null) return parsed.op === "<" || parsed.op === "<=";
      if (right === null && left !== null) return parsed.op === ">" || parsed.op === ">=";
      if (typeof left !== typeof right) {
        throw new JqFilterError(`Cannot order-compare ${typeof left} and ${typeof right}`);
      }
      // Both sides have one type here, or both are null.
      if (parsed.op === "<") return left! < right!;
      if (parsed.op === "<=") return left! <= right!;
      if (parsed.op === ">") return left! > right!;
      return left! >= right!;
    }
    default:
      throw new JqFilterError(`Unsupported operator: ${parsed.op}`);
  }
}

// Strict mode (read wrappers): a field path that no stream value carries is an
// error, never a silent null a caller could write back. A null intermediate and
// an out-of-range index are legitimate nulls and stay present.
const MISSING = Symbol("missing");

function hasPath(value: unknown, path: string): boolean {
  // MISSING is a path an earlier strict pipe stage did not find; only the identity path counts as present.
  if (value === MISSING) return parsePathSteps(path).length === 0;
  let cursor = value;
  for (const step of parsePathSteps(path)) {
    if (cursor === undefined || cursor === null) return true;
    if (step.field !== undefined) {
      if (!isObject(cursor) || Array.isArray(cursor) || !Object.hasOwn(cursor, step.field)) return false;
      cursor = cursor[step.field];
    } else {
      if (!Array.isArray(cursor)) return false;
      cursor = cursor[step.index!];
    }
  }
  return true;
}

function assertPathPresent(stream: unknown[], path: string) {
  if (stream.length === 0 || stream.some((v) => hasPath(v, path))) return;
  const error = new JqFilterError(`path ${path.trim()} matches no field in the output`);
  error.missingPath = path.trim();
  throw error;
}

// A typo in a predicate path must not read as "false" (exit 1 under --silent).
function assertPredicatePath(stream: unknown[], predicate: string) {
  const parsed = parsePredicateSyntax(predicate);
  assertPathPresent(stream, parsed.kind === "bare" ? parsed.path : parsed.leftRaw);
}

// Apply one pipe stage to a stream (array of values), returning a new stream.
function applyStage(raw: unknown[], rawStage: string, strict = false): unknown[] {
  // MISSING only matters to the two strict presence stages below, which read raw.
  const stream = raw.map((v) => (v === MISSING ? undefined : v));
  const stage = rawStage.trim();
  if (stage === "") {
    throw new JqFilterError("Empty filter stage");
  }
  if (stage === "length") {
    return stream.map((v) => {
      if (Array.isArray(v) || typeof v === "string") return v.length;
      // An own key holding undefined is absent from the printed JSON, so it is not counted or listed.
      if (isObject(v)) return Object.keys(v).filter((k) => v[k] !== undefined).length;
      throw new JqFilterError("length: input must be array, string, or object");
    });
  }
  if (stage === "keys") {
    return stream.map((v) => {
      if (Array.isArray(v)) return v.map((_, i) => i);
      if (isObject(v)) return Object.keys(v).filter((k) => v[k] !== undefined).sort();
      throw new JqFilterError("keys: input must be array or object");
    });
  }
  const selectMatch = stage.match(/^select\((.*)\)$/);
  if (selectMatch) {
    if (strict) assertPredicatePath(raw, selectMatch[1]);
    // Keep the raw entry so a MISSING that passes the predicate stays MISSING downstream.
    return raw.filter((_, i) => evaluatePredicate(stream[i], selectMatch[1]));
  }
  // Top-level comparison expression yields a boolean per input (e.g. .x=="y").
  if (/(==|!=|<=|>=|<|>)/.test(stage)) {
    if (strict) assertPredicatePath(raw, stage);
    return stream.map((v) => evaluatePredicate(v, stage));
  }
  // Iteration: a path ending in [] (incl. bare .[]).
  if (stage === ".[]") {
    return stream.flatMap((v) => iterate(v));
  }
  if (stage.endsWith("[]")) {
    const base = stage.slice(0, -2);
    if (strict) assertPathPresent(raw, base);
    return raw.flatMap((v) => iterate(resolvePath(v, base)));
  }
  // Plain path access (single value per input).
  if (strict) assertPathPresent(raw, stage);
  return raw.map((v) => (strict && !hasPath(v, stage) ? MISSING : resolvePath(v, stage)));
}

// Validate one pipe stage's syntax without touching data. Mirrors the
// branching in applyStage exactly (same order, same subset) so the two never
// drift apart; type/data-dependent failures (length on a non-collection,
// iterating a scalar, order-comparing mismatched runtime types) are NOT
// checked here — those can only be known once real data is present, so they
// still surface at evaluation/emit time.
function validateStageSyntax(stage: string) {
  const trimmed = stage.trim();
  if (trimmed === "") {
    throw new JqFilterError("Empty filter stage");
  }
  if (trimmed === "length" || trimmed === "keys") return;
  const selectMatch = trimmed.match(/^select\((.*)\)$/);
  if (selectMatch) {
    parsePredicateSyntax(selectMatch[1]);
    return;
  }
  if (/(==|!=|<=|>=|<|>)/.test(trimmed)) {
    parsePredicateSyntax(trimmed);
    return;
  }
  if (trimmed === ".[]") return;
  if (trimmed.endsWith("[]")) {
    parsePathSteps(trimmed.slice(0, -2));
    return;
  }
  parsePathSteps(trimmed);
}

function iterate(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObject(v)) return Object.values(v).filter((x) => x !== undefined);
  throw new JqFilterError("Cannot iterate (.[]) over a non-array/object value");
}

// Split on top-level pipes, ignoring | inside quotes or parentheses.
function splitPipes(filter: string) {
  const parts: string[] = [];
  let depth = 0;
  let quote = null;
  let current = "";
  for (const ch of filter) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "|" && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

// Evaluate a jq-subset filter against a value. Returns the jq "stream" (array of
// result values). Throws JqFilterError on unsupported syntax.
export function evaluateJqFilter(value: unknown, filter: string, { strict = false } = {}): unknown[] {
  if (typeof filter !== "string" || filter.trim() === "") {
    throw new JqFilterError("Empty --jq filter");
  }
  let stream = [value];
  for (const stage of splitPipes(filter)) {
    stream = applyStage(stream, stage, strict);
  }
  return stream.map((v) => (v === MISSING ? null : v));
}

// Validate a --jq filter's SYNTAX only, independent of any data. Throws
// JqFilterError for anything outside the supported subset (same grammar
// evaluateJqFilter enforces, via the same parsePathSteps/parsePredicateSyntax
// helpers — one source of truth, so this can't silently drift from the real
// evaluator). Returns normally for a syntactically valid filter, even one
// that may still fail at evaluation time against a particular data shape
// (e.g. `length` applied to a scalar) — those are data-dependent and stay at
// emit time, never here.
export function assertJqFilterSyntax(filter: string) {
  if (typeof filter !== "string" || filter.trim() === "") {
    throw new JqFilterError("Empty --jq filter");
  }
  for (const stage of splitPipes(filter)) {
    validateStageSyntax(stage);
  }
}
