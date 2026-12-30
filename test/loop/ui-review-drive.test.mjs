import assert from "node:assert/strict";
import { afterAll as after, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DRIVE_CAPS,
  resolveCaps,
  selectFlows,
  classifyFailures,
  driveUiReview,
  driveUiReviewLight,
  isAbortedRequestFailure,
  isErrorResponseStatus,
  PAGE_ERROR_STACK_MAX_CHARS,
} from "@dev-loops/core/loop/ui-review-drive";
import { resolveUiReviewDriveRecipe, DEFAULT_SERVER_LOG_EXCEPTION_PATTERN } from "@dev-loops/core/config/ui-review-recipes";
import {
  parseUiReviewDriveCliArgs,
  attachPageListeners,
  openServerLogTail,
  runCli,
} from "../../scripts/loop/ui-review-drive.mts";
import { authenticate, makeRunStep, toPerStateConsolePayload } from "../../scripts/loop/_ui-review-helpers.mts";
import { PLAYWRIGHT_MISSING_MESSAGE, WEBKIT_MISSING_MESSAGE } from "../../scripts/loop/ui-review-capture.mts";
import { runMain } from "../_helpers.mjs";

// #1456 fix 1: a cookie-consent interstitial can overlay the login form and
// swallow the submit click, so authenticate() must dismiss declared interstitials
// ON the login page (before submit), not only after auth.
test("authenticate: dismisses a declared interstitial on the login page before submitting", async () => {
  const events = [];
  const fakePage = {
    goto: async () => { events.push("goto"); },
    fill: async (sel) => { events.push("fill:" + sel); },
    click: async (sel) => { events.push("click:" + sel); },
    waitForSelector: async () => { events.push("success"); },
    locator: (sel) => ({ first: () => ({
      waitFor: async () => { events.push("interstitial-waitFor:" + sel); },
      click: async () => { events.push("interstitial-click:" + sel); },
    }) }),
  };
  const r = await authenticate({
    page: fakePage,
    login: { loginUrl: "http://x/login", usernameSelector: "#u", usernameValue: "a", passwordSelector: "#p", passwordValue: "b", submitSelector: "#go", successSelector: "#ok" },
    interstitials: [{ selector: "#cookie-accept" }],
  });
  assert.equal(r.ok, true);
  const dismissIdx = events.indexOf("interstitial-click:#cookie-accept");
  const submitIdx = events.indexOf("click:#go");
  assert.ok(dismissIdx >= 0, "interstitial dismissed on the login page");
  assert.ok(dismissIdx < submitIdx, "dismissed BEFORE the submit click (so the overlay can't swallow it)");
});

test("authenticate: no interstitials configured → no dismissal, still authenticates", async () => {
  const clicks = [];
  const fakePage = {
    goto: async () => {}, fill: async () => {}, click: async (s) => clicks.push(s), waitForSelector: async () => {},
    locator: () => { throw new Error("locator must not be called when no interstitials are declared"); },
  };
  const r = await authenticate({ page: fakePage, login: { loginUrl: "http://x", submitSelector: "#go", successSelector: "#ok" } });
  assert.equal(r.ok, true);
  assert.deepEqual(clicks, ["#go"]);
});

// A fake page for the real makeRunStep wiring: the emitter interface
// (attachPageListeners) + the action/capture methods captureNamedUiState calls.
// `click` fires a swallowed 500 DURING the step, so it lands in the slice
// attributed to that state — exercising the production drain/attribute path.
function fakeDrivePage() {
  const handlers = {};
  const page = {
    on: (ev, cb) => ((handlers[ev] ??= []).push(cb), undefined),
    emit: (ev, arg) => (handlers[ev] ?? []).forEach((cb) => cb(arg)),
    goto: async () => {},
    click: async () => page.emit("response", { status: () => 500, url: () => "http://app/save" }),
    screenshot: async () => {},
  };
  return page;
}

const tempFiles = [];
after(() => {
  for (const f of tempFiles) rmSync(f, { recursive: true, force: true });
});
function tempDir() {
  const d = mkdtempSync(path.join(tmpdir(), "ui-drive-"));
  tempFiles.push(d);
  return d;
}

// Runs the drive CLI for `dir` and captures stdout. `seams` are passed through, so a test can leave launchBrowser at its default.
async function driveCli(dir, args, seams = {}) {
  let text = "";
  try {
    await runCli(["--repo-root", dir, "--output-dir", path.join(dir, "out"), ...args], {
      stdout: { write: (s) => { text += s; return true; } }, stderr: { write: () => true }, ...seams,
    });
    return { result: JSON.parse(text), text, exitCode: process.exitCode };
  } finally {
    process.exitCode = 0;
  }
}

const STOP_KEYS = ["ok", "stopped", "stopReason", "steps", "captures", "failures", "caps", "appUrl", "driveSession", "rowManifest", "logs"];

// A fake page exposing Playwright's emitter interface, so attachPageListeners is
// exercised for real without launching a browser.
function fakePage() {
  const handlers = {};
  return {
    on: (ev, cb) => ((handlers[ev] ??= []).push(cb), undefined),
    emit: (ev, arg) => (handlers[ev] ?? []).forEach((cb) => cb(arg)),
  };
}

// ── CLI parsing ────────────────────────────────────────────────────────────

test("parseUiReviewDriveCliArgs: requires --repo-root, --app-url, --output-dir", () => {
  assert.throws(() => parseUiReviewDriveCliArgs(["--app-url", "http://x", "--output-dir", "/o"]), /repo-root/);
  assert.throws(() => parseUiReviewDriveCliArgs(["--repo-root", "/r", "--output-dir", "/o"]), /app-url/);
  assert.throws(() => parseUiReviewDriveCliArgs(["--repo-root", "/r", "--app-url", "http://x"]), /output-dir/);
});

test("parseUiReviewDriveCliArgs: collects repeatable --changed-path", () => {
  const o = parseUiReviewDriveCliArgs([
    "--repo-root", "/r", "--app-url", "http://x", "--output-dir", "/o",
    "--changed-path", "app/a.rb", "--changed-path", "app/b.rb",
  ]);
  assert.deepEqual(o.changedPaths, ["app/a.rb", "app/b.rb"]);
});

