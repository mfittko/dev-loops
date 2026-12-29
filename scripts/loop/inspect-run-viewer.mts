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
export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    restartExistingPortListenerImpl = restartExistingPortListener,
  } = {},
) {
  const options = parseInspectRunViewerCliArgs(argv);
  if (options.help) {
    stdout.write(`${USAGE}\n`);
    return null;
  }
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
  stdout.write(
    `${JSON.stringify({
      ok: true,
      message: "read-only inspect-run dashboard started",
      scope: { repo: options.repo },
      url: formatInspectRunViewerUrl(options.host, options.port),
      reload: "manual",
    })}\n`,
  );
  return server;
}
if (isDirectCliRun(import.meta.url)) {
  loadCommentTrustConfigOrExit(undefined, () => parseInspectRunViewerCliArgs(process.argv.slice(2)).help); // the server's adapter calls inspectRun in-process, so the direct-run loader of inspect-run.mjs never runs
  runCli()
    .then((server) => {
      if (server) {
        installServerTeardown(server);
      }
    })
    .catch((error) => {
      process.stderr.write(`${formatCliError(error)}\n`);
      process.exitCode = 1;
    });
}
