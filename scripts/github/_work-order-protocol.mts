/**
 * Role-independent work-order pull protocol (ADR 0106).
 *
 * One canonical serializer, one compact dispatch envelope, one role-keyed
 * reader and one receipt primitive for every worker role. Role behavior (where
 * a role's emitted work orders live, when a round is stale, what a valid
 * payload is) lives in a registered role adapter, never here.
 *
 * `workOrderDigest` / `canonicalizeWorkOrder` live in @dev-loops/core/loop/work-order-digest
 * (vendored into the Claude hooks) and are re-exported here. `materializationHash` is the
 * sha256 of the exact local work-order bytes.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveScriptPath } from "../lib/command-routes.mts";
import { TOOLCHAIN_ROOT, resolveGateArtifactTmpRoot, resolveRepoRoot } from "../loop/_repo-root-resolver.mts";
import { shellQuote } from "../_cli-primitives.mts";
import { writeJson } from "@dev-loops/core/loop/phase-files";
import { sha256Hex } from "@dev-loops/core/loop/sha256";
import { DISPATCH_POINTER_MAX_BYTES, EXECUTION_IDENTITY_RE, IDENTITY_ROLES, executionIndexPath, workOrderDigest } from "@dev-loops/core/loop/work-order-digest";
import { WORKER_CONTEXT_ROLES } from "@dev-loops/core/claude/hook-decisions";

export { DISPATCH_POINTER_MAX_BYTES, EXECUTION_IDENTITY_RE, canonicalizeWorkOrder, executionIndexPath, workOrderDigest } from "@dev-loops/core/loop/work-order-digest";

export const materializationHash = sha256Hex;
export const EMITTED_WORKER_ROLES = Object.freeze([...WORKER_CONTEXT_ROLES, "refiner"]);

// The role template holds no checkout path (ADR 2482): the contracts resolve against the `roleTemplate.toolchainRoot` of the execution context (an absolute path outside the digest); a lookup has no context and prints the same root as its `toolchainRoot:` line.
export const TEMPLATE_WORKER_RULES = `## Worker rules

- Before drafting or revising GitHub prose, including findings or replies someone else will post, read and apply the GitHub prose contract at \`<toolchainRoot>/skills/docs/github-prose.md\`.
- Parse JSON with \`jq\` (when your role's Bash allowlist permits it) or a tool's \`--jq\` flag. Never run an inline interpreter (\`node -e\`, \`python3 -c\`, a heredoc interpreter). A scratch \`.mjs\`, \`.py\` or \`.sh\` script run in place of a denied command counts as an inline interpreter (\`OPS-NO-INLINE-INTERPRETER\`).
- Write repository files and JSON outputs only with the file-write and file-edit tools, and only when your role writes files; a coordinator delegates edits. Never write a repository file with a redirect, \`tee\`, \`sed -i\` or \`perl -i\` (\`OPS-EDITOR-TOOL-WRITES\`).
- Never run \`git stash\` (\`WORKTREE-NO-STASH\`).
- Never wait with \`sleep\`, a poll loop or a backgrounded probe. Use the bounded foreground probe, or a harness background command awaited through its exit notification (\`COPILOT-FOLLOWUP-WAIT-TOOLS\`).
- Run dev-loops scripts as \`dev-loops-run --repo-root <checkout> <path>\` with no \`cd\` prefix (\`WORKTREE-SCRIPT-LAUNCHER-CWD\`). Run a script of any other repository through its package script or test runner. A command that this work order spells out runs exactly as written. The contracts live under \`skills/docs/\` of the \`roleTemplate.toolchainRoot\` of your execution context, or the \`toolchainRoot:\` line of a template lookup (\`<toolchainRoot>\`). Never search for them with \`find /\`.
- When your role runs tests, a test name filter holds no \`gh\` word: use another part of the test name, or run the whole test file.
- On a denial whose text ends with a \`policy-hook:\` line, run the named compliant form once, only when your role permits that action. On any other denial, stop and report the denial verbatim. The stop applies to an optional check as well (\`OPS-POLICY-HOOK-DENIAL-RECOVERABLE\`).`;

// Under the 600 s DEV-LOOP-PROBE-TIMEOUT-CEILING; wait-pr-checks caps each call at WAIT_CAP_MS and returns `pending` (issue 3099).
export const DELIVERY_WAIT_SECONDS = 540;

/** The full-phase fixer join report (ADR 0223): published once per successful step-6 run, last, by verify-fixer-disposition --report-path. */
export const fixerReportPath = (outputRef: string) => `${outputRef}.report`;

/** The pin of a stored role template in a work order. */
export interface RoleTemplatePin { role: string; path: string; digest: string; keys?: string[]; root?: string }
/** The identity of one emitted unit. */
export interface UnitIdentity { executionIdentity: string; workOrderRef: string; workOrderDigest: string; emitterRoot?: string }

