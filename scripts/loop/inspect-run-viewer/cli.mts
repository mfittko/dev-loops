import { USAGE } from "./constants.mts";
import { DEFAULT_HOST, DEFAULT_PORT, normalizeCliRepoOption, parseInspectRunViewerCliError } from "./listener.mts";
import { parseCommandArgs } from "../../_cli-primitives.mts";

function parsePort(rawPort: string) {
  if (!/^\d+$/.test(rawPort)) {
    throw parseInspectRunViewerCliError("--port must be a positive integer");
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw parseInspectRunViewerCliError("--port must be between 1 and 65535");
  }
  return port;
}

function parseHost(rawHost: string) {
  const host = rawHost.trim();
  if (host.length === 0) {
    throw parseInspectRunViewerCliError("--host must not be empty");
  }
  if (/^\[[^\]]+\]$/.test(host)) {
    return host.slice(1, -1);
  }
  return host;
}

function isLoopbackHost(host: string) {
  return host === "localhost"
    || host === "::1"
    || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function parseInspectRunViewerCliArgs(argv: string[]) {
  const options: {
    help: boolean;
    repo?: string;
    host: string;
    port: number;
    steeringStateFile?: string;
    copilotInputPath?: string;
    reviewerInputPath?: string;
    allowNonLocalhost: boolean;
    restart: boolean;
  } = {
    help: false,
    repo: undefined,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    steeringStateFile: undefined,
    copilotInputPath: undefined,
    reviewerInputPath: undefined,
    allowNonLocalhost: false,
    restart: false,
  };

  const { host, port, copilotInput, reviewerInput, ...parsed } = parseCommandArgs<{ help?: boolean; repo?: string; host?: string; port?: string; allowNonLocalhost?: boolean; restart?: boolean; steeringStateFile?: string; copilotInput?: string; reviewerInput?: string }>(argv, {
    help: { type: "boolean", short: "h", inline: "refuse" },
    repo: { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    "allow-non-localhost": { type: "boolean", inline: "ignore" },
    restart: { type: "boolean", inline: "ignore" },
    "steering-state-file": { type: "string" },
    "copilot-input": { type: "string" },
    "reviewer-input": { type: "string" },
  }, parseInspectRunViewerCliError, { positionalLabel: null });
  Object.assign(options, parsed, { copilotInputPath: copilotInput, reviewerInputPath: reviewerInput });

  if (!options.help) {
    if (host !== undefined) options.host = parseHost(host);
    if (port !== undefined) options.port = parsePort(port);
    options.repo = options.repo === undefined ? undefined : normalizeCliRepoOption(options.repo);
    if (!options.allowNonLocalhost && !isLoopbackHost(options.host)) {
      throw parseInspectRunViewerCliError("--host must stay on localhost/loopback unless --allow-non-localhost is set");
    }
  }

  return options;
}

export { USAGE };
