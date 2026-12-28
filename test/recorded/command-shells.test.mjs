// The record of the command shells (issue 4622). The slice that empties the runner's exception list deletes it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

import { callsOf, EXCEPTIONS, RECORD_PATH, requiredOptions } from "../tools/record-command-shells.mjs";

const text = readFileSync(path.resolve(import.meta.dirname, "../..", RECORD_PATH), "utf8");

test("the record holds --help and a wrong option of each command, no excepted command and no local path", () => {
  const { commands, exceptions } = JSON.parse(text);
  assert.deepEqual(exceptions, EXCEPTIONS);
  for (const [command, calls] of Object.entries(commands)) {
    assert.ok(calls["--help"] && calls["--no-such-option"], command);
    assert.ok(!Object.hasOwn(exceptions, command), command);
  }
  assert.doesNotMatch(text, /\/Users\/[A-Z]|\/home\/runner|\/private\/var|\/var\/folders/u);
});

test("an option outside brackets in the first synopsis form is required", () => {
  const help = "Usage: x.mjs --repo <owner/name> (--pr <n> | --issue <n>) --apply [--note <text> [--all]]\n       x.mjs --reopen\nOptions:";
  assert.deepEqual(requiredOptions(help), { repo: "<owner/name>", pr: "<n>", apply: null });
  assert.deepEqual(requiredOptions("Usage:\n  x.mjs\n    --repo <owner/name>\n\n--other <x>"), { repo: "<owner/name>" });
});

test("a command without a required option gets no =false call", () => {
  const options = [["repo", "string"], ["dry-run", "boolean"]];
  assert.deepEqual(callsOf("Usage: x.mjs [--repo <r>] [--dry-run]", options), [["--help"], ["--no-such-option"], ["--repo"]]);
  assert.deepEqual(callsOf("Usage: x.mjs --repo <owner/name> --pr <n> [--dry-run]", options).slice(3), [["--dry-run=false"], ["--pr", "1"], ["--repo", "o/r"]]);
});
