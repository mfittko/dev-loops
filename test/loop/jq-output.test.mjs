import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import { formatCliError } from "../../scripts/lib/format-cli-error.mts";
import {
  JQ_OUTPUT_ERROR_ENVELOPE,
  preflightJqFilter,
  preflightFieldsSpec,
  emitResult,
  matchJqOutputToken,
  runCommandCli,
} from "../../scripts/lib/jq-output.mts";
import { JqFilterError, evaluateJqFilter, assertJqFilterSyntax } from "../../scripts/lib/jq-filter.mts";

function sink() {
  let buf = "";
  return { write: (t) => { buf += t; }, get: () => buf };
}

test("runCommandCli: a render failure prints the error line and exits 1", async () => {
  const stdout = sink();
  const stderr = sink();
  const code = await runCommandCli({ usage: "", parse: () => ({ help: false }), operate: () => ({ ok: true }), render: () => { throw new Error("boom"); } }, [], { stdout, stderr });
  assert.equal(code, 1);
  assert.equal(stdout.get(), "");
  assert.deepEqual(JSON.parse(stderr.get()), { ok: false, error: "boom" });
});

const sample = {
  ok: true,
  ciStatus: "success",
  snapshot: { rounds: 3, nested: { deep: "v" } },
  items: [{ n: 1 }, { n: 2 }, { n: 3 }],
  newComments: [{ body: "a" }, { body: "b" }],
};

test("evaluateJqFilter: identity, field, chain, index, iterate, pipe", () => {
  assert.deepEqual(evaluateJqFilter(sample, "."), [sample]);
  assert.deepEqual(evaluateJqFilter(sample, ".ciStatus"), ["success"]);
  assert.deepEqual(evaluateJqFilter(sample, ".snapshot.nested.deep"), ["v"]);
  assert.deepEqual(evaluateJqFilter(sample, ".items[1].n"), [2]);
  // Root index access `.[N]` (and `.[N].field`) against an array value.
  assert.deepEqual(evaluateJqFilter([10, 20, 30], ".[0]"), [10]);
  assert.deepEqual(evaluateJqFilter([{ n: 1 }, { n: 2 }], ".[1].n"), [2]);
  assert.deepEqual(evaluateJqFilter(sample, ".items[]"), sample.items);
  assert.deepEqual(evaluateJqFilter(sample, ".newComments[] | .body"), ["a", "b"]);
  assert.deepEqual(evaluateJqFilter(sample, ".items | length"), [3]);
  assert.deepEqual(evaluateJqFilter(sample, ".snapshot | keys"), [["nested", "rounds"]]);
});

test("evaluateJqFilter: comparison and select", () => {
  assert.deepEqual(evaluateJqFilter(sample, '.ciStatus=="success"'), [true]);
  assert.deepEqual(evaluateJqFilter(sample, '.ciStatus=="failure"'), [false]);
  assert.deepEqual(evaluateJqFilter(sample, ".items[] | select(.n>1) | .n"), [2, 3]);
});

test("evaluateJqFilter: ordered comparison is jq-faithful (no JS coercion)", () => {
  // Numeric STRING vs number literal: jq never coerces; fail closed instead.
  assert.throws(() => evaluateJqFilter({ s: "5" }, "select(.s > 3)"), JqFilterError);
  assert.throws(() => evaluateJqFilter({ s: "5" }, ".s > 3"), JqFilterError);
  // number-number and string-string ordered comparisons still work.
  assert.deepEqual(evaluateJqFilter({ n: 5 }, ".n > 3"), [true]);
  assert.deepEqual(evaluateJqFilter({ n: 2 }, ".n > 3"), [false]);
  assert.deepEqual(evaluateJqFilter({ s: "b" }, '.s > "a"'), [true]);
  assert.deepEqual(evaluateJqFilter(sample, ".items[] | select(.n > 1) | .n"), [2, 3]);
});

