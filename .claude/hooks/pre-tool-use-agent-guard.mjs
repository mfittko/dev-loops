#!/usr/bin/env node
/**
 * PreToolUse Agent/Task dispatch guard (GATE-EXEC-GATE-COORDINATOR, ADRs 0112 and 3876).
 *
 * Always on. Callers whose `agent_type` is `dev-loop` or `gate-coordinator` are constrained.
 * The main session (no `agent_type`) is constrained too: it may not dispatch a `review` or
 * `judge` whose prompt pulls a gate work order. The decision lives in the pure
 * `decideAgentDispatch` decider.
 */
import { decideAgentDispatch } from "./_hook-decisions.mjs";
import { resolveIndexedWorkOrderRef } from "./_fixer-grants.mjs";
import { readHookInput, emitDeny, emitAllow, denyOnThrow } from "./_hook-io.mjs";

denyOnThrow();

const input = readHookInput();
const prompt = input?.tool_input?.prompt ?? null;
// The short judge pointer carries no ref: resolve its identity through the execution index of every checkout (ADR 0267),
// or, for a pointer with a launcher root, through the index under that root.
// A loose shape match: decideAgentDispatch validates the exact pointer.
const judgeMatch = typeof prompt === "string" ? /(?:--repo-root (\/[\w.\/-]+) )?scripts\/github\/pull-work-order\.mjs (j[\w-]+)`/.exec(prompt) : null;
const judgeIdentity = judgeMatch?.[2] ?? null;
const decision = decideAgentDispatch({
  callerAgentType: typeof input?.agent_type === "string" ? input.agent_type : null,
  targetAgentType: input?.tool_input?.subagent_type ?? null,
  prompt,
  judgeWorkOrderRef: judgeIdentity ? resolveIndexedWorkOrderRef(judgeIdentity, typeof input?.cwd === "string" && input.cwd ? input.cwd : process.cwd(), judgeMatch[1] ?? null) : null,
  agentOverrides: process.env.DEVLOOPS_AGENT_OVERRIDES ?? null,
});
if (decision.decision === "deny") emitDeny(decision.reason);
emitAllow();
