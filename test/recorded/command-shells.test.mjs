// The record of the command shells (issue 4622). The slice that empties the runner's exception list deletes it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "bun:test";

import { callsOf, CODE_ONLY, dummyValue, EXCEPTIONS, RECORD_PATH, requiredOptions, SUBCOMMANDS } from "../tools/record-command-shells.mjs";

const text = readFileSync(path.resolve(import.meta.dirname, "../..", RECORD_PATH), "utf8");
// A home or temporary path. The help texts name https://github.com/users/.
const LOCAL_PATH = /(?<!github\.com)\/users\/|\/home\/|\/private\/|\/var\/folders/iu;

test("the record holds the help and wrong-option call of each command, the help call of each subcommand, no excepted command and no local path", () => {
  const { commands, exceptions, codeOnly } = JSON.parse(text);
  assert.deepEqual(exceptions, EXCEPTIONS);
  assert.deepEqual(codeOnly, CODE_ONLY);
  assert.ok(Object.keys(commands).length >= 195, "commands");
  for (const [command, calls] of Object.entries(commands)) {
    assert.ok(calls["--help"] && calls["--no-such-option"], command);
    assert.ok(!Object.hasOwn(exceptions, command), command);
    for (const sub of Object.keys(SUBCOMMANDS[command] ?? {})) assert.ok(calls[`${sub} --help`], `${command} ${sub}`);
    for (const [args, { code, stdout, stderr }] of Object.entries(calls)) {
      assert.equal(typeof code, "number", `${command} ${args}`);
      if (!Object.hasOwn(codeOnly, command)) assert.ok(typeof stdout === "string" && typeof stderr === "string", `${command} ${args}`);
    }
  }
  // The commands that also run without a subcommand keep their options there.
  assert.ok(commands["scripts/loop/spec-context.mjs"]["--content-file"]);
  assert.ok(commands["scripts/projects/reorder-queue-item.mjs"]["--item"]);
  assert.match("at /Users/alice/x.mjs", LOCAL_PATH);
  assert.doesNotMatch(text, LOCAL_PATH);
});

test("an option outside brackets in the first synopsis form is required", () => {
  const help = "Usage: x.mjs --repo <owner/name> (--pr <n> | --issue <n>) --apply [--note <text> [--all]]\n       x.mjs --reopen\nOptions:";
  assert.deepEqual(requiredOptions(help), { repo: "<owner/name>", pr: "<n>", apply: null });
  assert.deepEqual(requiredOptions("Usage:\n  x.mjs\n    --repo <owner/name>\n\n--other <x>"), { repo: "<owner/name>" });
  // Nested groups.
  const nested = "Usage: x.mjs --pr <number> (((--message <text> | stdin) --disposition <fixed|deferred>) | --message-map <path>) [--resolve]";
  assert.deepEqual(requiredOptions(nested), { pr: "<number>", message: "<text>", disposition: "<fixed|deferred>" });
});

test("prose after or inside a synopsis names no required option", () => {
  const sync = `Usage: dev-loops queue sync-status --repo <owner/name> [--item <number>] [--pr <number>]
                                  (--to-column <name> | --logical-column <name>)
       --item wins when both targets are given; --pr is the fallback when
       --item is omitted, empty, or left as a bare flag by a dropped`;
  assert.deepEqual(requiredOptions(sync), { repo: "<owner/name>", "to-column": "<name>" });
  const fixer = "Usage: emit-fixer-work-order.mjs --harness <claude|pi|codex> --phase full (--act-list-file <path> --gate <draft_gate|pre_approval_gate> | --threads-file <path>) [--completion-only] (--completion-only source: --act-list-file, --threads-file or --ci-file)";
  assert.deepEqual(requiredOptions(fixer), { harness: "<claude|pi|codex>", phase: "full", "act-list-file": "<path>", gate: "<draft_gate|pre_approval_gate>" });
});

test("a dummy value passes the shape check of its placeholder", () => {
  const rows = [["head-sha", "<full SHA>", "0".repeat(40)], ["item", "<number|id|board-uri>", "1"], ["gate", "<gate>", "draft_gate"], ["phase", "full", "full"], ["repo", "<owner/name>", "o/r"], ["body", "<text>", "missing-body"], ["from", "<iso>", "2026-01-01T00:00:00Z"], ["reason", "superseded|replaced", "superseded"], ["artifact", "<path>", "/missing-artifact"]];
  for (const [name, placeholder, value] of rows) assert.equal(dummyValue(name, placeholder), value, name);
  const target = "Usage: x.mjs --target <pr|issue> <number> --kind <k>";
  assert.deepEqual(callsOf(target, []).at(-1), ["--target", "pr", "1"]);
});

test("=false is sent only with a required option and one usage form", () => {
  const options = [["repo", "string"], ["dry-run", "boolean"]];
  assert.deepEqual(callsOf("Usage: x.mjs [--repo <r>] [--dry-run]", options), [["--help"], ["--no-such-option"], ["--repo"]]);
  assert.deepEqual(callsOf("Usage: x.mjs --repo <owner/name> --pr <n> [--dry-run]", options).slice(3), [["--dry-run=false"], ["--pr", "1"], ["--repo", "o/r"]]);
  assert.ok(!callsOf("Usage:\n  x.mjs --issue <n>\n  x.mjs --pr <n>", options).some((args) => args.includes("--dry-run=false")));
  // Each usage form gives its own calls without a required option.
  for (const help of ["Usage:\n  x.mjs --issue <n> --apply\n  x.mjs --verify --pr <n>", "Usage: x.mjs --issue <n> --apply\n   or: x.mjs --verify --pr <n>", "Usage: x.mjs --issue <n> --apply\nProse about x.\nVerify (one mode only):\n  x.mjs --verify --pr <n>\n  --pr <n>  the pull request"]) {
    assert.deepEqual(callsOf(help, options).slice(2), [["--repo"], ["--apply"], ["--issue", "1"], ["--pr", "1"], ["--verify"]], help);
  }
});
