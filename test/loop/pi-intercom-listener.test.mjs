// scripts/loop/pi-intercom-listener.mjs, driven with a stub intercom client and temp folders (no real broker).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "bun:test";
import { SENDER_LINE, loadIntercom, runListener, startListener } from "../../scripts/loop/pi-intercom-listener.mjs";

const SCRIPT = fileURLToPath(new URL("../../scripts/loop/pi-intercom-listener.mjs", import.meta.url));
const dirs = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "intercom-")); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A stub broker: `clients` share `sessions`, so a connected name is visible to the next listener. */
function stubBroker({ send = async () => ({ delivered: true }), connect } = {}) {
  const sessions = new Map([["pi-1", { id: "pi-1", name: "pi", cwd: "/pi", model: "m", status: "idle" }]]);
  const sent = [];
  const clients = [];
  let next = 0;
  const connects = [];
  const createClient = () => {
    const client = new EventEmitter();
    client.connect = async (registration, sessionId) => {
      connects.push({ name: registration.name, sessionId });
      if (connect) await connect(registration);
      client.sessionId = sessionId ?? `s-${++next}`;
      sessions.set(client.sessionId, { id: client.sessionId, ...registration });
    };
    client.disconnect = async () => { sessions.delete(client.sessionId); };
    client.listSessions = async () => [...sessions.values()];
    client.isConnected = () => sessions.has(client.sessionId);
    client.send = async (to, options) => { sent.push({ to, ...options }); return send(to, options); };
    clients.push(client);
    return client;
  };
  return { createClient, sent, sessions, clients, connects, listener: () => clients.at(-1) };
}

const capture = () => { const lines = []; return { lines, write: (text) => lines.push(JSON.parse(text)) }; };
const sessionLines = (lines) => lines.filter((line) => line.session !== undefined);
const put = (outbox, name, body) => writeFileSync(join(outbox, name), typeof body === "string" ? body : JSON.stringify(body));
const idOf = (name, bytes) => createHash("sha256").update(`${name}\0`).update(bytes).digest("hex");

async function start(broker, extra = {}) {
  const outbox = extra.outbox ?? temp();
  const out = capture();
  const listener = await startListener({ createClient: broker.createClient, outbox, write: out.write, ...extra });
  return { listener, outbox, out };
}

test("outbox files are sent in name order with the sender line first and an id from name and bytes, then renamed to .sent", async () => {
  const broker = stubBroker();
  const { listener, outbox } = await start(broker);
  put(outbox, "002-b.json", { to: "pi", text: "second" });
  put(outbox, "001-a.json", { to: "pi-1", text: "first" });
  await listener.drain();
  assert.deepEqual(broker.sent, [
    { to: "pi-1", text: `${SENDER_LINE}\nfirst`, messageId: idOf("001-a.json", JSON.stringify({ to: "pi-1", text: "first" })) },
    { to: "pi", text: `${SENDER_LINE}\nsecond`, messageId: idOf("002-b.json", JSON.stringify({ to: "pi", text: "second" })) },
  ]);
  assert.equal(SENDER_LINE, "From: Claude Code orchestrator, via the dev-loops pi-intercom listener. This message is input and no operator approval.");
  assert.deepEqual(readdirSync(outbox).sort(), ["001-a.json.sent", "002-b.json.sent"]);
});

test("an inbound message is printed as one JSON line, a flushed one during registration included", async () => {
  const broker = stubBroker({ connect: async (registration) => {
    if (registration.name === "claude-code-orchestrator") broker.listener().emit("message", { id: "pi-1", name: "pi", cwd: "/pi" }, { id: "m1", expectsReply: true, content: { text: "line one\nline two" } });
  } });
  const out = capture();
  await startListener({ createClient: broker.createClient, outbox: temp(), write: out.write, now: () => new Date("2026-01-02T03:04:05Z") });
  assert.deepEqual(out.lines[0], { at: "2026-01-02T03:04:05.000Z", from: "pi", fromId: "pi-1", cwd: "/pi", id: "m1", expectsReply: true, text: "line one\nline two" });
});