test("runCli: --out writes the same JSON the stdout line carries", async () => {
  const dir = tempDir();
  writeFileSync(
    path.join(dir, ".devloops.json"),
    JSON.stringify({ version: 1, uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz" } } }),
  );
  const outFile = path.join(dir, "nested", "drive.json");
  const { text } = await driveCli(dir, ["--app-url", "http://127.0.0.1:4000", "--out", outFile]);

  assert.equal(readFileSync(outFile, "utf8"), text);
});

// ─ The AC test: a swallowed error response is captured by the listener AND log ─

test("swallowed error response: the response listener AND the server-log tail both capture a hidden 500", async () => {
  // Fixture: a page that fires a 500 response the UI swallows (no visible error),
  // and a server that logs the 500 during the drive. Uses the real harness
  // listener + real log tail + real classifier — no browser required.
  const page = fakePage();
  const { getCapturedEvents } = attachPageListeners(page);

  const logPath = path.join(tempDir(), "server.log");
  writeFileSync(logPath, "GET / 200 OK\n"); // pre-existing history the tail must NOT re-report
  const tail = openServerLogTail(logPath); // pins the offset at drive start

  // ── drive happens: the app 500s on save but renders a success toast ──
  page.emit("response", { status: () => 500, url: () => "http://app.test/api/save" });
  appendFileSync(logPath, "ERROR 500 Internal Server Error: NoMethodError in SaveController#create\n");

  const events = getCapturedEvents();
  const serverLogTail = await tail.read();

  // The listener saw the wire status even though the UI hid it.
  assert.deepEqual(events.responses, [{ url: "http://app.test/api/save", status: 500 }]);
  // The tail returned only the delta since drive start (not the 200 history line).
  assert.match(serverLogTail, /NoMethodError/);
  assert.doesNotMatch(serverLogTail, /GET \/ 200/);

  const failures = classifyFailures({
    responses: events.responses,
    requestFailures: events.requestFailures,
    pageErrors: events.pageErrors,
    serverLogTail,
    serverLogExceptionPattern: DEFAULT_SERVER_LOG_EXCEPTION_PATTERN,
  });
  const kinds = failures.map((f) => f.kind);
  assert.ok(kinds.includes("error-response"), "response listener must record the swallowed 500");
  assert.ok(kinds.includes("server-log-exception"), "server-log tail must record the swallowed 500");
});

test("classifyFailures: an invalid serverLogExceptionPattern degrades to a surfaced note (no throw)", () => {
  let failures;
  assert.doesNotThrow(() => {
    failures = classifyFailures({
      responses: [{ url: "http://app/save", status: 500 }],
      serverLogTail: "ERROR 500 Internal Server Error\n",
      serverLogExceptionPattern: "[", // not a valid regex
    });
  });
  const byKind = Object.fromEntries(failures.map((f) => [f.kind, f]));
  // The bad pattern is surfaced as a note, server-log classification is skipped,
  // and the wire-level error response is still recorded.
  assert.equal(byKind["server-log-pattern-invalid"].severity, "note");
  assert.ok(byKind["error-response"], "response classification still runs");
  assert.ok(!byKind["server-log-exception"], "server-log line classification is skipped");
});

test("isErrorResponseStatus: one owner flags <200/>=400 and clears 2xx/3xx", () => {
  assert.equal(isErrorResponseStatus(500), true);
  assert.equal(isErrorResponseStatus(199), true);
  assert.equal(isErrorResponseStatus(200), false);
  assert.equal(isErrorResponseStatus(302), false, "3xx redirects are normal navigation");
  assert.equal(isErrorResponseStatus(399), false);
  assert.equal(isErrorResponseStatus(400), true);
  assert.equal(isErrorResponseStatus("500"), false, "non-number is not an error status");
});

test("classifyFailures: server-log-exception carries surrounding traceback frames as context", () => {
  const tail = [
    "I, [ts] INFO -- : Started POST /save",
    "app/controllers/save_controller.rb:17:in `create'",
    "ERROR 500 Internal Server Error: NoMethodError",
    "app/models/deck.rb:42:in `publish'",
    "I, [ts] INFO -- : Completed 500",
  ].join("\n");
  const failures = classifyFailures({ serverLogTail: tail, serverLogExceptionPattern: "ERROR 500" });
  const exc = failures.find((f) => f.kind === "server-log-exception");
  assert.ok(exc, "the matching line is classified");
  // The file:line frames sit on adjacent, non-matching lines; they survive.
  assert.match(exc.context, /save_controller\.rb:17/);
  assert.match(exc.context, /deck\.rb:42/);
});

test("classifyFailures: a requestFailure becomes request-failed and a pageError becomes page-error carrying err.stack", () => {
  const failures = classifyFailures({
    requestFailures: [{ url: "http://x/img", failure: "net::ERR" }],
    pageErrors: [{ message: "TypeError: boom", stack: "TypeError: boom\n    at app.js:42:9" }],
  });
  const byKind = Object.fromEntries(failures.map((f) => [f.kind, f]));
  assert.equal(byKind["request-failed"].severity, "must-fix");
  assert.match(byKind["request-failed"].message, /request failed at http:\/\/x\/img: net::ERR/);
  assert.equal(byKind["page-error"].severity, "must-fix");
  assert.match(byKind["page-error"].message, /uncaught page error: TypeError: boom/);
  // Stage 3 exception -> source-line mapping needs the stack on the feed entry.
  assert.match(byKind["page-error"].stack, /at app\.js:42:9/);
});

// Navigating away cancels in-flight asset requests, so a multi-goto flow emits one
// requestfailed per unfinished image/font on the page it left. Those carried
// severity must-fix and, since `ok: failures.length === 0`, failed an otherwise
// clean drive — a real sofatutor two-goto admin2 walk produced 13, all "cancelled".
test("classifyFailures: browser-aborted requests are not failures, real request failures still are", () => {
  const failures = classifyFailures({
    requestFailures: [
      { url: "http://x/a.svg", failure: "cancelled" },
      { url: "http://x/b.svg", failure: "net::ERR_ABORTED" },
      { url: "http://x/c.svg", failure: "NS_BINDING_ABORTED" },
      { url: "http://x/d.svg", failure: "net::ERR_CONNECTION_REFUSED" },
    ],
  });
  assert.equal(failures.length, 1, "only the connection-refused failure survives");
  assert.equal(failures[0].url, "http://x/d.svg");
  assert.equal(failures[0].severity, "must-fix");
});

test("isAbortedRequestFailure: matches every engine's abort token, ignores non-strings and real faults", () => {
  for (const token of ["cancelled", "Cancelled", "canceled", "net::ERR_ABORTED", "NS_BINDING_ABORTED"]) {
    assert.equal(isAbortedRequestFailure(token), true, `${token} must count as aborted`);
  }
  for (const token of ["net::ERR_CONNECTION_REFUSED", "net::ERR_NAME_NOT_RESOLVED", "", null, undefined, 42]) {
    assert.equal(isAbortedRequestFailure(token), false, `${String(token)} must not count as aborted`);
  }
});

test("attachPageListeners: an aborted request never enters the buffer, so console.json stays clean too", () => {
  const handlers = {};
  const page = { on: (evt, fn) => { handlers[evt] = fn; } };
  const { getCapturedEvents } = attachPageListeners(page);
  handlers.requestfailed({ url: () => "http://app/late.svg", failure: () => ({ errorText: "cancelled" }) });
  handlers.requestfailed({ url: () => "http://app/gone.svg", failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }) });
  assert.deepEqual(getCapturedEvents().requestFailures, [
    { url: "http://app/gone.svg", failure: "net::ERR_CONNECTION_REFUSED" },
  ]);
});

test("classifyFailures: page-error stack is null when absent and bounded when huge", () => {
  const huge = "x".repeat(10000);
  const failures = classifyFailures({ pageErrors: [{ message: "no stack" }, { message: "big", stack: huge }] });
  const entries = failures.filter((f) => f.kind === "page-error");
  assert.equal(entries[0].stack, null, "no stack -> null, never undefined");
  assert.ok(entries[1].stack.length < huge.length, "a runaway stack is bounded before it lands on the feed");
});

test("attachPageListeners: captures requestfailed and pageerror (with err.stack for Stage 3)", () => {
  const page = fakePage();
  const { getCapturedEvents } = attachPageListeners(page);
  page.emit("response", { status: () => 204, url: () => "http://x/ok" }); // 2xx ignored
  page.emit("response", { status: () => 302, url: () => "http://x/redir" }); // 3xx ignored (shared predicate)
  page.emit("requestfailed", { url: () => "http://x/img", failure: () => ({ errorText: "net::ERR" }) });
  page.emit("pageerror", { message: "TypeError: boom", stack: "TypeError: boom\n    at app.js:42:9" });
  const e = getCapturedEvents();
  assert.equal(e.responses.length, 0, "2xx/3xx responses are not retained");
  assert.deepEqual(e.requestFailures, [{ url: "http://x/img", failure: "net::ERR" }]);
  // The file:line signal Stage 3 needs is captured off err.stack, not discarded.
  assert.deepEqual(e.pageErrors, [{ message: "TypeError: boom", stack: "TypeError: boom\n    at app.js:42:9" }]);
});