test("evaluateJqFilter: missing path equals null (jq-faithful)", () => {
  assert.deepEqual(evaluateJqFilter(sample, ".missing == null"), [true]);
  assert.deepEqual(evaluateJqFilter(sample, ".ciStatus == null"), [false]);
  assert.deepEqual(evaluateJqFilter(sample, ".missing != null"), [false]);
  // Chain over a missing path resolves to null, doesn't crash.
  assert.deepEqual(evaluateJqFilter(sample, ".missing.a.b == null"), [true]);
});

test("evaluateJqFilter: keys, length and .[] leave out a key that holds undefined", () => {
  const refusal = { ok: false, error: "e", recovery: undefined };
  assert.deepEqual(evaluateJqFilter(refusal, "keys"), [["error", "ok"]]);
  assert.deepEqual(evaluateJqFilter(refusal, "length"), [2]);
  assert.deepEqual(evaluateJqFilter(refusal, ".[]"), [false, "e"]);
});

test("evaluateJqFilter: fails closed on unsupported syntax", () => {
  assert.throws(() => evaluateJqFilter(sample, "ciStatus"), JqFilterError);
  assert.throws(() => evaluateJqFilter(sample, ".items | bogusfn"), JqFilterError);
  assert.throws(() => evaluateJqFilter(sample, ""), JqFilterError);
  assert.doesNotThrow(() => evaluateJqFilter(sample, ".")); // identity is valid
});

test("evaluateJqFilter: empty predicate / empty LHS fails closed (not identity)", () => {
  assert.throws(() => evaluateJqFilter(sample, "select()"), JqFilterError);
  assert.throws(() => evaluateJqFilter(sample, '== "x"'), JqFilterError);
  assert.throws(() => evaluateJqFilter(sample, "select( == 1)"), JqFilterError);
});

test("evaluateJqFilter: operators inside quoted RHS literals parse correctly", () => {
  assert.deepEqual(evaluateJqFilter({ title: "a>b" }, '.title=="a>b"'), [true]);
  assert.deepEqual(evaluateJqFilter({ title: "a==b" }, '.title=="a==b"'), [true]);
  assert.deepEqual(evaluateJqFilter({ name: "<svg>" }, '.name=="<svg>"'), [true]);
  assert.deepEqual(evaluateJqFilter({ title: "a>b" }, 'select(.title=="a>b")'), [{ title: "a>b" }]);
});

test("emitResult: no jq/silent prints verbatim JSON, exit follows ok", () => {
  const out = sink();
  assert.equal(emitResult(sample, { stdout: out }), 0);
  assert.deepEqual(JSON.parse(out.get()), sample);
  const out2 = sink();
  assert.equal(emitResult({ ok: false, error: "x" }, { stdout: out2 }), 1);
});

test("emitResult: out writes the full result line in every mode, creating the parent and overwriting", () => {
  const dir = mkdtempSync(join(tmpdir(), "emit-out-"));
  const file = join(dir, "nested", "r.json");
  const modes = [{}, { jq: ".ok" }, { silent: true }, { jq: ".ok", silent: true }];
  for (const mode of modes) {
    const stdout = sink();
    emitResult(sample, { ...mode, stdout, out: file });
    assert.equal(readFileSync(file, "utf8"), `${JSON.stringify(sample)}\n`);
  }
  const failed = { ok: false, error: "x" };
  const stdout = sink();
  emitResult(failed, { stdout, out: file });
  assert.equal(readFileSync(file, "utf8"), stdout.get());
});

test("emitResult: an unwritable out path throws and leaves stdout empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "emit-out-"));
  const blocker = join(dir, "file");
  writeFileSync(blocker, "x");
  const stdout = sink();
  assert.throws(() => emitResult(sample, { stdout, out: join(blocker, "sub", "r.json") }));
  assert.equal(stdout.get(), "");
});

