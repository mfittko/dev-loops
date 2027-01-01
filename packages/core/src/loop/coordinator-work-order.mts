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
import { validateHandoffEnvelope } from "./handoff-envelope.mts";
import { sha256Hex } from "./sha256.mts";
import { STARTUP_REFUSED_NEXT_ACTION_CODE } from "./public-dev-loop-routing-contract.mts";

const INPUT_KEYS = new Set(["envelope", "pinnedReads"]);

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

// Merged with the class: a class field would change the emitted JavaScript, and Playwright's Babel rejects `declare` fields.
export interface CoordinatorWorkOrderRefusal {
  recovery: string | undefined;
}

export class CoordinatorWorkOrderRefusal extends Error {
  constructor(message: string, recovery?: string) { super(message); this.recovery = recovery; }
}

/** The route flags a fresh entry carries as `startup`: `review`, `uiReview`, `uxRefine` and `lightweight` are `loop startup` flags; `auto` is the operator's autonomy request (`loop startup` has no `--auto`). */
export const FRESH_STARTUP_FLAGS = ["review", "uiReview", "uxRefine", "lightweight", "auto"];
/** The start identities that are a value, not a flag: `spike` and `planFile` are the `--spike` and `--plan-file` paths; `lightweightText` is the emitter-only text of an issue-less `--lightweight` start (`loop startup` takes none). */
export const FRESH_STARTUP_VALUES = ["spike", "planFile", "lightweightText"];

const FRESH_FORMS = "exactly one of --issue <n> [--lightweight | --ux-refine], --pr <n> [--review | --ui-review], --spike <path>, --plan-file <path>, or --lightweight --lightweight-text <text> (an issue-less start)";

/** The route fields of `startup`. The function refuses a wrong value at run time. */
interface FreshStartup {
  review?: boolean;
  uiReview?: boolean;
  uxRefine?: boolean;
  lightweight?: boolean;
  auto?: boolean;
  spike?: string;
  planFile?: string;
  lightweightText?: string;
}

/**
 * The context of a fresh coordinator entry (ADR 2482): a target, the route flags of `startup` and no handoff envelope. The
 * coordinator resolves state with `loop startup` itself (the fresh entry of its role template). The start identity is one of
 * `issue`, `pr`, `startup.spike`, `startup.planFile` or the issue-less `startup.lightweight` with its `startup.lightweightText`
 * (the target then names the repository only). Throws CoordinatorWorkOrderRefusal, with a recovery, for a start that `loop startup`
 * rejects: two identities, `review` and `uiReview` without `pr` or together, `uxRefine` without `issue` or with `lightweight`, `lightweight` with anything but `issue` or the
 * issue-less start, and for a missing or blank text of an issue-less start or a text anywhere else.
 */
