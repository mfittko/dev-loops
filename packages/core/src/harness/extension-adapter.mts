/**
 * Extension-surface harness adapter interface.
 *
 * Abstracts the *extension surface* that the dev-loops runtime uses today — process
 * execution, session lifecycle events, slash-command registration, and a UI surface —
 * so the extension is no longer bound directly to Pi's `ExtensionAPI`/`ExtensionContext`.
 *
 * This is distinct from the context seam in `./adapter.mts` (cwd/env/repo-root): that one
 * answers "where/how am I running"; this one answers "how do I talk to the harness".
 *
 * Concrete adapters (Pi, Claude, test) implement this so call sites stay harness-agnostic.
 * Keep it minimal — add a method only when a real call site needs it.
 */

export interface HarnessExecResult {
  /** Process exit code (undefined when killed). */
  code?: number;
  stdout?: string;
  stderr?: string;
  /** Whether the process was killed (e.g. timeout). */
  killed?: boolean;
}

export interface HarnessExecOptions {
  cwd?: string;
  /** Timeout in milliseconds. */
  timeout?: number;
}

export interface HarnessUi {
  notify: (message: string, level?: "info" | "warning" | "error") => void;
  setWidget: (key: string, lines: string[] | undefined, options?: object) => void;
  setStatus: (key: string, text: string | undefined) => void;
}

export interface HarnessContext {
  /** Working directory for the current invocation. */
  cwd: string;
  /** Whether an interactive UI surface is attached. */
  hasUI: boolean;
  /** UI operations for this invocation. */
  ui: HarnessUi;
  /** Optional: send a user-turn message into the harness (Pi extension only; absent in other harnesses). */
  sendUserMessage: ((message: string, options?: Record<string, unknown>) => unknown) | undefined;
  /** Optional: the calling session's effective system prompt (Pi extension only). */
  getSystemPrompt: (() => string) | undefined;
  /** Optional: the calling session's own id (Pi extension only). */
  getSessionId: (() => string) | undefined;
}

export type HarnessLifecycleEvent = "session_start" | "session_shutdown" | "tool_result" | "user_bash" | "agent_end" | "tool_call";

export interface HarnessCommandConfig {
  description: string;
  handler: (args: string | string[], ctx: HarnessContext) => unknown;
}

export interface ExtensionHarnessAdapter {
  exec: (command: string, options?: HarnessExecOptions) => Promise<HarnessExecResult>;
  on: (event: HarnessLifecycleEvent, handler: (event: unknown, ctx: HarnessContext) => unknown) => void;
  registerCommand: (name: string, config: HarnessCommandConfig) => void;
}

const REQUIRED_METHODS = ["exec", "on", "registerCommand"] as const;

/**
 * Validate and freeze an extension-surface harness-adapter implementation.
 *
 * @param {Partial<ExtensionHarnessAdapter>} impl
 * @returns {ExtensionHarnessAdapter}
 */
export function createExtensionHarnessAdapter(impl: Partial<ExtensionHarnessAdapter>): Readonly<ExtensionHarnessAdapter> {
  if (!impl || typeof impl !== "object") {
    throw new TypeError("createExtensionHarnessAdapter: impl must be an object");
  }

  for (const method of REQUIRED_METHODS) {
    if (typeof impl[method] !== "function") {
      throw new TypeError(`createExtensionHarnessAdapter: missing required method "${method}"`);
    }
  }

  // cast: the frozen object holds each member of ExtensionHarnessAdapter.
  return Object.freeze({
    exec: impl.exec,
    on: impl.on,
    registerCommand: impl.registerCommand,
  }) as Readonly<ExtensionHarnessAdapter>;
}