test("sliceCapturedEvents: attributes a per-state window WITHOUT clearing, so the walk-level gate still sees the same classified error (AC2)", () => {
  const page = fakePage();
  const { getCapturedEvents, sliceCapturedEvents } = attachPageListeners(page);
  page.emit("response", { status: () => 500, url: () => "http://app/save" });
  page.emit("pageerror", { message: "TypeError: boom", stack: "TypeError: boom\n    at app.js:1" });

  // The per-state capture slices its window (this becomes the state's console.json).
  const slice = sliceCapturedEvents();
  assert.deepEqual(slice.responses, [{ url: "http://app/save", status: 500 }]);
  assert.equal(slice.pageErrors.length, 1);

  // Slicing does NOT clear the buffer: the walk-level classifier still sees the
  // SAME events, so a captured step-scoped error deterministically fails the drive
  // closed (mechanical gate authoritative), keeping its source-line anchoring.
  const whole = getCapturedEvents();
  assert.deepEqual(whole.responses, [{ url: "http://app/save", status: 500 }]);
  assert.equal(whole.pageErrors.length, 1);
  const failures = classifyFailures(whole);
  assert.ok(failures.some((f) => f.kind === "error-response"), "the sliced 500 still reaches the walk-level gate");
  assert.ok(failures.some((f) => f.kind === "page-error" && /at app\.js:1/.test(f.stack)), "the sliced page error keeps its stack for anchoring");

  // The cursor advances: a later event lands only in the NEXT slice, and the
  // window is exactly the delta since the previous slice (no re-attribution).
  assert.deepEqual(sliceCapturedEvents(), { responses: [], requestFailures: [], pageErrors: [] });
  page.emit("requestfailed", { url: () => "http://app/img", failure: () => ({ errorText: "net::ERR" }) });
  assert.deepEqual(sliceCapturedEvents().requestFailures, [{ url: "http://app/img", failure: "net::ERR" }]);
  // ...and the whole buffer still carries everything for the mechanical gate.
  assert.equal(getCapturedEvents().responses.length, 1);
  assert.equal(getCapturedEvents().requestFailures.length, 1);
});

test("toPerStateConsolePayload: shapes a per-state slice into console/network findings; null when empty", () => {
  assert.equal(toPerStateConsolePayload({ responses: [], requestFailures: [], pageErrors: [] }), null);
  assert.equal(toPerStateConsolePayload({}), null);
  const payload = toPerStateConsolePayload({
    responses: [{ url: "http://app/save", status: 500 }],
    requestFailures: [{ url: "http://app/img", failure: "net::ERR" }],
    pageErrors: [{ message: "boom", stack: "boom\n    at app.js:1" }],
  });
  assert.deepEqual(payload.consoleErrors, [{ message: "boom", stack: "boom\n    at app.js:1" }]);
  assert.deepEqual(payload.failedRequests, [
    { kind: "error-response", url: "http://app/save", status: 500 },
    { kind: "request-failed", url: "http://app/img", failure: "net::ERR" },
  ]);
});

test("toPerStateConsolePayload: clamps a runaway pageerror stack to the SAME bound as the mechanical feed (bounded console.json)", () => {
  const huge = "x".repeat(PAGE_ERROR_STACK_MAX_CHARS + 5000);
  const payload = toPerStateConsolePayload({ pageErrors: [{ message: "boom", stack: huge }] });
  assert.equal(payload.consoleErrors[0].stack.length, PAGE_ERROR_STACK_MAX_CHARS, "stack clamped to the shared classifyFailures bound");
  assert.equal(payload.consoleErrors[0].stack, huge.slice(0, PAGE_ERROR_STACK_MAX_CHARS), "keeps the head — the throwing file:line");
});

test("openServerLogTail: absent path is a no-op; missing file reads once created", async () => {
  assert.equal(await openServerLogTail(null).read(), "");
  const p = path.join(tempDir(), "late.log");
  const tail = openServerLogTail(p); // file does not exist yet
  writeFileSync(p, "boot line\n");
  assert.match(await tail.read(), /boot line/);
});

// root bypasses file permissions, so the unreadable-file case cannot occur there
test.skipIf(process.getuid?.() === 0)("openServerLogTail: a present-but-unreadable log is surfaced as a note, not silent empty", async () => {
  const p = path.join(tempDir(), "locked.log");
  writeFileSync(p, "ERROR 500 boom\n"); // present, with content a review would want
  chmodSync(p, 0o000); // now unreadable
  const notes = [];
  let out;
  try {
    out = await openServerLogTail(p, { log: (m) => notes.push(m) }).read();
  } finally {
    chmodSync(p, 0o600); // restore so temp cleanup can remove it
  }
  assert.equal(out, "", "degrades to an empty tail (never throws)");
  assert.ok(notes.some((m) => /unreadable/.test(m)), "a genuinely unreadable log is surfaced, not silently treated as empty");
});

test("openServerLogTail: caps a huge delta to the last maxBytes and logs the truncation", async () => {
  const p = path.join(tempDir(), "big.log");
  writeFileSync(p, ""); // pins offset at 0
  const notes = [];
  const tail = openServerLogTail(p, { maxBytes: 1024, log: (m) => notes.push(m) });
  // Append far more than the cap; the newest bytes carry the marker to keep.
  appendFileSync(p, "x".repeat(4096) + "\nTAIL_MARKER\n");
  const out = await tail.read();
  assert.ok(Buffer.byteLength(out, "utf8") <= 1024, "read is capped to maxBytes");
  assert.match(out, /TAIL_MARKER/, "the newest bytes (where a just-logged 500 lives) are kept");
  assert.ok(notes.some((m) => /truncated/.test(m)), "truncation is logged, not silent");
});

// ── Changed-flow discovery heuristic ─────────────────────────────────────────

test("selectFlows: drives only flows whose pathPatterns match a changed path", () => {
  const flows = [
    { name: "decks", pathPatterns: ["app/decks"], steps: [] },
    { name: "users", pathPatterns: ["app/users"], steps: [] },
  ];
  const { selected, skipped } = selectFlows({ flows, changedPaths: ["app/decks/edit.rb"] });
  assert.deepEqual(selected.map((f) => f.name), ["decks"]);
  assert.equal(skipped[0].name, "users");
});

test("selectFlows: a flow with no pathPatterns is always in scope", () => {
  const flows = [{ name: "always", steps: [] }];
  const { selected } = selectFlows({ flows, changedPaths: ["anything.rb"] });
  assert.deepEqual(selected.map((f) => f.name), ["always"]);
});

test("selectFlows: an unknown diff (no changed paths) drives every allowlisted flow", () => {
  const flows = [{ name: "a", pathPatterns: ["x"], steps: [] }, { name: "b", pathPatterns: ["y"], steps: [] }];
  const { selected } = selectFlows({ flows, changedPaths: [] });
  assert.deepEqual(selected.map((f) => f.name), ["a", "b"]);
});

test("selectFlows: caps the selection at maxFlows and logs the overflow reason", () => {
  const flows = Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, steps: [] }));
  const { selected, skipped } = selectFlows({ flows, changedPaths: [], caps: { ...DEFAULT_DRIVE_CAPS, maxFlows: 2 } });
  assert.equal(selected.length, 2);
  assert.ok(skipped.some((s) => /maxFlows cap/.test(s.reason)));
});

test("resolveCaps: clamps to ceilings and pins retries to 0", () => {
  const caps = resolveCaps({ maxScreenshots: 9999, maxFlows: 1, maxStepsPerFlow: 9999, retries: 5 });
  assert.equal(caps.maxScreenshots, DEFAULT_DRIVE_CAPS.maxScreenshots); // clamped down
  assert.equal(caps.maxFlows, 1); // project may tighten
  assert.equal(caps.maxStepsPerFlow, DEFAULT_DRIVE_CAPS.maxStepsPerFlow); // clamped down
  assert.equal(caps.retries, 0); // no-retry is fixed policy
});