// The compact dispatch envelope, the ONLY text relayed to a worker: a self-describing pull instruction
// (a lagging agent definition still pulls), never task prose. The execution identity and the checkout root are the only interpolated values; the identity must match EXECUTION_IDENTITY_RE and the safe root check keeps the root inert.
// The pointer carries the execution identity alone (ADR 0115); the pull resolves the ref and digest through the execution index.
// With the round's tmp root the pointer names its checkout (`--repo-root`), so a pull from another repository finds the index entry.
// The safe root check must agree with the hook's isRootPullLineWithIndexEntry (packages/core/src/claude/hook-decisions.mjs): an absolute path of ASCII letters, digits and `. _ / -`, no `..`.
const isSafeRoot = (root: string) => /^\/[\w./-]+$/.test(root) && !root.includes("..");
/** The checkout root a pointer names with `--repo-root` for the round's `tmpRoot`, or null when the pointer is the plain launcher. */
export const pointerRoot = (tmpRoot: string | null | undefined) => {
  const root = tmpRoot && path.basename(tmpRoot) === "tmp" ? path.dirname(tmpRoot) : null;
  return root !== null && isSafeRoot(root) ? root : null;
};
const launcherFor = (root: string | null | undefined) => (root ? `dev-loops-run --repo-root ${root}` : "dev-loops-run");
export function buildDispatchPointer({ workOrderRef, executionIdentity, tmpRoot }: { workOrderRef: string; executionIdentity: string; tmpRoot?: string | null }) {
  if (!EXECUTION_IDENTITY_RE.test(executionIdentity)) throw new Error(`execution identity ${JSON.stringify(executionIdentity)} does not match EXECUTION_IDENTITY_RE`);
  const text = `Run \`${launcherFor(pointerRoot(tmpRoot))} scripts/github/pull-work-order.mjs ${executionIdentity}\`; follow its printed work order exactly. Exit 1: report its JSON verbatim, stop.`;
  const bytes = Buffer.byteLength(text);
  if (bytes > DISPATCH_POINTER_MAX_BYTES) throw new Error(`dispatch envelope for ${workOrderRef} is ${bytes} bytes, over DISPATCH_POINTER_MAX_BYTES ${DISPATCH_POINTER_MAX_BYTES}`);
  return text;
}

/**
 * The bound template pull line for the pin `roleTemplate: { role, path, digest, keys?, root? }` of a stored template (`path` and
 * `root` are absolute, so the work-order digest leaves them out). The emitter writes this exact line, so no agent copies an
 * identifier by hand. A render without an execution identity (a unit test of the renderer) names the placeholder.
 */
export const templatePullLine = (pin: Pick<RoleTemplatePin, "role" | "root">, executionIdentity = "<executionIdentity>") => `${launcherFor(pin.root)} scripts/github/pull-work-order.mjs --role ${pin.role} ${executionIdentity}`;

/** The first required read of a context (ADR 2482): the bound template pull line. An order that pins no template renders nothing. */
export const renderTemplatePullRead = (pin: Pick<RoleTemplatePin, "role" | "root"> | null | undefined, executionIdentity?: string) => (pin ? `## First required read

Before any other read or step, run \`${templatePullLine(pin, executionIdentity)}\` once and follow the role template it prints together with this context. Run it alone, with no redirect or pipe.

` : "");

/** A keyed template section (ADR 2482): `<!-- section: KEY -->` to `<!-- /section -->`, printed only when the context names KEY. `KEY` may list alternatives joined by `|`. */
// The one marker grammar: this filter and the marker check of _role-template.mjs both build on these two sources.
export const SECTION_OPEN = String.raw`<!-- section: (\S+) -->\n`;
export const SECTION_CLOSE = String.raw`<!-- \/section -->`;
export const REVIEWER_WORK_ORDER_MAX_BYTES = 30 * 1024;
const SECTION_RE = new RegExp(`${SECTION_OPEN}([\\s\\S]*?)${SECTION_CLOSE}\\n?`, "g");
export const filterTemplateSections = (text: string, keys: readonly string[] = []) => text.replace(SECTION_RE, (_, key: string, body: string) => (key.split("|").some((alternative) => keys.includes(alternative)) ? body : ""));

/**
 * Publish one emitted unit (the last step of an emission, after its context is on disk): write its execution index entry
 * and return the compact dispatch pointer.
 */
export async function publishExecution({ tmpRoot, identity }: { tmpRoot: string; identity: UnitIdentity }) {
  const dispatchPrompt = buildDispatchPointer({ ...identity, tmpRoot });
  await writeExecutionIndex(tmpRoot, identity);
  return dispatchPrompt;
}

// The one dispatch-adapter table (ADR 2482): each role names the agent a harness launches; a role without an entry has no agent definition.
const DISPATCH_AGENTS: Record<string, string> = { review: "review", judge: "judge", fixer: "fixer", coordinator: "dev-loop", "gate-coordinator": "gate-coordinator", ...Object.fromEntries(EMITTED_WORKER_ROLES.map((role: string) => [role, role])) };
const IDENTITY_PREFIX_OF = Object.fromEntries(Object.entries(IDENTITY_ROLES).map(([prefix, role]) => [role, prefix]));
export const DISPATCH_HARNESSES = ["claude", "pi", "codex"];