test("emitResult: --jq prints filtered value", () => {
  const out = sink();
  assert.equal(emitResult(sample, { jq: ".ciStatus", stdout: out }), 0);
  assert.equal(out.get().trim(), "success");
});

test("emitResult: --silent pass exits 0 with no stdout", () => {
  const out = sink();
  assert.equal(emitResult(sample, { silent: true, stdout: out }), 0);
  assert.equal(out.get(), "");
});

test("emitResult: --silent fail exits 1 with no stdout", () => {
  const out = sink();
  assert.equal(emitResult({ ok: false }, { silent: true, stdout: out }), 1);
  assert.equal(out.get(), "");
});

test("emitResult: --jq predicate + --silent maps truthy/falsy to exit code silently", () => {
  const out = sink();
  assert.equal(emitResult(sample, { jq: '.ciStatus=="success"', silent: true, stdout: out }), 0);
  assert.equal(out.get(), "");
  const out2 = sink();
  assert.equal(emitResult(sample, { jq: '.ciStatus=="failure"', silent: true, stdout: out2 }), 1);
  assert.equal(out2.get(), "");
});

test("emitResult: --silent multi-value uses last output (jq -e semantics)", () => {
  // [false,true,true] -> jq -e exits 0 on the last value being truthy.
  const out = sink();
  assert.equal(emitResult(sample, { jq: ".items[] | .n>1", silent: true, stdout: out }), 0);
  assert.equal(out.get(), "");
  // [true,false] -> last value false -> exit 1.
  const out2 = sink();
  assert.equal(emitResult({ xs: [{ n: 5 }, { n: 1 }] }, { jq: ".xs[] | .n>1", silent: true, stdout: out2 }), 1);
  // Empty output -> falsy.
  const out3 = sink();
  assert.equal(emitResult({ xs: [] }, { jq: ".xs[]", silent: true, stdout: out3 }), 1);
});

test("emitResult: invalid --jq fails closed (exit 2 + stderr), distinct from predicate-false", () => {
  const out = sink();
  const err = sink();
  assert.equal(emitResult(sample, { jq: "bogus", silent: true, stdout: out, stderr: err }), 2);
  assert.equal(out.get(), "");
  assert.match(err.get(), /--jq/);
});

test("assertJqFilterSyntax: syntactically invalid filters throw JqFilterError (before any data exists)", () => {
  assert.throws(() => assertJqFilterSyntax("ciStatus"), JqFilterError); // no leading '.'
  assert.throws(() => assertJqFilterSyntax(".items | bogusfn"), JqFilterError); // unsupported stage
  assert.throws(() => assertJqFilterSyntax(""), JqFilterError); // empty filter
  assert.throws(() => assertJqFilterSyntax("select()"), JqFilterError); // empty predicate
  assert.throws(() => assertJqFilterSyntax('== "x"'), JqFilterError); // empty LHS
  assert.throws(() => assertJqFilterSyntax("select(.x > bogus)"), JqFilterError); // unparsable operand
  assert.throws(() => assertJqFilterSyntax("{ok,url}"), JqFilterError); // object construction stays unsupported
});

test("assertJqFilterSyntax: syntactically valid filters pass (identical subset to evaluateJqFilter)", () => {
  assert.doesNotThrow(() => assertJqFilterSyntax("."));
  assert.doesNotThrow(() => assertJqFilterSyntax(".ciStatus"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".snapshot.nested.deep"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".items[1].n"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".[0]"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".items[]"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".newComments[] | .body"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".items | length"));
  assert.doesNotThrow(() => assertJqFilterSyntax(".snapshot | keys"));
  assert.doesNotThrow(() => assertJqFilterSyntax('.ciStatus=="success"'));
  assert.doesNotThrow(() => assertJqFilterSyntax(".items[] | select(.n>1) | .n"));
});