// ── driveUiReview orchestration ──────────────────────────────────────────────

const baseSeams = (over = {}) => ({
  authenticate: async () => ({ ok: true, detail: "ok" }),
  dismissInterstitials: async () => ({ dismissed: [] }),
  runStep: async ({ step }) => ({ ok: true, screenshotPath: `/o/${step.name}.png`, statePath: `/o/${step.name}.json` }),
  getCapturedEvents: () => ({ responses: [], requestFailures: [], pageErrors: [] }),
  readServerLogTail: async () => "",
  ...over,
});

test("driveUiReview: fails closed with a stated reason when auth fails (drives nothing)", async () => {
  const logs = [];
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps: [{ name: "s", action: "goto" }] }] },
    baseSeams({ authenticate: async () => ({ ok: false, detail: "bad password" }), log: (m) => logs.push(m) }),
  );
  assert.equal(r.stopped, true);
  assert.match(r.stopReason, /cannot authenticate: bad password/);
  assert.equal(r.steps.length, 0, "nothing is driven without a session");
  assert.equal(r.failures[0].kind, "auth-failed");
});

test("driveUiReview: no-retry is logged and a thrown step becomes a step-failure (not re-run)", async () => {
  const logs = [];
  let calls = 0;
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps: [{ name: "boom", action: "click" }] }] },
    baseSeams({
      runStep: async () => { calls += 1; throw new Error("selector missing"); },
      log: (m) => logs.push(m),
    }),
  );
  assert.equal(calls, 1, "the failing step is not retried");
  assert.ok(logs.some((m) => /no-retry/.test(m)), "the no-retry cap is logged");
  assert.ok(r.failures.some((f) => f.kind === "step-failure"));
});

test("driveUiReview: enforces maxScreenshots and logs screens skipped", async () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, action: "goto" }));
  const logs = [];
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps }], caps: { maxScreenshots: 2 } },
    baseSeams({ log: (m) => logs.push(m) }),
  );
  assert.equal(r.steps.length, 2, "only up to the cap are captured");
  assert.equal(r.screensSkipped, 3);
  assert.ok(logs.some((m) => /screens skipped: 3/.test(m)));
});

test("driveUiReview: caps a flow at maxStepsPerFlow and logs the truncation", async () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, action: "goto" }));
  const logs = [];
  let calls = 0;
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps }], caps: { maxStepsPerFlow: 2 } },
    baseSeams({ runStep: async ({ step }) => (calls += 1, { ok: true, screenshotPath: `/o/${step.name}.png` }), log: (m) => logs.push(m) }),
  );
  assert.equal(calls, 2, "only the capped number of steps run");
  assert.equal(r.steps.length, 2);
  assert.ok(logs.some((m) => /maxStepsPerFlow cap \(2\)/.test(m)), "the step truncation is logged");
});

test("driveUiReview: emits a session-stamped row manifest for the mutating steps it drove (goto/fill excluded)", async () => {
  const r = await driveUiReview(
    {
      appUrl: "http://app",
      login: {},
      driveSession: "sess-abc",
      flows: [{
        name: "create widget",
        steps: [
          { name: "open", action: "goto", path: "/widgets/new" },   // navigation — not a mutation
          { name: "name", action: "fill", selector: "#name" },        // typing — not a mutation
          { name: "save", action: "click", selector: "button[type=submit]" }, // create
          { name: "logo", action: "upload", selector: "#logo", value: "/f.png" }, // upload
        ],
      }],
    },
    baseSeams(),
  );
  assert.equal(r.driveSession, "sess-abc");
  // Exactly the two mutating steps are manifested, each stamped with the session.
  assert.deepEqual(r.rowManifest, [
    { session: "sess-abc", flow: "create widget", step: "save", action: "click" },
    { session: "sess-abc", flow: "create widget", step: "logo", action: "upload" },
  ]);
});

test("driveUiReview: no driveSession => driveSession null and an empty manifest (nothing to drop)", async () => {
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps: [{ name: "save", action: "click", selector: "#s" }] }] },
    baseSeams(),
  );
  assert.equal(r.driveSession, null);
  assert.deepEqual(r.rowManifest, []);
});

test("runCli: no uiReview.login recipe still emits the stable envelope shape (driveSession null, empty manifest)", async () => {
  const dir = tempDir();
  writeFileSync(
    path.join(dir, ".devloops.json"),
    JSON.stringify({ version: 1, uiReview: { run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz" } } }),
  );
  const { result: r } = await driveCli(dir, ["--app-url", "http://127.0.0.1:4000"]);

  assert.deepEqual(Object.keys(r), STOP_KEYS);
  assert.equal(r.ok, false);
  assert.equal(r.stopped, true);
  // The documented envelope keys are present on the fail-closed early return too,
  // so a downstream consumer sees a stable shape regardless of failure mode.
  assert.equal(r.driveSession, null);
  assert.deepEqual(r.rowManifest, []);
});

test("runCli: an unavailable browser runner fails closed inside the documented envelope, not as a throw", async () => {
  // Playwright is an optional peer, so "runner absent" is a setup gap a consumer
  // hits routinely. It must stay threadable as stage output rather than escaping
  // to stderr — the same property the missing-recipe path above guarantees.
  const dir = tempDir();
  writeFileSync(
    path.join(dir, ".devloops.json"),
    JSON.stringify({
      version: 1,
      uiReview: {
        login: { loginUrl: "http://127.0.0.1:4000/login", submitSelector: "#s", successSelector: "#ok" },
        run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz" },
      },
    }),
  );
  // Reject with the REAL exported constant, not a hand-written stand-in: the
  // documented promise is that a consumer sees the install commands in
  // stopReason, and a stubbed message would assert nothing about that.
  let launchOptions;
  const launchBrowser = (opts) => { launchOptions = opts; return Promise.reject(new Error(PLAYWRIGHT_MISSING_MESSAGE)); };

  const { result: r, exitCode } = await driveCli(dir, ["--app-url", "http://127.0.0.1:4000"], { launchBrowser });

  assert.deepEqual(launchOptions, { repoRoot: dir }, "the drive hands its --repo-root to the launcher");
  assert.deepEqual(Object.keys(r), STOP_KEYS);
  assert.equal(r.ok, false);
  assert.equal(r.stopped, true);
  assert.notEqual(exitCode, 0, "a fail-closed stage must exit non-zero");
  // Both halves of the remedy survive into the envelope the operator reads.
  assert.match(r.stopReason, /npm install --save-dev @playwright\/test/);
  assert.match(r.stopReason, /npx playwright install webkit/);
  // A local setup gap must NOT become a finding: Stage 3 turns every failure
  // into a posted PR finding and never drops one.
  assert.deepEqual(r.failures, []);
  // The full documented envelope shape, not a sampled subset.
  assert.deepEqual(r.steps, []);
  assert.deepEqual(r.captures, []);
  assert.deepEqual(r.logs, []);
  assert.equal(r.appUrl, "http://127.0.0.1:4000");
  assert.equal(r.driveSession, null);
  assert.deepEqual(r.rowManifest, []);
  assert.deepEqual(r.caps, {});
});

// The test above injects launchBrowser, so it never exercises the DEFAULT that
// wires the guarded dynamic load into the stage. Deleting that default kept the
// whole suite green — the stage would then crash on its first real invocation.
// Keep the module and browser boundary deterministic under Bun's shared
// no-isolate worker while still exercising the real default and classifier.
test("runCli: the default launchBrowser really wires launchWebkit into the stage", async () => {
  const dir = tempDir();
  writeFileSync(
    path.join(dir, ".devloops.json"),
    JSON.stringify({
      version: 1,
      uiReview: {
        login: { loginUrl: "http://127.0.0.1:4000/login", submitSelector: "#s", successSelector: "#ok" },
        run: { command: "bin/app", readyUrl: "http://127.0.0.1:4000/healthz" },
      },
    }),
  );
  // launchBrowser deliberately OMITTED — that is the point of this test.
  const { result: r } = await driveCli(dir, ["--app-url", "http://127.0.0.1:4000"], {
    importPlaywright: async () => ({ webkit: { launch: async () => { throw new Error("Executable doesn't exist at test path"); } } }),
  });

  assert.equal(r.ok, false);
  assert.equal(r.stopped, true);
  assert.equal(r.stopReason, WEBKIT_MISSING_MESSAGE);
  assert.deepEqual(r.failures, []);
});

test("driveUiReview: collates a swallowed error response from the injected listener + log tail", async () => {
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "f", steps: [{ name: "save", action: "click" }] }], serverLogExceptionPattern: DEFAULT_SERVER_LOG_EXCEPTION_PATTERN },
    baseSeams({
      getCapturedEvents: () => ({ responses: [{ url: "http://app/save", status: 500 }], requestFailures: [], pageErrors: [] }),
      readServerLogTail: async () => "ERROR 500 Internal Server Error\n",
    }),
  );
  assert.equal(r.ok, false);
  const kinds = r.failures.map((f) => f.kind).sort();
  assert.deepEqual(kinds, ["error-response", "server-log-exception"]);
});