/** The Claude agent type: repo-local in a dev-loops source checkout, else the plugin's. A launcher-rendered override (DEVLOOPS_AGENT_OVERRIDES) is always bare (ADR 0267). */
export function claudeAgentType(agent: string, cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env) {
  if ((env.DEVLOOPS_AGENT_OVERRIDES ?? "").split(",").map((name) => name.trim()).includes(agent)) return agent;
  const root = resolveRepoRoot(cwd);
  try {
    if (existsSync(path.join(root, "scripts")) && JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name === "dev-loops") return agent;
  } catch { /* not a source checkout */ }
  return `dev-loops:${agent}`;
}

/** The Claude agent types a gate coordinator dispatches its round children as in `cwd` (the context carries them, so the template names no checkout rule). */
export const gateChildAgentTypes = (cwd?: string) => ({ review: claudeAgentType("review", cwd), judge: claudeAgentType("judge", cwd) });

/** The agent a harness launches for `role`. Any role or harness without an adapter refuses with `unsupported_adapter`, never a prose fallback. */
export function assertDispatchAdapter(role: string | undefined, harness: string | undefined) {
  // cast (`role!`, `harness!`): a missing value is in no table, so it refuses.
  const agent = Object.hasOwn(DISPATCH_AGENTS, role!) ? DISPATCH_AGENTS[role!] : null;
  if (!agent || !DISPATCH_HARNESSES.includes(harness!)) {
    throw new WorkOrderRefusal("unsupported_adapter", `harness ${JSON.stringify(harness)} has no ${role} dispatch adapter; supported: ${agent ? DISPATCH_HARNESSES.join(", ") : "none (the role has no agent definition)"}`, false, agent ? `operator: rerun the emitter with --harness ${DISPATCH_HARNESSES.join(", ")} (one of them)` : `operator: dispatch a role that has an agent definition; the ${role} role has none`);
  }
  return agent;
}

/** The harness payload for one dispatch pointer. `unit` names the PR in the Claude description, which the agent row hook reads. */
export function buildDispatchPayload({ role, harness, prompt, cwd = process.cwd(), executionIdentity, model = null, unit = null }: { role?: string; harness?: string; prompt: string; cwd?: string; executionIdentity?: string; model?: string | null; unit?: string | null }) {
  const agent = assertDispatchAdapter(role, harness)!; // cast: it returns an agent or throws.
  if (harness === "claude") return { subagent_type: claudeAgentType(agent, cwd), description: `${role} ${unit ?? "work order"}`, prompt, ...(model ? { model } : {}) };
  if (harness === "pi") return { agent, task: prompt, ...(model ? { model } : {}) };
  const prefix = IDENTITY_PREFIX_OF[role!]; // cast: the adapter check above refused a missing role.
  if (typeof executionIdentity !== "string" || !new RegExp(`^${prefix}\\d+-[0-9a-f]{8}$`).test(executionIdentity)) {
    throw new WorkOrderRefusal("invalid_execution_identity", `Codex ${role} execution identity must match ${prefix}<digits>-<8 lowercase hex>`, false, "operator: re-run the emitter for this unit and dispatch the execution identity it prints");
  }
  // Codex refuses a hyphen in a task name.
  return { task_name: `${role}_${executionIdentity}`.replaceAll("-", "_"), message: prompt, fork_turns: "none" };
}

/** Refuse a dispatch payload that is not exactly the adapter payload for the unit's pointer (same keys, same values). */
export function assertDispatchPayload({ role, harness, payload, identity, cwd, model = null, tmpRoot, unit = null }: { role: string; harness: string; payload: Record<string, unknown> | null | undefined; identity: UnitIdentity; cwd?: string; model?: string | null; tmpRoot?: string | null; unit?: string | null }) {
  const expected = buildDispatchPayload({ role, harness, prompt: buildDispatchPointer({ ...identity, tmpRoot }), cwd, executionIdentity: identity.executionIdentity, model, unit });
  const keys = Object.keys(expected);
  // cast: `keys` are the own keys of `expected`, and a missing payload fails the length test first.
  if (Object.keys(payload ?? {}).length !== keys.length || keys.some((key) => !Object.hasOwn(payload!, key) || payload![key] !== (expected as Record<string, unknown>)[key])) {
    throw new WorkOrderRefusal("dispatch_payload_mismatch", `the ${harness} ${role} dispatch must be ${JSON.stringify(expected)} unchanged`);
  }
}