test("assertJqFilterSyntax: a data-dependent failure is NOT rejected at parse time (only knowable once data exists)", () => {
  // `length` on a scalar throws at evaluation (see evaluateJqFilter test below)
  // but its syntax alone is valid — assertJqFilterSyntax must not pre-reject it.
  assert.doesNotThrow(() => assertJqFilterSyntax(".foo | length"));
  assert.throws(() => evaluateJqFilter({ foo: 5 }, ".foo | length"), JqFilterError);
  // Order-compare across mismatched runtime types is the same story: valid
  // syntax, data-dependent failure.
  assert.doesNotThrow(() => assertJqFilterSyntax("select(.s > 3)"));
  assert.throws(() => evaluateJqFilter({ s: "5" }, "select(.s > 3)"), JqFilterError);
});

test("preflightJqFilter: undefined jq is a no-op (nothing to validate)", () => {
  const err = sink();
  assert.equal(preflightJqFilter(undefined, { stderr: err }), undefined);
  assert.equal(err.get(), "");
});

test("preflightJqFilter: a valid filter passes through", () => {
  const err = sink();
  assert.equal(preflightJqFilter(".ok", { stderr: err }), undefined);
  assert.equal(err.get(), "");
});

test("preflightJqFilter: an invalid filter writes the same envelope emitResult would and returns 2", () => {
  const err = sink();
  assert.equal(preflightJqFilter("bogus", { stderr: err }), 2);
  const parsed = JSON.parse(err.get().trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /^--jq \(BASE-JQ-OUTPUT-GUARANTEE\):/);

  // emitResult on the identical filter produces byte-identical stderr — proves
  // the two share one formatter, not two grammars that could drift apart.
  const emitErr = sink();
  emitResult({}, { jq: "bogus", stdout: sink(), stderr: emitErr });
  assert.equal(err.get(), emitErr.get());
});

test("matchJqOutputToken: consumes --jq/--silent tokens into options, ignores others", () => {
  // --jq <value>: uses the default value-getter (token.value) and consumes it.
  const a = {};
  assert.equal(matchJqOutputToken({ name: "jq", value: ".ok" }, a), true);
  assert.equal(a.jq, ".ok");
  // --silent (and -s, which parseArgs normalizes to name "silent"): boolean.
  const b = {};
  assert.equal(matchJqOutputToken({ name: "silent", value: undefined }, b), true);
  assert.equal(b.silent, true);
  // A non-jq/silent token is not consumed and leaves options untouched.
  const c = {};
  assert.equal(matchJqOutputToken({ name: "repo", value: "o/n" }, c), false);
  assert.deepEqual(c, {});
  // Custom value-getter (e.g. requireTokenValue) is honored for --jq.
  const d = {};
  assert.equal(matchJqOutputToken({ name: "jq", value: ".x" }, d, (t) => t.value.toUpperCase()), true);
  assert.equal(d.jq, ".X");
  // --fields <value>: same value-getter contract as --jq (the multi-field read).
  const e = {};
  assert.equal(matchJqOutputToken({ name: "fields", value: "a,b,c" }, e), true);
  assert.equal(e.fields, "a,b,c");
  const f = {};
  assert.equal(matchJqOutputToken({ name: "fields", value: "x" }, f, (t) => t.value.toUpperCase()), true);
  assert.equal(f.fields, "X");
});

const fieldsSample = { ok: true, lifecycleState: "pr_ready_no_feedback", gateBoundary: "post_draft", count: 3, note: null, snapshot: { rounds: 3 }, items: [1, 2] };

test("emitResult: --fields prints named top-level scalars as one TSV line in requested order", () => {
  const out = sink();
  assert.equal(emitResult(fieldsSample, { fields: "lifecycleState,gateBoundary,count", stdout: out }), 0);
  assert.equal(out.get(), "pr_ready_no_feedback\tpost_draft\t3\n");
  // Order follows the requested list, not the object's key order.
  const out2 = sink();
  assert.equal(emitResult(fieldsSample, { fields: "count,lifecycleState", stdout: out2 }), 0);
  assert.equal(out2.get(), "3\tpr_ready_no_feedback\n");
});