export function buildFreshCoordinatorWorkOrder({ repo, issue, pr, startup = {} }: { repo?: string; issue?: number; pr?: number; startup?: FreshStartup } = {}) {
  const positive = (n: number) => Number.isInteger(n) && n > 0;
  const refuse = (message: string) => new CoordinatorWorkOrderRefusal(message, `re-run the emitter with ${FRESH_FORMS}`);
  if (typeof repo !== "string" || !/^[^/\s#]+\/[^/\s#]+$/.test(repo)) throw refuse("a fresh coordinator target needs --repo <owner/name>");
  if ((issue !== undefined && !positive(issue)) || (pr !== undefined && !positive(pr))) throw refuse("--issue and --pr take a positive integer");
  const badField = Object.entries(startup).find(([key, value]) => FRESH_STARTUP_VALUES.includes(key) ? typeof value !== "string" || value.trim() === "" : !FRESH_STARTUP_FLAGS.includes(key) || value !== true);
  if (badField) throw refuse(`a fresh coordinator startup field is one of ${FRESH_STARTUP_FLAGS.join(", ")} (set to true) or ${FRESH_STARTUP_VALUES.join(", ")} (a non-empty string); refused: ${badField[0]}`);
  const identities = [issue, pr, startup.spike, startup.planFile].filter((value) => value !== undefined).length;
  if (identities > 1) throw refuse("--issue, --pr, --spike and --plan-file are mutually exclusive; provide exactly one");
  if ((startup.review || startup.uiReview) && (pr === undefined || (startup.review && startup.uiReview))) throw refuse("--review and --ui-review take a pull request target and exclude each other");
  if (startup.uxRefine && (issue === undefined || startup.lightweight || startup.review || startup.uiReview)) throw refuse("--ux-refine takes --issue <n> and no other selector (not --lightweight, --review, --ui-review, --pr, --spike or --plan-file)");
  if (startup.lightweight && startup.planFile !== undefined) throw refuse("--lightweight and --plan-file are opposites; provide only one");
  if (startup.lightweight && identities > 0 && issue === undefined) throw refuse("--lightweight is a modifier for --issue, or stands alone with --lightweight-text for an issue-less start");
  const issueless = identities === 0;
  if (issueless && !startup.lightweight) throw refuse("a fresh coordinator target needs a start identity");
  if (issueless && startup.lightweightText === undefined) throw refuse("an issue-less --lightweight start needs --lightweight-text <text>: loop startup takes no text, so the context carries the task");
  if (!issueless && startup.lightweightText !== undefined) throw refuse("--lightweight-text applies only to an issue-less --lightweight start");
  // The key names the unit of an issue-less start, and `loop startup --lightweight-key` names its lane with it.
  // The refusals above require a text for an issue-less start.
  const typed = issueless ? { ...startup, lightweightKey: `light-${sha256Hex(startup.lightweightText!.trim()).slice("sha256:".length, "sha256:".length + 16)}` } : startup;
  const workOrder = { role: "coordinator", operation: "coordinate", entry: "fresh", target: { repo, ...(issue !== undefined ? { issue } : pr !== undefined ? { pr } : {}) }, ...(Object.keys(typed).length > 0 ? { startup: typed } : {}), ruleReferences: RULE_REFERENCES };
  return { workOrder, workOrderDigest: workOrderDigest(workOrder) };
}

// A startup stop names the step that clears it in `nextAction`; a new startup alone stops at the same cause.
const refusedCodeRecovery = (envelope: any): string =>
  envelope.nextActionCode === STARTUP_REFUSED_NEXT_ACTION_CODE && typeof envelope.nextAction === "string" && envelope.nextAction !== ""
    ? envelope.nextAction
    : "run `loop startup` again, then build a new envelope from its output";

/**
 * Build the coordinator work order and its digest. Throws CoordinatorWorkOrderRefusal
 * for an unknown input, an invalid envelope or an envelope carrying overrides.
 */
export function buildCoordinatorWorkOrder(input: { envelope?: any; pinnedReads?: any } | null | undefined) {
  const unknown = Object.keys(input ?? {}).filter((key) => !INPUT_KEYS.has(key));
  if (unknown.length > 0) throw new CoordinatorWorkOrderRefusal(`coordinator work order accepts only envelope (plus the emitter's pinnedReads); refused: ${unknown.join(", ")}`);
  const { envelope, pinnedReads } = input ?? {};
  const valid = validateHandoffEnvelope(envelope);
  if (!valid.ok) {
    throw new CoordinatorWorkOrderRefusal(`handoff envelope is invalid: ${valid.errors.map((e) => e.field).join(", ")}`,
      valid.errors.some((e) => e.field === "nextActionCode") ? refusedCodeRecovery(envelope) : undefined);
  }
  if (envelope.overrides !== undefined) throw new CoordinatorWorkOrderRefusal("handoff envelope overrides are not a coordinator source; re-resolve without overrides");
  // A unit needs an issue number; the PR number serves a lightweight (specSource pr_body) unit or a stateless route
  // (review, ui_review, ux_refine, wait_watch: no unitBoundaries and no routeKind), which is ownership-exempt.
  const stateless = envelope.unitBoundaries === undefined && envelope.routeKind === undefined;
  const n = envelope.target?.issue ?? (envelope.specSource === "pr_body" || stateless ? envelope.target?.pr : undefined);
  if (!Number.isInteger(n) || n < 1) {
    throw new CoordinatorWorkOrderRefusal("coordinator target names no issue number (a PR number is accepted only for a lightweight pr_body unit or a stateless route)", "link a closing issue or a lone `Refs #N [slice: <id>]` line to the PR, or make the PR body a valid lightweight spec, then run `loop startup` again");
  }
  // gateState.derivedAt is a collection timestamp, not semantic; every other envelope field is retained.
  const { gateState, ...handoff } = envelope;
  const { derivedAt: _derivedAt, ...semanticGateState } = gateState ?? {};
  // stopRules and requiredReads order is semantic (consumed in order) and stays verbatim.
  // The digest drops absolute strings, so an absolute read has no portable identity: refuse it.
  if (Array.isArray(handoff.requiredReads) && handoff.requiredReads.some((p: string) => path.isAbsolute(p))) {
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
    ruleReferences: RULE_REFERENCES,
  };
  return { workOrder, workOrderDigest: workOrderDigest(workOrder) };
}