// ── Production wiring: the REAL makeRunStep (drain/attribute + consolePath) ───
// These substitute nothing for makeRunStep, so they fail if the wiring that
// slices per state + threads consolePath is removed.

test("driveUiReview + real makeRunStep: a step-scoped 500 is attributed to that state's console.json AND still fails the mechanical ok gate closed (AC1 + AC2)", async () => {
  const outputDir = tempDir();
  const page = fakeDrivePage();
  const { getCapturedEvents, sliceCapturedEvents } = attachPageListeners(page);
  const runStep = makeRunStep({ page, outputDir, sliceCapturedEvents });

  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "checkout", steps: [{ name: "save", action: "click" }] }] },
    { authenticate: async () => ({ ok: true, detail: "ok" }), runStep, getCapturedEvents },
  );

  // AC2: the captured step-scoped 500 deterministically fails the drive closed
  // through the mechanical gate — independent of any review mode or LLM.
  assert.equal(r.ok, false, "a captured step-scoped 500 must fail the drive closed via the mechanical gate");
  assert.ok(r.failures.some((f) => f.kind === "error-response"), "the classified error reaches drive.failures");

  // AC1: the same 500 is ALSO attributed into THAT state's console.json (the slice
  // did not remove it from the walk-level gate — two views of one classified error).
  const state = JSON.parse(readFileSync(r.steps[0].statePath, "utf8"));
  const consoleJson = JSON.parse(readFileSync(state.artifacts.console.path, "utf8"));
  assert.deepEqual(consoleJson.failedRequests, [{ kind: "error-response", url: "http://app/save", status: 500 }]);
});

test("driveUiReview + real makeRunStep: a missing snapshot reaches its capture entry, leaves a good state without the field and keeps ok", async () => {
  const page = fakeDrivePage();
  let calls = 0;
  page.locator = () => ({
    ariaSnapshot: async () => {
      if (calls++ === 0) return "- heading \"Decks\"";
      throw new Error("no body");
    },
  });
  const runStep = makeRunStep({ page, outputDir: tempDir() });

  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows: [{ name: "a11y", steps: [{ name: "good", action: "goto" }, { name: "bad", action: "goto" }] }] },
    { authenticate: async () => ({ ok: true, detail: "ok" }), runStep, getCapturedEvents: () => ({}) },
  );

  assert.equal(r.ok, true);
  assert.equal(Object.hasOwn(r.captures[0], "snapshotSkipReason"), false);
  assert.equal(r.captures[1].snapshotSkipReason, "snapshot: no body");
  const state = JSON.parse(readFileSync(r.captures[1].statePath, "utf8"));
  for (const name of ["axe", "console", "snapshot"]) readFileSync(state.artifacts[name].path);
});

test("makeRunStep: threads consolePath into the runStep result and points state.json at it", async () => {
  const outputDir = tempDir();
  const page = fakeDrivePage();
  const { sliceCapturedEvents } = attachPageListeners(page);
  const runStep = makeRunStep({ page, outputDir, sliceCapturedEvents });

  const outcome = await runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "save", action: "click" }, index: 0 });

  // The runStep result carries consolePath (the field a bundle assembler threads
  // into the review contract's namedStates) — deleting it fails here.
  assert.ok(typeof outcome.consolePath === "string" && outcome.consolePath.endsWith("console.json"), "consolePath is threaded into the runStep result");
  const state = JSON.parse(readFileSync(outcome.statePath, "utf8"));
  assert.equal(state.artifacts.console.path, outcome.consolePath, "state.json back-references the same console.json");
});

test("makeRunStep: forwards repoRoot so axe resolves @axe-core/playwright from the reviewed worktree", async () => {
  const wt = tempDir();
  const pkgDir = path.join(wt, "node_modules", "@axe-core", "playwright");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(wt, "package.json"), '{"name":"fixture"}');
  writeFileSync(path.join(pkgDir, "package.json"), '{"name":"@axe-core/playwright","main":"index.js"}');
  writeFileSync(path.join(pkgDir, "index.js"), 'class AxeBuilder { async analyze() { return { violations: [{ id: "from-worktree" }] }; } }\nmodule.exports = { default: AxeBuilder };');
  const runStep = makeRunStep({ page: fakeDrivePage(), outputDir: tempDir(), repoRoot: wt });

  const outcome = await runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "save", action: "goto" }, index: 0 });

  assert.deepEqual(JSON.parse(readFileSync(outcome.axePath, "utf8")), { violations: [{ id: "from-worktree" }] });
});

test("makeRunStep: logs one stated line the first time axe is skipped and returns axeSkipReason (AC4)", async () => {
  const logs = [];
  const runStep = makeRunStep({ page: fakeDrivePage(), outputDir: tempDir(), repoRoot: tempDir(), log: (m) => logs.push(m) });
  const first = await runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "a", action: "goto" }, index: 0 });
  await runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "b", action: "goto" }, index: 1 });
  assert.match(first.axeSkipReason, /^axe: /);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^axe: /);
});

test("makeRunStep: a declared step viewport resizes the page and slugs the capture into a distinct directory (same state name, different viewport)", async () => {
  const outputDir = tempDir();
  const resized = [];
  const page = {
    on: () => {},
    goto: async () => {},
    setViewportSize: async (v) => resized.push(v),
    screenshot: async () => {},
  };
  const runStep = makeRunStep({ page, outputDir });

  const desktop = await runStep({ appUrl: "http://app", flow: { name: "decks" }, step: { name: "Hero", action: "goto", path: "/" }, index: 0 });
  const mobile = await runStep({ appUrl: "http://app", flow: { name: "decks" }, step: { name: "Hero", action: "goto", path: "/", viewport: { width: 390, height: 844 } }, index: 1 });

  // The declared viewport is applied to the page (honest pixels, not a mislabeled slug).
  assert.deepEqual(resized, [{ width: 390, height: 844 }]);
  // Same state name, different viewport → distinct on-disk directories (no collision).
  assert.notEqual(desktop.statePath, mobile.statePath);
  assert.match(path.dirname(desktop.statePath), /hero-default-none$/);
  assert.match(path.dirname(mobile.statePath), /hero-w390h844-none$/);
  const mobileState = JSON.parse(readFileSync(mobile.statePath, "utf8"));
  assert.equal(mobileState.viewport, "w390h844");
});

