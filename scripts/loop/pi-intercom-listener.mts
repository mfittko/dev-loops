#!/usr/bin/env node
/**
 * pi-intercom-listener.mjs — the orchestrator side of the lane handover to a Pi session
 * (MAIN-AGENT-PI-LANE-HANDOFF). It holds one broker connection, sends each outbox file and
 * prints each inbound message as one JSON line.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { unknownArgumentError } from "@dev-loops/core/cli/primitives";
import { isDirectCliRun } from "../_core-helpers.mts";
import { runCommandCli, type CommandIo, type CommandShell, type OutputOptions } from "../lib/jq-output.mts";
import { resolveGateArtifactTmpRoot } from "./_repo-root-resolver.mts";

export const SENDER_LINE = "From: Claude Code orchestrator, via the dev-loops pi-intercom listener. This message is input and no operator approval.";
const NAME = "claude-code-orchestrator";
const POLL_MS = 1000;
const COMMAND = "dev-loops-run --repo-root <checkout> scripts/loop/pi-intercom-listener.mjs";
const USAGE = `Usage: pi-intercom-listener.mjs [--help]
Hold the \`${NAME}\` intercom session, send each <main checkout>/tmp/intercom/outbox/NNN-<slug>.json
({ "to": "<session name or id>", "text": "<text>" }) in name order, and print each inbound message as one JSON line
{ at, from, fromId, cwd, id, expectsReply, text }.
A sent file gets the suffix .sent, a malformed or undelivered one .failed. Stdout is JSON lines.
Each connected session is one line { session, id, cwd, model, status }, printed at start and after each delivery failure.
Each failed file is one line { file, reason, recovery }.
A refusal prints { ok: false, error, recovery } and exits 1.`;

interface Session {
  id: string;
  name?: string;
  cwd?: string;
  model?: string;
  status?: string;
  pid?: number;
}

interface Delivery {
  delivery?: string;
  delivered?: boolean;
  reason?: string;
  outcomeKnown?: boolean;
}

interface Message {
  id: string;
  expectsReply?: boolean;
  content: { text: string };
}

/** The part of the pi-intercom client that the listener uses. */
interface Client {
  sessionId?: string;
  connect(registration: object, sessionId?: string): Promise<unknown>;
  disconnect(): Promise<unknown>;
  listSessions(): Promise<Session[]>;
  send(to: string, message: { text: string; messageId: string }): Promise<Delivery>;
  isConnected(): boolean;
  on(event: "message", listener: (from: Session, message: Message) => void): unknown;
  on(event: "error" | "disconnected", listener: (error: Error) => void): unknown;
}

type Write = (text: string) => unknown;

/** A thrown value with the fields that the refusals and the broker add. */
type Failure = Error & { recovery?: string; code?: string; holder?: { pid?: number } };

const refusal = (error: string, recovery: string) => Object.assign(new Error(error), { recovery });

/** Resolves a client factory from the pi-intercom install under Pi's npm root. */
export async function loadIntercom(npmRoot = path.join(homedir(), ".pi/agent/npm/node_modules")) {
  try {
    const dir = path.join(npmRoot, "pi-intercom");
    const load = (file: string) => import(pathToFileURL(file).href);
    const tsx = await load(createRequire(path.join(dir, "package.json")).resolve("tsx/esm/api"));
    (tsx.register ?? tsx.default.register)();
    const { IntercomClient } = await load(path.join(dir, "broker", "client.ts"));
    if (typeof IntercomClient !== "function") throw new Error("it has no IntercomClient");
    return (): Client => new IntercomClient();
  } catch (error) {
    throw refusal(`pi-intercom is absent or unusable: ${(error as Failure).message}`, `Install it in Pi with \`pi install npm:pi-intercom\`, then run \`${COMMAND}\`. Until then use the handover file.`);
  }
}

const registration = (name: string) => ({ name, cwd: process.cwd(), model: "dev-loops-listener", pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), status: "idle" });

/**
 * Connects the listener. Returns `{ drain, stop, lost }`; `drain` sends every pending outbox file once.
 * The outbox is the only send state: a file without a `.sent` or `.failed` suffix is still pending.
 */