/** Write one emitted unit's execution index entry (wx); an existing entry with other content refuses the emission. */
export async function writeExecutionIndex(tmpRoot: string, { executionIdentity, workOrderRef, workOrderDigest: digest, emitterRoot = TOOLCHAIN_ROOT }: UnitIdentity) {
  const file = executionIndexPath(tmpRoot, executionIdentity);
  const text = `${JSON.stringify({ executionIdentity, workOrderRef, workOrderDigest: digest, emitterRoot })}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  try {
    await writeFile(file, text, { flag: "wx" });
  } catch (err: any) {
    if (err?.code !== "EEXIST") throw err;
    if (await readFile(file, "utf8") !== text) throw new WorkOrderRefusal("execution_index_collision", `execution index ${file} already names a different unit; emit a new execution identity`);
  }
}

const real = (p: string) => realpath(p).catch(() => path.resolve(p));
const versionOf = async (root: string) => JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version ?? "unknown";

/** A sentence naming a code-tree skew (ADR 0232) when `execution`'s index entry was emitted by another toolchain root, else "". Best effort, never throws. */
export async function codeTreeSkewNote({ execution, tmpRoots, script, args = "", env = "", toolchainRoot = TOOLCHAIN_ROOT }: { execution: string; tmpRoots: readonly string[]; script: string; args?: string; env?: string; toolchainRoot?: string }) {
  try {
    for (const tmpRoot of tmpRoots) {
      let emitterRoot = null;
      try { emitterRoot = JSON.parse(await readFile(executionIndexPath(tmpRoot, execution), "utf8")).emitterRoot; } catch { continue; }
      if (typeof emitterRoot !== "string" || await real(emitterRoot) === await real(toolchainRoot)) continue;
      const version = (root: string) => versionOf(root).catch(() => "unknown");
      return `; code-tree skew: emitted by ${emitterRoot} (dev-loops ${await version(emitterRoot)}), pulled by ${toolchainRoot} (dev-loops ${await version(toolchainRoot)}), and the work-order identity code may differ; rerun from the same directory with \`${env}node ${shellQuote(resolveScriptPath(script, emitterRoot))} ${args}\` (refusal rule WORK-ORDER-CODE-TREE-SKEW)`;
    }
  } catch { /* best effort: the plain refusal stands */ }
  return "";
}

// The recovery of a context that no index entry or emitted unit backs (a crash between the emission steps, or a replacement by a later emission), and of an emitted worker context whose stored bytes no longer match its receipt or order (materialization_mismatch).
const REEMIT_RECOVERY = "re-emit the context with its emitter, then dispatch the new pointer";

const defaultTmpRoot = (cwd: string | undefined) => { try { return resolveGateArtifactTmpRoot(cwd!); } catch { return "(unresolved)"; } }; // cast: an unset cwd fails inside the try.

/** The one `{ workOrderRef, workOrderDigest }` the execution index holds for `execution` across `tmpRoots`. */
async function resolveExecutionIndex(execution: string, tmpRoots: readonly string[], cwd: string | undefined) {
  let found = null;
  if (EXECUTION_IDENTITY_RE.test(String(execution))) {
    for (const tmpRoot of tmpRoots) {
      const file = executionIndexPath(tmpRoot, execution);
      const text = await readFile(file, "utf8").catch((err) => {
        if (err?.code === "ENOENT") return null;
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution index ${file} is unreadable (${err?.code ?? err}); re-emit the round`);
      });
      if (text === null) continue;
      let entry = null;
      try { entry = JSON.parse(text); } catch { /* refused below */ }
      if (entry?.executionIdentity !== execution || typeof entry.workOrderRef !== "string" || typeof entry.workOrderDigest !== "string") {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution index ${file} is not a valid entry for ${execution}; re-emit the round`);
      }
      if (found && (found.workOrderRef !== entry.workOrderRef || found.workOrderDigest !== entry.workOrderDigest)) {
        throw new WorkOrderRefusal("local_materialization_integrity_failure", `execution ${execution} has conflicting execution index entries; re-emit the round`);
      }
      found ??= entry;
    }
  }
  if (!found) throw new WorkOrderRefusal("dispatch_reference_mismatch", `execution ${execution} matches no emitted execution index entry under the searched tmp roots ${tmpRoots.join(", ")}; the default tmp root is ${defaultTmpRoot(cwd)}; a caller that passed --tmp-root re-runs with no --tmp-root, and otherwise re-dispatches the SAME unit with its emitted dispatchPrompt`, true, REEMIT_RECOVERY);
  return found;
}

/** The emitted unit that an adapter locates; `workOrder` is its parsed JSON. A null identity or hash matches no execution and no bytes. */
export interface LocatedUnit { workOrder: any; workOrderDigest: string; executionIdentity: string | null; materializationPath: string; materializationHash: string | null; subject: unknown; stale?: string }
/** A superseded ref with no unit of its own; the judge adapter adds the newest plan path. */
export interface StaleUnit { stale: string; newestPlanPath?: string }
export interface RoleAdapter {
  /** `query` is `{ ref, digest, execution, cwd, tmpRoots, pull? }`; each adapter reads the keys it needs. */
  locate(query: any): Promise<LocatedUnit | StaleUnit | null | undefined>;
  validate(workOrder: any): string | null | undefined;
}

/**
 * Role registry. A role adapter is
 *   { locate({ ref, digest, execution, cwd, tmpRoots }) -> Promise<located|null>, validate(workOrder) -> string|null }
 * where `located` is { workOrder, workOrderDigest, executionIdentity,
 * materializationPath, materializationHash, subject, stale?: string } for the
 * canonical emitted unit that holds `ref`, or only { stale } for a superseded ref.
 * The ref's leading `<role>:` selects the adapter; the located work order's header `role` must name the same role.
 */