test("makeRunStep: a viewport set by an earlier step carries into a later undeclared step's slug (the page stays resized — no stale `default`)", async () => {
  const outputDir = tempDir();
  const page = { on: () => {}, goto: async () => {}, setViewportSize: async () => {}, screenshot: async () => {} };
  const runStep = makeRunStep({ page, outputDir });

  // Step 1 resizes to mobile; step 2 declares NO viewport but the page is STILL at 390.
  await runStep({ appUrl: "http://app", flow: { name: "decks" }, step: { name: "Hero", action: "goto", path: "/", viewport: { width: 390, height: 844 } }, index: 0 });
  const later = await runStep({ appUrl: "http://app", flow: { name: "decks" }, step: { name: "Detail", action: "goto", path: "/d" }, index: 1 });

  // The slug + state.json must name the viewport the page is ACTUALLY at, not `default`.
  assert.match(path.dirname(later.statePath), /detail-w390h844-none$/);
  assert.equal(JSON.parse(readFileSync(later.statePath, "utf8")).viewport, "w390h844");
});

test("makeRunStep: a declared interactionState slugs the capture (route names it — the drive never enumerates)", async () => {
  const outputDir = tempDir();
  const page = { on: () => {}, goto: async () => {}, click: async () => {}, screenshot: async () => {} };
  const runStep = makeRunStep({ page, outputDir });

  const errored = await runStep({ appUrl: "http://app", flow: { name: "form" }, step: { name: "Email", action: "click", selector: "#submit", interactionState: "error" }, index: 0 });
  assert.match(path.dirname(errored.statePath), /email-default-error$/);
  assert.equal(JSON.parse(readFileSync(errored.statePath, "utf8")).interactionState, "error");
});

// Each screenshot writes the URL the page is at, so an overwritten directory shows the wrong step's bytes.
async function driveFlows(flows) {
  let at = "";
  const page = {
    goto: async (url) => { at = url; },
    screenshot: async (options) => writeFileSync(options.path, at),
  };
  const r = await driveUiReview(
    { appUrl: "http://app", login: {}, flows },
    { authenticate: async () => ({ ok: true, detail: "ok" }), runStep: makeRunStep({ page, outputDir: tempDir() }), getCapturedEvents: () => ({}) },
  );
  return {
    dirs: r.steps.map((s) => path.basename(path.dirname(s.statePath))),
    pixels: r.steps.map((s) => readFileSync(s.screenshotPath, "utf8")),
  };
}
const openStep = (route, extra = {}) => ({ name: "open", action: "goto", path: route, ...extra });

test("driveUiReview + real makeRunStep: two flows with the same step name keep their own evidence", async () => {
  const r = await driveFlows([{ name: "a", steps: [openStep("/a")] }, { name: "b", steps: [openStep("/b")] }]);
  assert.deepEqual(r.dirs, ["open-default-none", "open-b-2-default-none"]);
  assert.deepEqual(r.pixels, ["http://app/a", "http://app/b"]);
});

test("driveUiReview + real makeRunStep: two steps of one flow with the same name keep their own evidence", async () => {
  const r = await driveFlows([{ name: "a", steps: [openStep("/1"), openStep("/2")] }]);
  assert.deepEqual(r.dirs, ["open-default-none", "open-a-2-default-none"]);
  assert.deepEqual(r.pixels, ["http://app/1", "http://app/2"]);
});

test("driveUiReview + real makeRunStep: the same name at another interaction state keeps the plain directory name", async () => {
  const r = await driveFlows([{ name: "a", steps: [openStep("/1"), openStep("/2", { interactionState: "error" })] }]);
  assert.deepEqual(r.dirs, ["open-default-none", "open-default-error"]);
});

test("driveUiReview + real makeRunStep: an added name that an earlier step already uses is extended again", async () => {
  const r = await driveFlows([{ name: "a", steps: [openStep("/1", { name: "open a 3" }), openStep("/2"), openStep("/3")] }]);
  assert.deepEqual(r.dirs, ["open-a-3-default-none", "open-default-none", "open-a-3-a-3-default-none"]);
  assert.deepEqual(r.pixels, ["http://app/1", "http://app/2", "http://app/3"]);
});

test("makeRunStep: a capture failure still advances the attribution cursor — the next step's console.json does not inherit the prior step's events (no misattribution)", async () => {
  const outputDir = tempDir();
  const handlers = {};
  let failScreenshot = false;
  const page = {
    on: (ev, cb) => ((handlers[ev] ??= []).push(cb), undefined),
    emit: (ev, arg) => (handlers[ev] ?? []).forEach((cb) => cb(arg)),
    goto: async () => {},
    click: async () => page.emit("pageerror", { message: "boom", stack: "boom\n    at app.js:1" }),
    screenshot: async () => { if (failScreenshot) throw new Error("screenshot failed"); },
  };
  const { getCapturedEvents, sliceCapturedEvents } = attachPageListeners(page);
  const runStep = makeRunStep({ page, outputDir, sliceCapturedEvents });

  // Step 1: fires a pageerror DURING the action, then its artifact capture throws.
  failScreenshot = true;
  await assert.rejects(
    runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "s1", action: "click" }, index: 0 }),
    /screenshot failed/,
  );

  // Step 2: a clean action (no events); its console.json MUST be null. If the
  // cursor had not advanced past step 1 (capture threw), step 1's pageerror would
  // misattribute forward into step 2 — this asserts it does not.
  failScreenshot = false;
  const out2 = await runStep({ appUrl: "http://app", flow: { name: "checkout" }, step: { name: "s2", action: "goto", path: "/next" }, index: 1 });
  const console2 = JSON.parse(readFileSync(out2.consolePath, "utf8"));
  assert.equal(console2, null, "step 2 console.json is null — step 1's error was not misattributed forward");

  // Slicing never clears: the walk-level mechanical fail-closed gate still sees step 1's error.
  assert.equal(getCapturedEvents().pageErrors.length, 1, "the buffer retains step 1's error for the mechanical gate");
});

// ── Config resolver ──────────────────────────────────────────────────────────

test("resolveUiReviewDriveRecipe: null when no login recipe is declared", () => {
  assert.equal(resolveUiReviewDriveRecipe({ uiReview: { run: { command: "x", readyUrl: "http://x" } } }), null);
  assert.equal(resolveUiReviewDriveRecipe({}), null);
});

test("resolveUiReviewDriveRecipe: resolves login + defaults the log-exception pattern", () => {
  const r = resolveUiReviewDriveRecipe({
    uiReview: {
      login: { loginUrl: "http://app/login", submitSelector: "button[type=submit]", successSelector: "#dashboard" },
      serverLogPath: "log/dev.log",
    },
  });
  assert.equal(r.login.loginUrl, "http://app/login");
  assert.equal(r.serverLogPath, "log/dev.log");
  assert.equal(r.serverLogExceptionPattern, DEFAULT_SERVER_LOG_EXCEPTION_PATTERN);
});

test("resolveUiReviewDriveRecipe: honours an explicit log-exception pattern override", () => {
  const r = resolveUiReviewDriveRecipe({
    uiReview: {
      login: { loginUrl: "http://app/login", submitSelector: "b", successSelector: "#ok" },
      serverLogExceptionPattern: "MY_MARKER",
    },
  });
  assert.equal(r.serverLogExceptionPattern, "MY_MARKER");
});

// ── light profile (issue 4191) ───────────────────────────────────────────────

