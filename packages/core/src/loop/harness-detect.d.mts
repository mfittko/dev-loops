/** Types of `harness-detect.mjs`, which stays JavaScript because the Claude hooks copy it. */
export declare const CLAUDE_HARNESS_MARKER: "CLAUDECODE";
export declare function isClaudeHarness(env?: Record<string, string | undefined>): boolean;
export declare function resolveRuntimeHarness(env?: Record<string, string | undefined>): "claude" | "codex" | "pi";
