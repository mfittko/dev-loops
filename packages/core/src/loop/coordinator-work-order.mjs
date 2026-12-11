/**
 * Coordinator work order producer (issue 2483, slice 1).
 *
 * Wraps the resolved handoff envelope (buildDevLoopHandoffEnvelope) in a coordinator
 * work order. The digest comes from the shared serializer in work-order-digest.mjs;
 * this module adds no second canonicalization. It accepts no brief, prose, summary
 * file or envelope override: every route, next-action, stop, acceptance, required-read
 * and sanctioned-command fact is the envelope's own.
 */
import path from "node:path";
import { workOrderDigest } from "./work-order-digest.mjs";
import { validateHandoffEnvelope } from "./handoff-envelope.mjs";

const INPUT_KEYS = new Set(["envelope", "allowedFiles", "pinnedReads"]);

// C9: the order names the rule owners (`<doc>#<RULE-ID>`) and carries no rule prose.
// A guard failure stays a failure and is reported, never bypassed.
const WORKTREE_DOC = "skills/docs/worktree-guidance.md";
export const RULE_REFERENCES = {
  operationalRules: [
    `${WORKTREE_DOC}#WORKTREE-SCRIPT-LAUNCHER-CWD`,
    `${WORKTREE_DOC}#WORKTREE-NONINTERACTIVE-FILE-OPS`,
    "skills/docs/copilot-loop-operations.md#OPS-NO-INLINE-INTERPRETER",
    "skills/docs/validation-policy.md#VALIDATE-TARGETED-FIRST",
    "skills/docs/pre-pr-review-contract.md#PRE-PR-BEFORE-FIRST-PUSH",
  ],
  // The order carries no head SHA or ledger path: state comes from loop startup and gate-coordination.
  stateDerivation: ["skills/docs/main-agent-contract.md#COORDINATOR-ROUND-BOUNDARY-HANDBACK"],
  guardFailure: { onFailure: "stop_and_report", rules: [`${WORKTREE_DOC}#WORKTREE-COMMIT-MSG-GUARD`, `${WORKTREE_DOC}#WORKTREE-DEFAULT-BRANCH-GUARD`, `${WORKTREE_DOC}#WORKTREE-WRONG-CHECKOUT-GUARD`] },
};

export class CoordinatorWorkOrderRefusal extends Error {}

/** `changes/<n>-*.md`: n is the unit's issue number; the PR number only for a lightweight (specSource pr_body) unit. */
export function changesFragmentGlob(target, specSource) {
  const n = target?.issue ?? (specSource === "pr_body" ? target?.pr : undefined);
  if (!Number.isInteger(n) || n < 1) throw new CoordinatorWorkOrderRefusal("coordinator target names no issue number (a PR number is accepted only for a lightweight pr_body unit)");
  return `changes/${n}-*.md`;
}

/** The route flags a fresh entry carries as `startup`: `review`, `uiReview` and `lightweight` are `loop startup` flags; `auto` is the operator's autonomy request (`loop startup` has no `--auto`). */
export const FRESH_STARTUP_FLAGS = ["review", "uiReview", "lightweight", "auto"];

/**
 * The context of a fresh coordinator entry (ADR 2482): a target, the route flags of `startup` and no handoff envelope. The
 * coordinator resolves state with `loop startup` itself (the fresh entry of its role template). Throws CoordinatorWorkOrderRefusal
 * for a target that is not one repository with exactly one issue or pull request number, or for route flags that `loop startup`
 * rejects: `review` and `uiReview` need `pr` and exclude each other, `lightweight` needs `issue`.
 */