export const WORK_ORDER_ROLES = new Map<string, RoleAdapter>();
export const registerWorkOrderRole = (role: string, adapter: RoleAdapter) => WORK_ORDER_ROLES.set(role, adapter);

export class WorkOrderRefusal extends Error {
  declare refusal: string;
  declare retryable: boolean;
  declare recovery: string | undefined;
  constructor(refusal: string, message: string, retryable = false, recovery: string | undefined = undefined) { super(message); Object.assign(this, { refusal, retryable, recovery }); }
}

// Every role keys its receipts by ref and execution identity: a ref can repeat across rounds and replacements, so a pull publishes only to its own execution.
function receiptName(ref: string, execution: string) {
  if (!execution) throw new TypeError(`work-order receipt path needs the execution identity of ${ref}`);
  return `${sha256Hex(`${ref}\n${execution}`)}.json`;
}
export const pullReceiptPath = (receiptTmpRoot: string, ref: string, execution: string) => path.join(receiptTmpRoot, "work-order-receipts", receiptName(ref, execution));

/** Template receipt location (ADR 2482): a `templates/` subdirectory, so the fixer grant scan of `work-order-receipts/*.json` never reads it. */
export const templateReceiptPath = (receiptTmpRoot: string, ref: string, execution: string) => path.join(receiptTmpRoot, "work-order-receipts", "templates", receiptName(ref, execution));

/**
 * Verify a compact reference and pull its work order. Without a `ref` (the short pull, ADR 0115)
 * the ref and digest resolve through the execution index. Returns { workOrderText, receipt,
 * receiptPath }; throws WorkOrderRefusal.
 */
export async function pullWorkOrder({ ref, digest, execution, cwd, tmpRoots, receiptTmpRoot, rerunTmpRoot, templateRole }: { ref?: string; digest?: string; execution: string; cwd?: string; tmpRoots: readonly string[]; receiptTmpRoot: string; rerunTmpRoot?: string | null; templateRole?: string }) {
  // The bound template pull names the role of the identity prefix; any other role refuses before the index is read (ADR 2482).
  if (templateRole !== undefined && IDENTITY_ROLES[String(execution)[0]] !== templateRole) {
    const own = IDENTITY_ROLES[String(execution)[0]];
    throw new WorkOrderRefusal("dispatch_identity_mismatch", `--role ${templateRole} does not match the role ${own ?? "(unknown prefix)"} of execution ${execution}`, false,
      own && EXECUTION_IDENTITY_RE.test(String(execution)) ? `dev-loops-run scripts/github/pull-work-order.mjs --role ${own} ${execution}` : "pull with the exact line of the dispatch pointer");
  }
  const fromIndex = ref === undefined;
  if (fromIndex) ({ workOrderRef: ref, workOrderDigest: digest } = await resolveExecutionIndex(execution, tmpRoots, cwd));
  const role = String(ref).split(":", 1)[0];
  if (fromIndex && IDENTITY_ROLES[execution[0]] !== role) throw new WorkOrderRefusal("dispatch_identity_mismatch", `execution ${execution} names role ${IDENTITY_ROLES[execution[0]]}, but its index entry names ref ${ref}`);
  const adapter = WORK_ORDER_ROLES.get(role);
  if (!adapter) throw new WorkOrderRefusal("unknown_role", `work-order role ${JSON.stringify(role)} has no registered adapter`);
  // cast: a caller passes `ref` with its `digest`, and the index path above sets both.
  // cast (`as LocatedUnit`): a stale-only unit holds `stale`, which the first test below refuses before any other field is read.
  const unit = await adapter.locate({ ref, digest, execution, cwd, tmpRoots, pull: true }) as LocatedUnit | null | undefined;
  // Stale first: a retired or superseded round never retargets onto the newest unit.
  if (unit?.stale) throw new WorkOrderRefusal("stale_dispatch", `${unit.stale}; never retarget to the newest round, reconcile and re-dispatch the current lawful unit`);
  if (!unit || unit.workOrderDigest !== digest) throw new WorkOrderRefusal("dispatch_reference_mismatch", `ref/digest ${ref} ${digest} matches no canonical emitted unit; re-dispatch the SAME unit with its canonical compact reference`, true, REEMIT_RECOVERY);
  if (unit.executionIdentity !== execution) throw new WorkOrderRefusal("dispatch_identity_mismatch", `execution ${execution} is not the execution emitted for ${ref}; do not count this worker's result`);
  if (unit.workOrder?.role !== role) {
    const refusal = WORK_ORDER_ROLES.has(unit.workOrder?.role) ? "dispatch_identity_mismatch" : "unknown_role";
    throw new WorkOrderRefusal(refusal, `work order header role ${JSON.stringify(unit.workOrder?.role)} does not match ref role ${JSON.stringify(role)}`);
  }
  if (workOrderDigest(unit.workOrder) !== unit.workOrderDigest) throw new WorkOrderRefusal("semantic_identity_mismatch", `the canonical work order for ${ref} no longer reproduces workOrderDigest ${unit.workOrderDigest}; fail closed and re-emit against current authority${await codeTreeSkewNote({ execution, tmpRoots, env: "DEV_LOOPS_PULL_DELEGATED=1 ", script: "scripts/github/pull-work-order.mjs", args: `${templateRole === undefined ? "" : `--role ${templateRole} `}${execution}${rerunTmpRoot ?` --tmp-root ${shellQuote(rerunTmpRoot)}` : ""}` })}`);
  const invalid = adapter.validate(unit.workOrder);
  if (invalid) throw new WorkOrderRefusal("invalid_work_order", invalid);
  const pin = unit.workOrder.roleTemplate;
  // The integrity check of the context bytes runs for the template pull too, before it prints anything.
  const workOrderText = await readFile(unit.materializationPath, "utf8").catch(() => null);
  if (workOrderText === null || materializationHash(workOrderText) !== unit.materializationHash) throw new WorkOrderRefusal("local_materialization_integrity_failure", `local work order ${unit.materializationPath} is missing or no longer matches materializationHash while workOrderDigest still reproduces; never re-dispatch a different work order`);
  if (templateRole !== undefined) return pullPinnedTemplate({ pin, ref, digest, execution, role, receiptTmpRoot } as Parameters<typeof pullPinnedTemplate>[0]); // cast: the digest test above refuses a missing ref or digest.
  const receiptPath = pullReceiptPath(receiptTmpRoot, ref!, execution); // cast: as at `locate`.
  // A re-pull of the same execution keeps the first receipt, so its mtime stays the first pull.
  // The keep needs an ok receipt, an equal materializationHash and an equal subject: consumers read receipt.subject (the fixer planPath), so a stale subject must be rewritten.
  const kept = await verifyPullReceipt({ receiptTmpRoot, workOrderRef: ref!, workOrderDigest: digest!, executionIdentity: execution, role, requireTemplate: false }); // cast: as at `locate`.
  const templateDigest = pin?.digest;
  if (kept.ok && kept.receipt.materializationHash === unit.materializationHash && JSON.stringify(kept.receipt.subject) === JSON.stringify(unit.subject) && kept.receipt.templateDigest === templateDigest) return { workOrderText, receipt: kept.receipt, receiptPath };
  // A context that pins a template records its digest, so acceptance (verifyPullReceipt) requires the matching template receipt.
  const receipt = { executionIdentity: execution, role, workOrderRef: ref, workOrderDigest: digest, materializationHash: unit.materializationHash, subject: unit.subject, ...(templateDigest === undefined ? {} : { templateDigest }), pulledAt: new Date().toISOString() };
  await writeJson(receiptPath, receipt);
  return { workOrderText, receipt, receiptPath };
}