test("emitResult: --fields renders a null field as an empty cell (still a stable column)", () => {
  const out = sink();
  assert.equal(emitResult(fieldsSample, { fields: "note,count", stdout: out }), 0);
  assert.equal(out.get(), "\t3\n");
});

test("emitResult: --fields on ok:false still prints TSV but returns exit 1", () => {
  const out = sink();
  assert.equal(emitResult({ ok: false, lifecycleState: "blocked" }, { fields: "lifecycleState", stdout: out }), 1);
  assert.equal(out.get(), "blocked\n");
});

test("emitResult: --fields fails closed on an unknown field (exit 2 + stderr envelope)", () => {
  const out = sink();
  const err = sink();
  assert.equal(emitResult(fieldsSample, { fields: "lifecycleState,nope", stdout: out, stderr: err }), 2);
  assert.equal(out.get(), "");
  const parsed = JSON.parse(err.get().trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /^--fields \(BASE-JQ-OUTPUT-GUARANTEE\):/);
  assert.match(parsed.error, /unknown field: nope/);
});

test("emitResult: --fields treats an own property holding undefined as an unknown field", () => {
  const out = sink();
  const err = sink();
  assert.equal(emitResult({ ok: false, error: "e", recovery: undefined }, { fields: "error,recovery", stdout: out, stderr: err }), 2);
  assert.equal(out.get(), "");
  assert.match(JSON.parse(err.get().trim()).error, /unknown field: recovery/);
});