const DRIVE_CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/loop/ui-review-drive.mts");
const LIGHT = {
  states: [{ name: "Summary", path: "/{locale}/summary" }, { name: "Cart", path: "/{locale}/cart" }],
  viewports: [{ width: 1280, height: 800 }, { width: 390, height: 844 }],
  locales: ["en-US", "de-DE"],
};
const LOGIN = { loginUrl: "http://app/login", submitSelector: "#s", successSelector: "#ok" };
const lightBase = ["--repo-root", "/r", "--app-url", "http://x", "--output-dir", "/o"];

test("parseUiReviewDriveCliArgs: --profile light --pr <n> [--repo <slug>] parses", () => {
  const o = parseUiReviewDriveCliArgs([...lightBase, "--profile", "light", "--pr", "7", "--repo", "o/n"]);
  assert.deepEqual([o.profile, o.pr, o.repo], ["light", 7, "o/n"]);
});

test("parseUiReviewDriveCliArgs: an unknown --profile, light without --pr, and --pr without a profile are parse errors naming the accepted form", () => {
  assert.throws(() => parseUiReviewDriveCliArgs([...lightBase, "--profile", "heavy", "--pr", "7"]), /--profile light --pr <n> \[--repo <slug>\]/);
  assert.throws(() => parseUiReviewDriveCliArgs([...lightBase, "--profile", "light"]), /requires --pr <n>/);
  assert.throws(() => parseUiReviewDriveCliArgs([...lightBase, "--pr", "7"]), /--profile light only/);
  assert.throws(() => parseUiReviewDriveCliArgs([...lightBase, "--profile", "light", "--pr", "zero"]), /--pr/);
});

test("ui-review-drive CLI: a bad --profile exits 1 with the accepted form on stderr", () => {
  const r = spawnSync("node", [DRIVE_CLI_PATH, ...lightBase, "--profile", "heavy"], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--profile light --pr <n> \[--repo <slug>\]/);
});

// A fake browser: records each context's options, each page's navigations, and writes real capture dirs through makeRunStep.
function fakeBrowser({ loginResponses = [] } = {}) {
  const contexts = [];
  const gotos = [];
  const logins = [];
  return {
    contexts, gotos, logins,
    browser: {
      close: async () => {},
      newContext: async (opts) => {
        contexts.push(opts);
        return {
          close: async () => {},
          newPage: async () => ({
            ...fakePage(),
            async goto(url) {
              (url.includes("/login") ? logins : gotos).push(url);
              if (url.includes("/login")) for (const r of loginResponses) this.emit("response", r);
            },
            fill: async () => {},
            click: async () => {},
            waitForSelector: async () => {},
            locator: () => ({ first: () => ({ waitFor: async () => { throw new Error("none"); }, click: async () => {} }) }),
            setViewportSize: async () => {},
            screenshot: async () => {},
          }),
        };
      },
    },
  };
}

function lightRepo(light = LIGHT, caps) {
  const dir = tempDir();
  writeFileSync(path.join(dir, ".devloops.json"), JSON.stringify({ version: 1, uiReview: { login: LOGIN, light, ...(caps && { caps }) } }));
  return dir;
}

async function runLight(dir, { reader, fake = fakeBrowser(), extra = [] } = {}) {
  let reads = 0;
  const launched = [];
  const readLightTrack = async (a) => { reads += 1; reader.calls?.push(a); return reader.result; };
  const { result, exitCode } = await driveCli(
    dir,
    ["--app-url", "http://app", "--profile", "light", "--pr", "7", "--repo", "o/n", ...extra],
    { launchBrowser: async () => { launched.push(true); return fake.browser; }, readLightTrack },
  );
  return { result, exitCode, reads, launched, fake };
}

test("runCli --profile light: no verified grant stops with the reader's recovery and launches no browser", async () => {
  const dir = lightRepo();
  const calls = [];
  const { result, exitCode, launched } = await runLight(dir, { reader: { calls, result: { granted: false, source: null, recovery: "ask the light-track question for PR #7" } } });
  assert.deepEqual(calls, [{ repo: "o/n", pr: 7, boundary: "dispatch" }]);
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.match(result.stopReason, /no verified light-track grant for PR #7 in o\/n/);
  assert.equal(result.recovery, "ask the light-track question for PR #7");
  assert.deepEqual(launched, []);
  assert.notEqual(exitCode, 0);
});

test("runCli --profile light: without --repo the slug comes from the --repo-root git remote, and a failed detection is the parse error", async () => {
  const dir = lightRepo(); // not a git checkout: detection fails
  const { code, stderr } = await runMain(runCli, ["--repo-root", dir, "--app-url", "http://app", "--output-dir", path.join(dir, "out"), "--profile", "light", "--pr", "7"], {
    readLightTrack: async () => { throw new Error("must not read"); },
  });
  assert.equal(code, 1);
  assert.match(stderr, /Repo auto-detection failed\. Set origin remote or use --repo\./);
});

test("runCli --profile light: a granted PR drives one locale context each, logs in once per locale, and runs goto only", async () => {
  const dir = lightRepo();
  const { result, fake, reads } = await runLight(dir, {
    reader: { result: { granted: true, source: "PR #7", recovery: null } },
    // --changed-path is ignored by the light drive
    extra: ["--changed-path", "app/unrelated.rb"],
  });
  assert.equal(reads, 1);
  assert.deepEqual(fake.contexts.map((c) => c.locale), ["en-US", "de-DE"]);
  assert.equal(fake.logins.length, 2, "one login per locale context");
  assert.deepEqual(fake.gotos, [
    ...["en-US"].flatMap((l) => ["summary", "cart"].flatMap((s) => [`http://app/${l}/${s}`, `http://app/${l}/${s}`])),
    ...["de-DE"].flatMap((l) => ["summary", "cart"].flatMap((s) => [`http://app/${l}/${s}`, `http://app/${l}/${s}`])),
  ]);
  assert.deepEqual([...new Set(result.steps.map((s) => s.step))], ["Summary en-US", "Cart en-US", "Summary de-DE", "Cart de-DE"]);
  assert.equal(result.steps.length, 8);
  assert.equal(result.ok, true);
  assert.equal(result.coverage.expected.length, 8);
  assert.equal(result.coverage.captured.length, 8);
  assert.deepEqual(result.coverage.missing, []);
  // Two locales of one state and viewport write two capture directories.
  const dirs = result.captures.map((c) => path.dirname(c.statePath));
  assert.equal(new Set(dirs).size, 8);
  assert.ok(dirs.some((d) => /summary-en-us-w1280h800-none$/.test(d)));
  assert.ok(dirs.some((d) => /summary-de-de-w1280h800-none$/.test(d)));
});

test("runCli without --profile: no grant read and the result carries no coverage field", async () => {
  const dir = lightRepo();
  const fake = fakeBrowser();
  const { result } = await driveCli(dir, ["--app-url", "http://app"], {
    launchBrowser: async () => fake.browser, readLightTrack: async () => { throw new Error("must not read"); },
  });
  assert.equal("coverage" in result, false);
});

test("runCli: a failed browser close exits 1 with the error envelope and keeps the full result on stdout and in --out", async () => {
  const dir = lightRepo();
  const fake = fakeBrowser();
  fake.browser.close = async () => { throw new Error("close boom"); };
  const outFile = path.join(dir, "drive.json");
  let stderr = "";
  const { result, text, exitCode } = await driveCli(dir, ["--app-url", "http://app", "--out", outFile], {
    launchBrowser: async () => fake.browser, stderr: { write: (s) => { stderr += s; return true; } },
  });
  assert.equal(exitCode, 1);
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result).filter((k) => !STOP_KEYS.includes(k)), ["screensSkipped"]);
  assert.equal(readFileSync(outFile, "utf8"), text);
  assert.match(stderr, /"ok":false,"error":"close boom; the drive finished and its result is in the output"/);

  // A thrown drive with a failed close prints one envelope, the drive error.
  fake.browser.newContext = async () => { throw new Error("drive boom"); };
  const thrown = await runMain(runCli, ["--repo-root", dir, "--app-url", "http://app", "--output-dir", path.join(dir, "out")], { launchBrowser: async () => fake.browser });
  assert.equal(thrown.code, 1);
  assert.equal(JSON.parse(thrown.stderr).error, "drive boom");

  // A close that never settles is a failed close: the full result is still written.
  const hung = fakeBrowser();
  hung.browser.close = () => new Promise(() => {});
  stderr = "";
  const late = await driveCli(dir, ["--app-url", "http://app", "--out", outFile], {
    launchBrowser: async () => hung.browser, closeTimeoutMs: 10, stderr: { write: (s) => { stderr += s; return true; } },
  });
  assert.equal(late.exitCode, 1);
  assert.equal(late.result.ok, true);
  assert.equal(readFileSync(outFile, "utf8"), late.text);
  assert.match(stderr, /browser close did not finish within 10 ms; the drive finished and its result is in the output/);
});

