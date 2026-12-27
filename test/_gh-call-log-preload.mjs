import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll } from "bun:test";

import { removeGhBridge } from "./_github-fake.mjs";

// A bridge of `useGhBridge` or `installGhBridge` ends with its test. Its own hook, so the check below still runs.
afterEach(removeGhBridge);

// Children spawned by tests inherit this env, so no test writes the shared <main checkout>/tmp/gh-calls.jsonl.
const logDir = mkdtempSync(path.join(tmpdir(), "devloops-gh-call-log-"));
process.env.DEVLOOPS_GH_CALL_LOG = path.join(logDir, "gh-calls.jsonl");
process.env.PATH = `${logDir}${path.delimiter}${process.env.PATH}`;
const deniedPath = path.join(logDir, "denied-gh-calls.txt");

// Default-deny gh for a test that installs no stub. The afterAll below also runs after each file of a worker, so every file writes it again.
beforeAll(() => {
  mkdirSync(logDir, { recursive: true });
  writeFileSync(path.join(logDir, "gh"), `#!/bin/sh\necho "gh $*" >> '${deniedPath}'\necho "unregistered gh call: gh $*" >&2\nexit 97\n`, { mode: 0o755 });
});
afterEach(() => {
  if (!existsSync(deniedPath)) return;
  const denied = readFileSync(deniedPath, "utf8").trim();
  rmSync(deniedPath);
  throw new Error(`This test called gh without a stub (use writeGhStub or makeGhMock from test/_helpers.mjs):\n${denied}`);
});
// The log dir is removed once the run ends, so a TMPDIR run leaves nothing behind.
afterAll(() => rmSync(logDir, { recursive: true, force: true }));