test("emitResult: --fields fails closed on a non-scalar (object/array) field (exit 2)", () => {
  for (const field of ["snapshot", "items"]) {
    const out = sink();
    const err = sink();
    assert.equal(emitResult(fieldsSample, { fields: `lifecycleState,${field}`, stdout: out, stderr: err }), 2);
    assert.equal(out.get(), "");
    assert.match(err.get(), /^\{"ok":false/);
    assert.match(JSON.parse(err.get().trim()).error, /non-scalar/);
  }
});

test("emitResult: --fields fails closed on a value that would break the single-line TSV (embedded tab/newline)", () => {
  for (const bad of ["a\tb", "a\nb"]) {
    const err = sink();
    assert.equal(emitResult({ x: bad }, { fields: "x", stdout: sink(), stderr: err }), 2);
    assert.match(JSON.parse(err.get().trim()).error, /tab\/newline/);
  }
});

test("emitResult: --fields fails closed on an empty or malformed field list (exit 2)", () => {
  for (const spec of ["", "lifecycleState,,gateBoundary", "not a field", ".lifecycleState"]) {
    const err = sink();
    assert.equal(emitResult(fieldsSample, { fields: spec, stdout: sink(), stderr: err }), 2);
    assert.match(JSON.parse(err.get().trim()).error, /^--fields \(BASE-JQ-OUTPUT-GUARANTEE\):/);
  }
});

test("emitResult: --fields refuses to combine with --jq or --silent (no silent winner; exit 2)", () => {
  const errJq = sink();
  assert.equal(emitResult(fieldsSample, { fields: "count", jq: ".count", stdout: sink(), stderr: errJq }), 2);
  assert.match(JSON.parse(errJq.get().trim()).error, /cannot combine with --jq/);
  const errSilent = sink();
  assert.equal(emitResult(fieldsSample, { fields: "count", silent: true, stdout: sink(), stderr: errSilent }), 2);
  assert.match(JSON.parse(errSilent.get().trim()).error, /cannot combine with --silent/);
});

test("emitResult: omitting --fields leaves the verbatim-JSON default output unchanged (no regression)", () => {
  const out = sink();
  assert.equal(emitResult(fieldsSample, { stdout: out }), 0);
  assert.deepEqual(JSON.parse(out.get()), fieldsSample);
});

test("preflightFieldsSpec: undefined fields is a no-op (nothing to validate)", () => {
  const err = sink();
  assert.equal(preflightFieldsSpec(undefined, { stderr: err }), undefined);
  assert.equal(err.get(), "");
});

test("preflightFieldsSpec: a valid spec passes through with no stderr", () => {
  const err = sink();
  assert.equal(preflightFieldsSpec("a,b,c", { stderr: err }), undefined);
  assert.equal(err.get(), "");
});

test("preflightFieldsSpec: --fields+--jq and --fields+--silent each fail closed (exit 2)", () => {
  const errJq = sink();
  assert.equal(preflightFieldsSpec("a,b", { jq: ".a", stderr: errJq }), 2);
  const parsedJq = JSON.parse(errJq.get().trim());
  assert.equal(parsedJq.ok, false);
  assert.match(parsedJq.error, /^--fields \(BASE-JQ-OUTPUT-GUARANTEE\):/);
  assert.match(parsedJq.error, /cannot combine with --jq/);

  const errSilent = sink();
  assert.equal(preflightFieldsSpec("a,b", { silent: true, stderr: errSilent }), 2);
  assert.match(JSON.parse(errSilent.get().trim()).error, /cannot combine with --silent/);
});

test("preflightFieldsSpec: a malformed/empty field list fails closed (exit 2)", () => {
  for (const spec of ["", "a,,b", "not a field"]) {
    const err = sink();
    assert.equal(preflightFieldsSpec(spec, { stderr: err }), 2);
    assert.match(JSON.parse(err.get().trim()).error, /^--fields \(BASE-JQ-OUTPUT-GUARANTEE\):/);
  }
});

test("preflightFieldsSpec: the preflight envelope is byte-identical to emitResult's own --fields branch for the same malformed input", () => {
  const preErr = sink();
  assert.equal(preflightFieldsSpec("a,,b", { stderr: preErr }), 2);

  const emitErr = sink();
  emitResult({}, { fields: "a,,b", stdout: sink(), stderr: emitErr });
  assert.equal(preErr.get(), emitErr.get());

  // Same proof for the --jq-conflict branch.
  const preConflictErr = sink();
  assert.equal(preflightFieldsSpec("a,b", { jq: ".a", stderr: preConflictErr }), 2);
  const emitConflictErr = sink();
  emitResult(fieldsSample, { fields: "a,b", jq: ".a", stdout: sink(), stderr: emitConflictErr });
  assert.equal(preConflictErr.get(), emitConflictErr.get());
});

test("emitResult: --fields TSV output is cut(1)-consumable even with a null/empty leading cell", () => {
  const out = sink();
  assert.equal(emitResult(fieldsSample, { fields: "note,count", stdout: out }), 0);
  const line = out.get().replace(/\n$/, "");
  // Real `cut`, not a hand-rolled split: proves the documented empty-safe
  // consumer actually works against emitResult's real TSV bytes.
  assert.equal(execFileSync("cut", ["-f1"], { input: `${line}\n` }).toString(), "\n");
  assert.equal(execFileSync("cut", ["-f2"], { input: `${line}\n` }).toString(), "3\n");
});

test("evaluateJqFilter: null sorts below numbers in order comparisons", () => {
  const rows = [{ f: null }, { f: 20 }];
  assert.deepEqual(evaluateJqFilter(rows, ".[] | select(.f > 10)"), [{ f: 20 }]);
  assert.deepEqual(evaluateJqFilter(rows, ".[] | select(.f < 10)"), [{ f: null }]);
  assert.deepEqual(evaluateJqFilter(rows, ".[] | select(.f <= 10)"), [{ f: null }]);
  assert.deepEqual(evaluateJqFilter(rows, ".[] | select(.f >= 10)"), [{ f: 20 }]);
  assert.deepEqual(evaluateJqFilter(rows, ".[] | select(.f > null)"), [{ f: 20 }]);
});

test("strict: a typo in a select/comparison predicate path is a missing-path error, a present null is a value", () => {
  const data = { a: null, b: 1 };
  assert.throws(() => evaluateJqFilter(data, "select(.typo == 1)", { strict: true }), /matches no field/);
  assert.throws(() => evaluateJqFilter(data, "select(.typo)", { strict: true }), /matches no field/);
  assert.throws(() => evaluateJqFilter(data, ".typo == 1", { strict: true }), /matches no field/);
  assert.deepEqual(evaluateJqFilter(data, ".a == null", { strict: true }), [true]);
  assert.deepEqual(evaluateJqFilter(data, "select(.a == null)", { strict: true }), [data]);
  assert.deepEqual(evaluateJqFilter(data, ".typo == 1"), [false]);
  // a path through a present null is not a missing path (view-pr --jq .pr.mergeCommit.oid)
  assert.deepEqual(evaluateJqFilter({ a: null }, ".a.b", { strict: true }), evaluateJqFilter({ a: null }, ".a.b"));
});

test("strict: the path[] iteration branch reports a missing base path", () => {
  assert.throws(() => evaluateJqFilter({ a: [] }, ".typo[]", { strict: true }), /matches no field/);
  assert.deepEqual(evaluateJqFilter({ a: [] }, ".a[]", { strict: true }), []);
});

test("strict: inherited properties such as .constructor are not fields", () => {
  assert.throws(() => evaluateJqFilter({ a: 1 }, ".constructor", { strict: true }), /matches no field/);
});

test("strict: a value an earlier pipe stage did not find is not evidence that a later path exists", () => {
  const data = { items: [{ a: { body: "text" } }, {}] };
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | .typo", { strict: true }), /matches no field/);
  assert.deepEqual(evaluateJqFilter({ items: [{ a: { body: "text" } }] }, ".items[] | .a | .body", { strict: true }), ["text"]);
  // A null intermediate and an out-of-range index stay present through pipes, like the dotted form.
  assert.deepEqual(evaluateJqFilter({ a: null }, ".a | .b | .c", { strict: true }), [undefined]);
  assert.deepEqual(evaluateJqFilter({ items: [] }, ".items[5] | .a", { strict: true }), [undefined]);
});

test("strict: a value an earlier pipe stage did not find behaves as null in later predicates", () => {
  const data = { items: [{ a: 1 }, {}] };
  const opts = { strict: true };
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | select(. != null)", opts), [1]);
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | . == null", opts), [false, true]);
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | select(.)", opts), [1]);
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | . > 0", opts), [true, false]);
});

test("strict: a typo predicate path after a partial pipe miss is a missing-path error", () => {
  const data = { items: [{ a: { body: "text" } }, {}] };
  const opts = { strict: true };
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | .typo == null", opts), /matches no field/);
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | select(.typo == null)", opts), /matches no field/);
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | select(.typo)", opts), /matches no field/);
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | select(.body == \"text\")", opts), [{ body: "text" }]);
});

test("strict: a missing value that passes select stays missing for later path stages", () => {
  const data = { items: [{ a: { body: "t" } }, {}] };
  const opts = { strict: true };
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | select(. == null) | .typo", opts), /matches no field/);
  assert.throws(() => evaluateJqFilter(data, ".items[] | .a | select(. == null) | .body", opts), /matches no field/);
  assert.deepEqual(evaluateJqFilter(data, ".items[] | .a | select(. != null) | .body", opts), ["t"]);
});

test("JQ_OUTPUT_ERROR_ENVELOPE names the keys of a real formatCliError result", () => {
  const withRecovery = Object.assign(new Error("boom"), { recovery: "run x" });
  const real = Object.keys(JSON.parse(formatCliError(withRecovery, { usage: "Usage: x" })));
  const documented = [...JQ_OUTPUT_ERROR_ENVELOPE.matchAll(/"(\w+)"\??:/g)].map((m) => m[1]);
  assert.deepEqual(documented, real);
});