export function buildFreshCoordinatorWorkOrder({ repo, issue, pr, startup = {} } = {}) {
  const positive = (n) => Number.isInteger(n) && n > 0;
  if (typeof repo !== "string" || !/^[^/\s#]+\/[^/\s#]+$/.test(repo)) throw new CoordinatorWorkOrderRefusal("a fresh coordinator target needs --repo <owner/name>");
  if (positive(issue) === positive(pr)) throw new CoordinatorWorkOrderRefusal("a fresh coordinator target needs exactly one of --issue and --pr, each a positive integer");
  const badFlag = Object.entries(startup).find(([flag, value]) => !FRESH_STARTUP_FLAGS.includes(flag) || value !== true);
  if (badFlag) throw new CoordinatorWorkOrderRefusal(`a fresh coordinator startup flag is one of ${FRESH_STARTUP_FLAGS.join(", ")}, set to true; refused: ${badFlag[0]}`);
  if ((startup.review || startup.uiReview) && (!positive(pr) || (startup.review && startup.uiReview))) throw new CoordinatorWorkOrderRefusal("--review and --ui-review take a pull request target and exclude each other");
  if (startup.lightweight && !positive(issue)) throw new CoordinatorWorkOrderRefusal("--lightweight takes an issue target");
  const workOrder = { role: "coordinator", operation: "coordinate", entry: "fresh", target: { repo, ...(positive(issue) ? { issue } : { pr }) }, ...(Object.keys(startup).length > 0 ? { startup } : {}), ruleReferences: RULE_REFERENCES };
  return { workOrder, workOrderDigest: workOrderDigest(workOrder) };
}

/**
 * Build the coordinator work order and its digest. Throws CoordinatorWorkOrderRefusal
 * for an unknown input, an invalid envelope or an envelope carrying overrides.
 */
export function buildCoordinatorWorkOrder(input) {
  const unknown = Object.keys(input ?? {}).filter((key) => !INPUT_KEYS.has(key));
  if (unknown.length > 0) throw new CoordinatorWorkOrderRefusal(`coordinator work order accepts only envelope and allowedFiles (plus the emitter's pinnedReads); refused: ${unknown.join(", ")}`);
  const { envelope, allowedFiles = [], pinnedReads } = input ?? {};
  const valid = validateHandoffEnvelope(envelope);
  if (!valid.ok) throw new CoordinatorWorkOrderRefusal(`handoff envelope is invalid: ${valid.errors.map((e) => e.field).join(", ")}`);
  if (envelope.overrides !== undefined) throw new CoordinatorWorkOrderRefusal("handoff envelope overrides are not a coordinator source; re-resolve without overrides");
  if (!Array.isArray(allowedFiles) || allowedFiles.some((p) => typeof p !== "string" || /[\u0000-\u001f\u007f\\]/.test(p))) {
    throw new CoordinatorWorkOrderRefusal("allowedFiles must be repository-relative paths without control characters or backslashes");
  }
  const ownGlob = changesFragmentGlob(envelope.target, envelope.specSource);
  const normalized = allowedFiles.map((p) => p.split("/").filter((seg) => seg !== "" && seg !== ".").join("/"));
  if (normalized.some((p, i) => p === "" || p.split("/").includes("..") || allowedFiles[i].startsWith("/"))) {
    throw new CoordinatorWorkOrderRefusal("allowedFiles must be repository-relative paths");
  }
  // Own-fragment guard: closed allowlist. The first segment must be a plain name that is not `changes` in any case; globs, extglobs and whitespace refuse.
  const coversChanges = (p) => p !== ownGlob && !(/^[A-Za-z0-9._-]+$/.test(p.split("/")[0]) && p.split("/")[0].toLowerCase() !== "changes");
  if (normalized.some(coversChanges)) {
    throw new CoordinatorWorkOrderRefusal(`allowedFiles may name only the unit's own ${ownGlob}`);
  }
  // gateState.derivedAt is a collection timestamp, not semantic; every other envelope field is retained.
  const { gateState, ...handoff } = envelope;
  const { derivedAt: _derivedAt, ...semanticGateState } = gateState ?? {};
  // stopRules and requiredReads order is semantic (consumed in order) and stays verbatim.
  // The digest drops absolute strings, so an absolute read has no portable identity: refuse it.
  if (Array.isArray(handoff.requiredReads) && handoff.requiredReads.some((p) => path.isAbsolute(p))) {
    throw new CoordinatorWorkOrderRefusal("requiredReads must be repository-relative paths");
  }
  // The context pins each read (ADR 2482): `pinnedReads` holds one `{ kind, path, sha256, bytes, required }` per envelope path, in order.
  if (pinnedReads !== undefined) {
    const paths = handoff.requiredReads ?? [];
    const pinned = Array.isArray(pinnedReads) && pinnedReads.length === paths.length
      && pinnedReads.every((read, i) => read?.path === paths[i] && typeof read.kind === "string" && /^[0-9a-f]{64}$/.test(read.sha256) && Number.isInteger(read.bytes) && read.required === true);
    if (!pinned) throw new CoordinatorWorkOrderRefusal("pinnedReads must pin each envelope requiredReads path in order, with kind, sha256, bytes and required: true");
    handoff.requiredReads = pinnedReads;
  }
  // gateConfig lists are unordered sets: sort them so equivalent configurations share one digest.
  if (handoff.gateConfig) {
    handoff.gateConfig = { ...handoff.gateConfig };
    for (const key of ["angles", "excludeAngles", "blockCleanOnFindingSeverities"]) {
      if (Array.isArray(handoff.gateConfig[key])) handoff.gateConfig[key] = [...handoff.gateConfig[key]].sort();
    }
  }
  const workOrder = {
    role: "coordinator",
    operation: "coordinate",
    target: envelope.target,
    handoff: { ...handoff, gateState: semanticGateState },
    allowedFiles: [...new Set([...normalized, ownGlob])].sort(),
    ruleReferences: RULE_REFERENCES,
  };
  return { workOrder, workOrderDigest: workOrderDigest(workOrder) };
}
