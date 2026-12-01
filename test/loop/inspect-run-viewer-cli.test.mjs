import assert from "node:assert/strict";
import { test } from "bun:test";
import { parseInspectRunViewerCliArgs, USAGE } from "../../scripts/loop/inspect-run-viewer/cli.mjs";

test("inspect-run-viewer --help prints no empty line, no stray pass-through line and no lone parenthesis", () => {
  assert.equal(parseInspectRunViewerCliArgs(["--help"]).help, true);
  const optionalBlock = USAGE.slice(USAGE.indexOf("Optional:"));
  assert.ok(!optionalBlock.split("\n").some((line) => line.trim() === ""), "no empty line inside the options block");
  assert.ok(!USAGE.split("\n").some((line) => line.trim() === ")"), "no lone parenthesis");
  assert.ok(!USAGE.split("\n").some((line) => line.trim().startsWith("(pass-through")), "no stray pass-through line");
  assert.match(USAGE, /--copilot-input <path>\s+Pass-through to inspect-run\n\s+--reviewer-input <path>\s+Pass-through to inspect-run$/);
});

test("inspect-run-viewer rejects --pr as an unknown argument", () => {
  assert.throws(() => parseInspectRunViewerCliArgs(["--pr", "55"]), /Unknown argument: --pr/);
});