/**
 * The bound template pull (ADR 2482): print the stored template the verified context pins, after the
 * materializationHash check, and write the template receipt. The pull never rebuilds the template, so a
 * worktree redirect or a renderer skew cannot change what the agent reads. Returns the same shape as the
 * context pull with the template bytes as `workOrderText`.
 */
async function pullPinnedTemplate({ pin, ref, digest, execution, role, receiptTmpRoot }: { pin: RoleTemplatePin | undefined; ref: string; digest: string; execution: string; role: string; receiptTmpRoot: string }) {
  if (!pin) throw new WorkOrderRefusal("role_template_not_pinned", `the context of ${execution} pins no role template`, false, "no template pull is needed: follow the context printed by `dev-loops-run scripts/github/pull-work-order.mjs <executionIdentity>`");
  // The digest leaves `path` out, so only an absolute path of the context's own role is read.
  const text = typeof pin.path === "string" && path.isAbsolute(pin.path) && pin.role === role ? await readFile(pin.path, "utf8").catch(() => null) : null;
  if (text === null || typeof pin.digest !== "string" || materializationHash(text) !== pin.digest) {
    throw new WorkOrderRefusal("local_materialization_integrity_failure", `the stored role template ${JSON.stringify(pin.path)} is missing or no longer matches its pinned digest ${JSON.stringify(pin.digest)}; never rebuild it`, false, `re-emit the context of ${execution} with its emitter, then pull its new execution identity`);
  }
  const receiptPath = templateReceiptPath(receiptTmpRoot, ref, execution);
  const kept = await readFile(receiptPath, "utf8").then(JSON.parse).catch(() => undefined);
  // A re-pull of the same template keeps the first receipt, as the context pull does.
  // The printed text omits the keyed sections the context does not name; the digest and the receipt cover the whole template.
  const workOrderText = filterTemplateSections(text, pin.keys);
  if (kept?.executionIdentity === execution && kept.workOrderDigest === digest && kept.templateDigest === pin.digest) return { workOrderText, receipt: kept, receiptPath };
  const receipt = { executionIdentity: execution, role, workOrderRef: ref, workOrderDigest: digest, templateDigest: pin.digest, pulledAt: new Date().toISOString() };
  await writeJson(receiptPath, receipt);
  return { workOrderText, receipt, receiptPath };
}