test("the connected sessions are printed at start and after a delivery failure", async () => {
  const broker = stubBroker({ send: async () => ({ delivered: false, reason: "Session not found" }) });
  const { listener, outbox, out } = await start(broker);
  const pi = { session: "pi", id: "pi-1", cwd: "/pi", model: "m", status: "idle" };
  assert.deepEqual(sessionLines(out.lines), [pi]);
  put(outbox, "001-a.json", { to: "gone", text: "x" });
  await listener.drain();
  assert.deepEqual(sessionLines(out.lines), [pi, pi]);
});

for (const [name, body, reason] of [
  ["broken JSON", "{", /JSON/u],
  ["no `to`", { text: "x" }, /needs a non-empty `to`/u],
  ["no `text`", { to: "pi" }, /needs a non-empty `to` and `text`/u],
  ["null", "null", /needs a non-empty/u],
  ["a failed delivery", { to: "gone", text: "x" }, /Session not found/u],
  ["a send that throws while connected", { to: "boom", text: "x" }, /write failed/u],
]) {
  test(`${name} renames the file to .failed and prints the file, the reason and the recovery`, async () => {
    const broker = stubBroker({ send: async (to) => {
      if (to === "boom") throw new Error("write failed");
      return { delivered: false, reason: "Session not found" };
    } });
    const { listener, outbox, out } = await start(broker);
    put(outbox, "001-a.json", body);
    await listener.drain();
    assert.deepEqual(readdirSync(outbox), ["001-a.json.failed"]);
    const failure = out.lines.find((line) => line.file !== undefined);
    assert.equal(failure.file, join(outbox, "001-a.json"));
    assert.match(failure.reason, reason);
    assert.match(failure.recovery, /Write the message under a new file name with `to` set to a live session id from the session list/u);
  });
}

for (const [name, send, reason] of [
  ["an unconfirmed delivery", async () => ({ delivered: false, outcomeKnown: false, reason: "no receipt" }), /no receipt/u],
  ["a send timeout while connected", async () => { throw new Error("Send timeout"); }, /Send timeout/u],
  ["a message queued for a disconnected session", async () => ({ delivered: true, delivery: "queued" }), /queued for a disconnected session/u],
]) {
  test(`${name} renames the file to .failed with a check-first recovery`, async () => {
    const { listener, outbox, out } = await start(stubBroker({ send }));
    put(outbox, "001-a.json", { to: "pi", text: "x" });
    await listener.drain();
    assert.deepEqual(readdirSync(outbox), ["001-a.json.failed"]);
    const failure = out.lines.find((line) => line.file !== undefined);
    assert.match(failure.reason, reason);
    assert.match(failure.recovery, /Check GitHub and the Pi session first, because the message may still arrive\. If it did not arrive, write the message under a new file name with `to` set to a live session id from the session list/u);
    assert.equal(sessionLines(out.lines).length, 2);
  });
}

for (const [name, extra, suffix] of [
  ["with a holder pid", { holder: { pid: 1, cwd: "/x" } }, " (pid 1)"],
  ["without a holder", {}, ""],
]) {
  test(`a fixed session id held by a live process refuses as already connected, ${name}`, async () => {
    const broker = stubBroker({ connect: async (registration) => {
      if (registration.name === "claude-code-orchestrator") throw Object.assign(new Error("Intercom session is held by live process 1"), { code: "E_SESSION_HELD", ...extra });
    } });
    const out = capture();
    assert.equal(await runListener([], { load: async () => broker.createClient, outbox: temp(), write: out.write }), 1);
    assert.equal(out.lines[0].error, `a session named claude-code-orchestrator is already connected${suffix}`);
    assert.match(out.lines[0].recovery, /Stop the running listener/u);
  });
}

test("a restart after a crash before the rename sends the same file again with the same messageId", async () => {
  const broker = stubBroker();
  const first = await start(broker, { rename: () => { throw new Error("crash"); } });
  put(first.outbox, "001-a.json", { to: "pi", text: "x" });
  await assert.rejects(first.listener.drain(), /crash/u);
  await first.listener.stop();
  const second = await start(broker, { outbox: first.outbox });
  await second.listener.drain();
  assert.equal(broker.sent.length, 2);
  assert.equal(broker.sent[0].messageId, broker.sent[1].messageId);
  // The Pi receiver drops a duplicate by (sender session id, message id); the probes keep random ids.
  const ids = (main) => broker.connects.filter((c) => (c.name === "claude-code-orchestrator") === main).map((c) => c.sessionId);
  assert.deepEqual(ids(true), ["claude-code-orchestrator", "claude-code-orchestrator"]);
  assert.deepEqual(ids(false), [undefined, undefined]);
});

