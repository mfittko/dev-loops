#!/usr/bin/env node
import { formatCliError, isDirectCliRun } from "../_core-helpers.mts";
import { loadCommentTrustConfigOrExit } from "../github/_comment-trust-config.mts";
import { parseInspectRunViewerCliArgs, USAGE } from "./inspect-run-viewer/cli.mts";
import {
  formatInspectRunViewerUrl,
  isMissingLsofError,
  listListeningPidsForPort,
  parseInspectRunViewerCliError,
} from "./inspect-run-viewer/listener.mts";
import { createInspectRunViewerServer, restartExistingPortListener } from "./inspect-run-viewer/server.mts";
import { renderInspectRunViewerHtml } from "./inspect-run-viewer/rendering.mts";
import { runCommandCli, type CommandIo, type CommandShell } from "../lib/jq-output.mts";
function normalizeRestartCapabilityError(error: unknown) {
  if (!isMissingLsofError(error)) {
    return error;
  }
  const parseFriendlyError = parseInspectRunViewerCliError(
    "--restart requires lsof/POSIX support; install lsof or rerun without --restart",
  );
  parseFriendlyError.cause = error;
  return parseFriendlyError;
}
export {
  createInspectRunViewerServer,
  formatInspectRunViewerUrl,
  listListeningPidsForPort,
  parseInspectRunViewerCliArgs,
  renderInspectRunViewerHtml,
  restartExistingPortListener,
};
// ponytail: lifetime timeout defaults to 8h so a forgotten direct-run viewer cannot leak indefinitely; callers pass lifetimeMs to override.
export const DEFAULT_SERVER_LIFETIME_MS = 8 * 60 * 60 * 1000;

// Wires signal handlers + a lifetime timeout so a directly-run viewer server is
// always torn down instead of leaking across sessions. Returns an idempotent
// teardown() that closes the server and detaches every handler it installed.
export function installServerTeardown(
  server: { close(): unknown },
  {
    signals = ["SIGINT", "SIGTERM"],
    lifetimeMs = DEFAULT_SERVER_LIFETIME_MS,
    onTeardown = () => {},
    processImpl = process,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  }: {
    signals?: string[];
    lifetimeMs?: number;
    onTeardown?: (reason: string) => void;
    processImpl?: {
      on(signal: string, listener: (signal: string) => void): unknown;
      removeListener(signal: string, listener: (signal: string) => void): unknown;
    };
    setTimeoutImpl?: (callback: () => void, ms: number) => any;
    clearTimeoutImpl?: (timer: any) => void;
  } = {},
) {
  let closed = false;
  let lifetimeTimer: any = null;

  const teardown = (reason = "teardown") => {
    if (closed) {
      return;
    }
    closed = true;
    if (lifetimeTimer !== null) {
      clearTimeoutImpl(lifetimeTimer);
      lifetimeTimer = null;
    }
    for (const signal of signals) {
      processImpl.removeListener(signal, signalHandler);
    }
    try {
      onTeardown(reason);
    } finally {
      server.close();
    }
  };

  function signalHandler(signal: string) {
    teardown(signal);
  }

  for (const signal of signals) {
    processImpl.on(signal, signalHandler);
  }

  if (Number.isFinite(lifetimeMs) && lifetimeMs > 0) {
    lifetimeTimer = setTimeoutImpl(() => teardown("lifetime-timeout"), lifetimeMs);
    // Do not let the teardown timer itself keep the event loop alive.
    if (typeof lifetimeTimer?.unref === "function") {
      lifetimeTimer.unref();
    }
  }

  return teardown;
}
type Options = ReturnType<typeof parseInspectRunViewerCliArgs>;

interface Seams {
  restartExistingPortListenerImpl?: (port: number) => unknown;
  loadTrustConfig?: () => unknown;
}

async function operate(options: Options, { restartExistingPortListenerImpl = restartExistingPortListener }: Seams) {
  if (options.restart) {
    try {
      await restartExistingPortListenerImpl(options.port);
    } catch (error) {
      throw normalizeRestartCapabilityError(error);
    }
  }
  const server = createInspectRunViewerServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, resolve);
  });
  installServerTeardown(server);
  return {
    ok: true,
    message: "read-only inspect-run dashboard started",
    scope: { repo: options.repo },
    url: formatInspectRunViewerUrl(options.host, options.port),
    reload: "manual",
  };
}

const SHELL: CommandShell<Options, object, Seams> = {
  usage: `${USAGE}\n`,
  parse: parseInspectRunViewerCliArgs,
  operate,
  // The server's adapter calls inspectRun in-process, so the loader of inspect-run.mjs never runs.
  loadTrust: (_options, { loadTrustConfig = () => loadCommentTrustConfigOrExit(undefined) }) => loadTrustConfig(),
  formatError: formatCliError,
};

export async function runCli(argv: string[], io?: CommandIo & Seams) {
  process.exitCode = await runCommandCli(SHELL, argv, io);
}
if (isDirectCliRun(import.meta.url)) void runCli(process.argv.slice(2));