export type ReceiptQuery = { receiptTmpRoot: string; workOrderRef: string; workOrderDigest: string; executionIdentity: string; role: string; requireTemplate?: boolean; onUnread?: () => void };
/** The verdict of a receipt check; `receipt` is parsed JSON, and a refusal carries `reason`. */
export type ReceiptCheck = { ok: boolean; receipt?: any; reason?: string; recovery?: string; target?: any; lightweightText?: string; supervised?: any };

/**
 * Receipt-verification seam for every result consumer (gate fan-in first).
 * Returns { ok: true, receipt } or { ok: false, reason } where reason is one of
 * receipt_missing, unit_mismatch, role_mismatch, execution_mismatch, digest_mismatch,
 * template_not_pinned, template_receipt_missing, template_receipt_mismatch. Each refusal carries
 * `recovery`, the command that fixes it ({ ok: false, reason, recovery }). Acceptance needs the pin (ADR 2482, contract
 * step): a context that pinned no template (its receipt carries no `templateDigest`) is refused, and a pinning context needs a
 * template receipt of the same digest. `requireTemplate: false` is the context pull's own keep check, never an acceptance.
 * A query without `executionIdentity` throws a TypeError. `onUnread` runs when a receipt exists but cannot be read or parsed.
 */
export async function verifyPullReceipt({ receiptTmpRoot, workOrderRef, workOrderDigest: digest, executionIdentity, role, requireTemplate = true, onUnread }: ReceiptQuery): Promise<ReceiptCheck> {
  const unlessMissing = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") onUnread?.(); return undefined; };
  const receipt = await readFile(pullReceiptPath(receiptTmpRoot, workOrderRef, executionIdentity), "utf8").then(JSON.parse).catch(unlessMissing);
  const recovery = `pull the context of ${executionIdentity}: dev-loops-run scripts/github/pull-work-order.mjs ${executionIdentity}`;
  if (receipt === undefined) return { ok: false, reason: "receipt_missing", recovery };
  if (receipt?.workOrderRef !== workOrderRef) return { ok: false, reason: "unit_mismatch", recovery };
  // A pull writes the role of the work-order ref, so it clears the mismatch only when that role is the expected one.
  if (receipt.role !== role) return { ok: false, reason: "role_mismatch", recovery: workOrderRef.split(":")[0] === role ? recovery : `${executionIdentity} is not an execution of the expected role: rerun this check with the execution identity that the expected role was dispatched with` };
  if (receipt.executionIdentity !== executionIdentity) return { ok: false, reason: "execution_mismatch", recovery };
  if (receipt.workOrderDigest !== digest) return { ok: false, reason: "digest_mismatch", recovery };
  if (requireTemplate && typeof receipt.templateDigest !== "string") return { ok: false, reason: "template_not_pinned", recovery: `re-emit the context of ${executionIdentity} with its emitter: it pins no role template` };
  if (requireTemplate) {
    const template = await readFile(templateReceiptPath(receiptTmpRoot, workOrderRef, executionIdentity), "utf8").then(JSON.parse).catch(unlessMissing);
    if (template === undefined) return { ok: false, reason: "template_receipt_missing", recovery: `pull the role template of ${executionIdentity}: dev-loops-run scripts/github/pull-work-order.mjs --role ${role} ${executionIdentity}` };
    if (template?.workOrderRef !== workOrderRef || template.role !== role || template.executionIdentity !== executionIdentity || template.workOrderDigest !== digest || template.templateDigest !== receipt.templateDigest) return { ok: false, reason: "template_receipt_mismatch", recovery: `re-emit the context of ${executionIdentity} with its emitter, then pull the role template of its new execution identity` };
  }
  return { ok: true, receipt };
}

/**
 * Acceptance by execution identity (ADR 2482, the coordinator hand-back of ADR 0274): the index entry of `execution` names its
 * ref and digest, and both the context receipt and the template receipt must match. `role` names the registered role of the hand-back.
 * Returns the `verifyPullReceipt` result; an unresolved execution throws a WorkOrderRefusal.
 * For an emitted worker role the receipt's materializationHash must equal the sha256 of the stored context, and that context must
 * hold the order's JSON (this binds the absolute paths that workOrderDigest leaves out). The text around the JSON is not rendered
 * again, so a renderer change after the pull does not refuse the hand-back.
 */