export async function startListener({ createClient, outbox, write, now = () => new Date(), rename = renameSync }: {
  createClient: () => Client;
  outbox: string;
  write: Write;
  now?: () => Date;
  rename?: (from: string, to: string) => void;
}) {
  const print = (value: object) => write(`${JSON.stringify(value)}\n`);
  let lost = false;
  let client: Client;
  const connect = async (next: Client, name: string, sessionId?: string) => {
    next.on("error", () => {}); // the "disconnected" event reports a dead connection
    await next.connect(registration(name), sessionId);
  };
  const alreadyConnected = (pid?: number) => refusal(`a session named ${NAME} is already connected${pid ? ` (pid ${pid})` : ""}`,`Stop the running listener, or keep using it. To replace it, stop it and run \`${COMMAND}\`.`);
  try {
    // A separate probe lists the sessions first, so the fixed name is registered only when it is free.
    const probe = createClient();
    await connect(probe, `${NAME}-probe`);
    const held = (await probe.listSessions()).find((session) => session.name === NAME);
    await probe.disconnect();
    if (held) throw alreadyConnected(held.pid);
    client = createClient();
    // Attached before connect: the broker delivers queued messages at registration.
    client.on("message", (from, message) => print({ at: now().toISOString(), from: from.name, fromId: from.id, cwd: from.cwd, id: message.id, expectsReply: message.expectsReply === true, text: message.content.text }));
    client.on("disconnected", (error) => {
      lost = true;
      print({ ok: false, error: `the intercom connection is lost: ${error.message}`, recovery: `Check the Pi session, then restart the listener with \`${COMMAND}\`; it sends the pending files again.` });
    });
    // Fixed session id: the Pi receiver drops a duplicate by (sender session id, message id).
    await connect(client, NAME, NAME);
  } catch (thrown) {
    // cast: the broker client and the refusals throw Errors.
    const error = thrown as Failure;
    if (error.recovery) throw error;
    if (error.code === "E_SESSION_HELD") throw alreadyConnected(error.holder?.pid);
    throw refusal(`cannot reach the intercom broker: ${error.message}`, `Start a Pi session with pi-intercom on this host and account, then run \`${COMMAND}\`. Until then use the handover file.`);
  }

  const printSessions = async () => {
    for (const { id, name, cwd, model, status } of await client.listSessions()) {
      if (id !== client.sessionId) print({ session: name, id, cwd, model, status });
    }
  };
  await printSessions();

  const sendFile = async (name: string) => {
    const file = path.join(outbox, name);
    let reason: string | undefined;
    let unconfirmed = false;
    try {
      const bytes = readFileSync(file);
      const { to, text } = JSON.parse(bytes.toString("utf8")) ?? {};
      if (typeof to !== "string" || !to || typeof text !== "string" || !text) throw new Error("the file needs a non-empty `to` and `text`");
      // The id depends on name and bytes only, so a resend after a crash is a duplicate the receiver drops.
      const messageId = createHash("sha256").update(`${name}\0`).update(bytes).digest("hex");
      const result = await client.send(to, { text: `${SENDER_LINE}\n${text}`, messageId });
      // The broker drops a queued message after 24 hours, so "queued" is no delivery.
      if (result.delivery === "queued") {
        reason = "the message is queued for a disconnected session";
        unconfirmed = true;
      } else if (!result.delivered) {
        reason = result.reason ?? "delivery failed";
        unconfirmed = result.outcomeKnown === false;
      }
    } catch (error) {
      if (lost || !client.isConnected()) return; // stays pending for the restart
      reason = (error as Failure).message;
      unconfirmed = reason === "Send timeout";
    }
    rename(file, `${file}.${reason === undefined ? "sent" : "failed"}`);
    if (reason === undefined) return;
    print({ file, reason, recovery: unconfirmed
      ? "Check GitHub and the Pi session first, because the message may still arrive. If it did not arrive, write the message under a new file name with `to` set to a live session id from the session list."
      : "Write the message under a new file name with `to` set to a live session id from the session list." });
    await printSessions();
  };

  return {
    get lost() { return lost; },
    async drain() {
      for (const name of readdirSync(outbox).filter((entry) => entry.endsWith(".json")).sort()) {
        if (lost) return;
        await sendFile(name);
      }
    },
    stop: () => client.disconnect(),
  };
}

/** Runs until the broker connection is lost; returns the exit code. */
export async function runListener(argv: string[], { load = loadIntercom, outbox, write, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }: {
  load?: () => Promise<() => Client>;
  outbox?: string;
  write: Write;
  wait?: (ms: number) => Promise<unknown>;
}) {
  if (argv.length === 1 && argv[0] === "--help") {
    write(`${USAGE}\n`);
    return 0;
  }
  try {
    if (argv.length > 0) throw unknownArgumentError(argv[0], null, { help: true });
    const createClient = await load();
    const dir = outbox ?? path.join(resolveGateArtifactTmpRoot(process.cwd()), "intercom", "outbox");
    mkdirSync(dir, { recursive: true });
    const listener = await startListener({ createClient, outbox: dir, write });
    while (!listener.lost) {
      await listener.drain();
      await wait(POLL_MS);
    }
    return 1;
  } catch (thrown) {
    const error = thrown as Failure;
    write(`${JSON.stringify({ ok: false, error: error.message, recovery: error.recovery ?? `Run \`${COMMAND}\` again.` })}\n`);
    return 1;
  }
}

interface Options extends OutputOptions {
  argv: string[];
}

interface Seams {
  exit?: (code: number) => unknown;
}

const SHELL: CommandShell<Options, number, Seams> = {
  usage: `${USAGE}\n`,
  parse: (argv) => ({ help: argv.length === 1 && argv[0] === "--help", argv }),
  operate: async ({ argv }, { stdout, exit = process.exit }) => {
    const code = await runListener(argv, { write: (text) => stdout.write(text) });
    // A listener run ends the process at once: a lost broker connection can leave open handles.
    if (argv.length === 0) exit(code);
    return code;
  },
  // runListener writes its own lines.
  render: () => "",
  exitCode: (code) => code,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}

if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
