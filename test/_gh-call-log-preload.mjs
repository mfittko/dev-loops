import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "bun:test";

// Children spawned by tests inherit this env, so no test writes the shared <main checkout>/tmp/gh-calls.jsonl.
const logDir = mkdtempSync(path.join(tmpdir(), "devloops-gh-call-log-"));
process.env.DEVLOOPS_GH_CALL_LOG = path.join(logDir, "gh-calls.jsonl");
// The log dir is removed once the run ends, so a TMPDIR run leaves nothing behind.
afterAll(() => rmSync(logDir, { recursive: true, force: true }));