export async function verifyExecutionReceipts({ execution, cwd, tmpRoots, receiptTmpRoot, role }: { execution: string; cwd?: string; tmpRoots: readonly string[]; receiptTmpRoot: string; role: string }): Promise<ReceiptCheck> {
  const { workOrderRef, workOrderDigest: digest } = await resolveExecutionIndex(execution, tmpRoots, cwd);
  const check = await verifyPullReceipt({ receiptTmpRoot, workOrderRef, workOrderDigest: digest, executionIdentity: execution, role });
  if (!check.ok) return check;
  // A verified hand-back also names the target of its work order, so the caller can tie the packet to it. A unit that no longer resolves was superseded by a later emission (A11): its hand-back is refused.
  // cast: a receipt of `role` passed, so a pull found the adapter of `role`; the entry that runs this check registers it.
  // cast (`as LocatedUnit`): the callers pass the coordinator or a worker role, and those adapters locate a full unit or none.
  const unit = await WORK_ORDER_ROLES.get(role)!.locate({ ref: workOrderRef, digest, execution, cwd, tmpRoots }) as LocatedUnit | null | undefined;
  if (!unit) throw new WorkOrderRefusal("dispatch_reference_mismatch", `execution ${execution} names ${workOrderRef}, which a later emission superseded or whose unit is gone; its hand-back is not accepted`, true, REEMIT_RECOVERY);
  if (workOrderDigest(unit.workOrder) !== digest || check.receipt.templateDigest !== unit.workOrder?.roleTemplate?.digest) {
    return { ok: false, reason: "template_receipt_mismatch", recovery: `re-emit the context of ${execution} and pull both receipts for the new pointer` };
  }
  if (EMITTED_WORKER_ROLES.includes(role)) {
    const context = await readFile(unit.materializationPath).catch(() => null);
    if (context === null || check.receipt.materializationHash !== materializationHash(context) || !context.includes(JSON.stringify(unit.workOrder, null, 2))) {
      return { ok: false, reason: "materialization_mismatch", recovery: REEMIT_RECOVERY };
    }
  }
  // The digest check above covers `supervised`, the cap of a supervised coordinator order (ADR 4883).
  const verified = unit.workOrder?.supervised ? { ...check, supervised: unit.workOrder.supervised } : check;
  if (role === "coordinator" && unit.workOrder.entry === "fresh" && unit.workOrder.startup?.lightweight) {
    return { ...verified, target: unit.workOrder.target, lightweightText: unit.workOrder.startup.lightweightText };
  }
  return unit.workOrder?.target ? { ...verified, target: unit.workOrder.target } : verified;
}

/**
 * verifyPullReceipt plus result binding: the result at `resultPath` counts only
 * when its mtime is at or after the later of the context receipt's and the template receipt's mtime (the first pull of the
 * execution; a re-pull keeps the receipt). A missing result, or one
 * older than the pull (a replayed or prior-execution result), is reason
 * result_missing / result_predates_pull; those two failures still carry the verified receipt.
 */
export async function verifyPulledResult({ resultPath, ...receiptQuery }: ReceiptQuery & { resultPath: string }) {
  const check = await verifyPullReceipt(receiptQuery);
  if (!check.ok) return check;
  const writtenMs = await stat(resultPath).then((stats) => stats.mtimeMs, () => null);
  if (writtenMs === null) return { ok: false, reason: "result_missing", receipt: check.receipt };
  // Both mtimes come from the same filesystem clock, so a coarse mtime never refuses a post-pull result.
  // The execution is pulled once both receipts exist, so the result must postdate the later of the two.
  const mtimeOf = (file: string) => stat(file).then((stats) => stats.mtimeMs, () => null);
  const { receiptTmpRoot, workOrderRef, executionIdentity } = receiptQuery;
  const contextMs = await mtimeOf(pullReceiptPath(receiptTmpRoot, workOrderRef, executionIdentity));
  const pulledMs = contextMs === null ? null : Math.max(contextMs, await mtimeOf(templateReceiptPath(receiptTmpRoot, workOrderRef, executionIdentity)) ?? 0);
  return pulledMs !== null && writtenMs >= pulledMs ? check : { ok: false, reason: "result_predates_pull", receipt: check.receipt };
}

// A reviewer angle artifact belongs to `executionIdentity` when it carries that stamp, or it is a `blocked` result (no stamp is required there).
const carriesExecutionStamp = (artifact: unknown, executionIdentity: string): boolean => {
  const result = artifact as { verdict?: unknown; executionIdentity?: unknown } | null | undefined;
  return String(result?.verdict ?? "").trim() === "blocked" || (typeof result?.executionIdentity === "string" && result.executionIdentity === executionIdentity);
};

export type UnitDeliveryQuery = { receiptTmpRoot: string; role: string; workOrderRef: string; workOrderDigest: string; executionIdentity: string };

/**
 * Is this unit delivered: the pull receipt, and one state per result. "missing": no result after the pull, or no valid receipt.
 * "foreign": a review result that this execution did not stamp. A caller that already parsed a result passes it as `artifact`,
 * so the stamp is judged on those bytes; otherwise the file is read, and an unreadable or non-JSON file carries no stamp.
 */
export async function unitDelivery({ results, ...query }: UnitDeliveryQuery & { results: { path: string | undefined; artifact?: unknown }[] }) {
  const receipt = await verifyPullReceipt(query);
  const states = await Promise.all(results.map(async ({ path: resultPath, artifact }) => {
    if (!receipt.ok || resultPath === undefined || !(await verifyPulledResult({ ...query, resultPath })).ok) return "missing";
    if (query.role !== "review") return "delivered";
    const parsed = artifact ?? await readFile(resultPath, "utf8").then(JSON.parse).catch(() => null);
    return carriesExecutionStamp(parsed, query.executionIdentity) ? "delivered" : "foreign";
  }));
  return { receipt, states };
}