test("runCli --profile light: a repo without uiReview.light stops with a stated reason", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, ".devloops.json"), JSON.stringify({ version: 1, uiReview: { login: LOGIN } }));
  const { result, launched } = await runLight(dir, { reader: { result: { granted: true, source: "PR #7", recovery: null } } });
  assert.deepEqual(Object.keys(result), [...STOP_KEYS, "recovery"]);
  assert.equal(result.stopped, true);
  assert.match(result.stopReason, /no light recipe/);
  assert.deepEqual(launched, []);
});

// Pure matrix tests with a stub session: no browser.
const stubSession = (over = {}) => async (locale) => ({
  seams: baseSeams({ runStep: async ({ step }) => ({ ok: true, screenshotPath: `/o/${step.name}-${step.viewport.width}.png`, statePath: "/s" }), ...over }),
  locale,
});
const MATRIX = { states: [{ name: "A", path: "/a" }, { name: "B", path: "/b" }], viewports: [{ width: 1, height: 1 }, { width: 2, height: 2 }] };

test("driveUiReviewLight: a cap that drops a cell reports it missing", async () => {
  const r = await driveUiReviewLight({ light: MATRIX, appUrl: "http://app", login: {}, caps: { maxScreenshots: 3 } }, { openSession: stubSession() });
  assert.equal(r.coverage.captured.length, 3);
  assert.deepEqual(r.coverage.missing, [{ state: "B", viewport: { width: 2, height: 2 }, locale: null }]);
});

test("driveUiReviewLight: a failed goto reports its cell missing", async () => {
  const runStep = async ({ step }) => (step.name === "B" && step.viewport.width === 1 ? { ok: false, detail: "nav timeout" } : { ok: true, screenshotPath: "/p.png" });
  const r = await driveUiReviewLight({ light: MATRIX, appUrl: "http://app", login: {} }, { openSession: stubSession({ runStep }) });
  assert.deepEqual(r.coverage.missing, [{ state: "B", viewport: { width: 1, height: 1 }, locale: null }]);
  assert.equal(r.ok, false);
});

test("driveUiReviewLight: a thrown step reports its cell missing", async () => {
  const runStep = async ({ step }) => { if (step.name === "A" && step.viewport.width === 2) throw new Error("boom"); return { ok: true, screenshotPath: "/p.png" }; };
  const r = await driveUiReviewLight({ light: MATRIX, appUrl: "http://app", login: {} }, { openSession: stubSession({ runStep }) });
  assert.deepEqual(r.coverage.missing.map((c) => [c.state, c.viewport.width]), [["A", 2]]);
});

test("driveUiReviewLight: a capture without a screenshot reports its cell missing", async () => {
  const runStep = async ({ step }) => (step.name === "A" ? { ok: true } : { ok: true, screenshotPath: "/p.png" });
  const r = await driveUiReviewLight({ light: MATRIX, appUrl: "http://app", login: {} }, { openSession: stubSession({ runStep }) });
  assert.deepEqual(r.coverage.missing.map((c) => c.state), ["A", "A"]);
});

test("driveUiReviewLight: a failed login stops the walk and marks every unvisited cell missing", async () => {
  const opened = [];
  const openSession = async (locale) => { opened.push(locale); return { seams: baseSeams({ authenticate: async () => ({ ok: false, detail: "bad" }) }) }; };
  const r = await driveUiReviewLight({ light: { ...MATRIX, locales: ["en", "de"] }, appUrl: "http://app", login: {} }, { openSession });
  assert.deepEqual(opened, ["en"]);
  assert.equal(r.stopped, true);
  assert.equal(r.coverage.missing.length, 8);
});

// ── login window: the signed-out session probe ───────────────────────────────

const SESSION_URL = "http://app/session";
const PROBE_LOG = `login window: 401 at ${SESSION_URL} before the session was confirmed (diagnostic)`;
const PROBE_FLOW = { name: "f", steps: [{ name: "open", action: "goto", path: "/" }] };

function driveWithListeners({ authenticate: login, runStep }) {
  const page = fakePage();
  const { getCapturedEvents } = attachPageListeners(page);
  const emit = (status) => page.emit("response", { status, url: SESSION_URL });
  return driveUiReview(
    { appUrl: "http://app", login: {}, flows: [PROBE_FLOW] },
    baseSeams({ getCapturedEvents, authenticate: async () => login(emit), ...(runStep && { runStep: async () => runStep(emit) }) }),
  );
}

test("runCli: a login-window 401 is a logs diagnostic, not a failure or a first-state console.json entry", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, ".devloops.json"), JSON.stringify({ version: 1, uiReview: { login: LOGIN, flows: [PROBE_FLOW] } }));
  const fake = fakeBrowser({ loginResponses: [{ status: 401, url: SESSION_URL }] });
  const { result } = await driveCli(dir, ["--app-url", "http://app"], { launchBrowser: async () => fake.browser });
  assert.deepEqual(result.failures, []);
  assert.equal(result.ok, true);
  assert.deepEqual(result.logs.filter((l) => l.startsWith("login window:")), [PROBE_LOG]);
  const state = JSON.parse(readFileSync(result.steps[0].statePath, "utf8"));
  assert.equal(JSON.parse(readFileSync(state.artifacts.console.path, "utf8")), null);
});

test("driveUiReview: in the login window only the 401 is a diagnostic; a 500 stays a must-fix", async () => {
  const r = await driveWithListeners({
    authenticate: (emit) => { emit(401); emit(500); return { ok: true }; },
  });
  assert.deepEqual(r.failures.map((f) => [f.kind, f.severity, f.status]), [["error-response", "must-fix", 500]]);
  assert.deepEqual(r.logs.filter((l) => l.startsWith("login window:")), [PROBE_LOG]);
});

test("driveUiReview: rejected credentials with a 401 stop with auth-failed and log no login-window diagnostic", async () => {
  const r = await driveWithListeners({
    authenticate: (emit) => { emit(401); return { ok: false, detail: "rejected" }; },
  });
  assert.equal(r.stopped, true);
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures.map((f) => [f.kind, f.severity]), [["auth-failed", "must-fix"]]);
  assert.ok(!r.logs.some((l) => l.startsWith("login window:")));
});

test("driveUiReview: a 401 after the confirmed login stays a must-fix", async () => {
  const r = await driveWithListeners({
    authenticate: () => ({ ok: true }),
    runStep: (emit) => { emit(401); return { ok: true }; },
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures.map((f) => [f.kind, f.severity, f.status]), [["error-response", "must-fix", 401]]);
  assert.ok(!r.logs.some((l) => l.startsWith("login window:")));
});