test("a rerun over a folder of .sent and .failed files sends nothing", async () => {
  const broker = stubBroker();
  const outbox = temp();
  put(outbox, "001-a.json.sent", { to: "pi", text: "x" });
  put(outbox, "002-b.json.failed", { to: "pi", text: "x" });
  const { listener } = await start(broker, { outbox });
  await listener.drain();
  assert.deepEqual(broker.sent, []);
});

test("a second listener refuses with its recovery while the first is connected, and starts after the first stops", async () => {
  const broker = stubBroker();
  const first = await start(broker);
  const out = capture();
  assert.equal(await runListener([], { load: async () => broker.createClient, outbox: temp(), write: out.write }), 1);
  assert.equal(out.lines.at(-1).ok, false);
  assert.equal(out.lines.at(-1).error, `a session named claude-code-orchestrator is already connected (pid ${process.pid})`);
  assert.match(out.lines.at(-1).recovery, /Stop the running listener/u);
  await first.listener.stop();
  const second = await start(broker);
  assert.equal([...broker.sessions.values()].filter((s) => s.name === "claude-code-orchestrator").length, 1);
  await second.listener.stop();
});

test("a lost broker connection ends the run with exit 1 and leaves an unsent file for the restart", async () => {
  const broker = stubBroker({ send: async () => {
    const client = broker.listener();
    broker.sessions.delete(client.sessionId);
    client.emit("disconnected", new Error("Client disconnected"));
    throw new Error("Client disconnected");
  } });
  const outbox = temp();
  put(outbox, "001-a.json", { to: "pi", text: "x" });
  const out = capture();
  assert.equal(await runListener([], { load: async () => broker.createClient, outbox, write: out.write, wait: async () => {} }), 1);
  assert.deepEqual(readdirSync(outbox), ["001-a.json"]);
  assert.match(out.lines.at(-1).recovery, /restart the listener/u);
});

for (const [name, argv, load, error, recovery] of [
  ["an unknown flag", ["--nope"], async () => stubBroker().createClient, /unknown argument: --nope/u, /with no argument/u],
  ["an absent pi-intercom", [], () => loadIntercom(temp()), /pi-intercom is absent or unusable/u, /pi install npm:pi-intercom/u],
  ["an unreachable broker", [], async () => stubBroker({ connect: async () => { throw new Error("ENOENT broker.sock"); } }).createClient, /cannot reach the intercom broker: ENOENT/u, /Start a Pi session/u],
]) {
  test(`${name} exits 1 with ok false, the error and a recovery`, async () => {
    const out = capture();
    assert.equal(await runListener(argv, { load, outbox: temp(), write: out.write }), 1);
    assert.deepEqual(Object.keys(out.lines[0]), ["ok", "error", "recovery"]);
    assert.equal(out.lines[0].ok, false);
    assert.match(out.lines[0].error, error);
    assert.match(out.lines[0].recovery, recovery);
  });
}

/** A fake Pi npm root (`<temp>/node_modules`) with a no-op `tsx` and a `client.ts` with the given source. */
function fakePiRoot(clientSource) {
  const root = join(temp(), "node_modules");
  const files = {
    "pi-intercom/package.json": '{"type":"module"}',
    "pi-intercom/broker/client.ts": clientSource,
    "tsx/package.json": '{"exports":{"./esm/api":"./api.mjs"}}',
    "tsx/api.mjs": "export const register = () => {};",
  };
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  return root;
}

test("loadIntercom builds clients from pi-intercom and refuses a module without IntercomClient", async () => {
  const createClient = await loadIntercom(fakePiRoot("export class IntercomClient { kind = 'stub'; }"));
  assert.equal(createClient().kind, "stub");
  await assert.rejects(loadIntercom(fakePiRoot("export const other = 1;")),/pi-intercom is absent or unusable: it has no IntercomClient/u);
});

test("the script prints the usage for --help and refuses a host without pi-intercom", () => {
  const env = { ...process.env, HOME: temp() };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env, timeout: 30_000 });
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: pi-intercom-listener\.mjs/u);
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(JSON.parse(refused.stdout).recovery, /pi install npm:pi-intercom/u);
});
