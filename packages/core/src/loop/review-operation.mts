/**
 * review-operation
 *
 * The ONE operation-scoped authority for the legal dispatchable-angle pool and
 * the reviewer role it authorizes. write-gate-context.mjs's standalone-review
 * angle union and the `dev-loops gate resolve-role` CLI both consume this
 * module instead of reconstructing membership/eligibility rules of their own.
 * The draft/pre-approval/spike dispatch paths keep calling
 * `resolveGateAngleContract` directly for their pool, which this module wraps
 * (see `resolveOperationAnglePool` below) rather than duplicating.
 *
 * `resolveOperationAnglePool` owns only the legal CANDIDATE catalog for an
 * operation. Diff-/tier-/PR-fact-driven SELECTION from that catalog (which
 * angles actually run this round) and any later spec-of-record pruning stay
 * downstream dispatch/planning concerns (see write-gate-context.mjs's
 * `resolveReviewGateAngles`, which imports this module for its union instead
 * of recomputing it).
 *
 * `resolveOperationReviewerRole` is the authoritative exit-code boundary the
 * `dev-loops gate resolve-role` CLI consumes for standalone/defensive role
 * resolution: `ok` is fail-closed true only when the merged config loaded
 * with no errors AND the requested angle is a legal member of the named
 * operation's pool. `status` is a DIAGNOSTIC field only (never a second
 * reviewer decision surface); see skills/docs/gate-review-comment-contract.md
 * and skills/docs/gate-review-sub-loop-contract.md.
 */
import { resolveReviewerRole, resolveRoleModel } from "../config/role-routing.mts";
import { resolveGateAngleContract, resolveGateAngles } from "./gate-dispatch-policy.mts";
import { GATE_CONFIG_KEY } from "./gate-fanin.mts";
import { GATE_NAMES } from "./gates.mts";

type DevLoopConfig = Parameters<typeof resolveGateAngles>[0];

/** The closed review-operation vocabulary. Standalone `review` is only ever selected by name, never inferred. */
export const REVIEW_OPERATIONS: readonly string[] = Object.freeze([...GATE_NAMES, "spike"]);

// GATE_CONFIG_KEY (gate-fanin.mts) has no `spike` entry — other code relies on
// its absence of review/spike — so this operation-scoped table adds it locally
// instead of widening the shared one.
const OPERATION_GATE_KEY = Object.freeze({ ...GATE_CONFIG_KEY, spike: "spike" });

/**
 * Resolve the legal candidate angle pool for a review operation from the
 * fully merged config:
 *   - draft_gate / pre_approval_gate / spike: the effective `gates.<key>`
 *     pool (`resolveGateAngleContract(config, key).pool` — mandatory/static/
 *     additive rules applied, disabled/excluded angles removed, except the
 *     SECURITY_SENSITIVE_SEAM `threat-model` exception, which stays in the
 *     draft_gate and pre_approval_gate pools only).
 *   - review: the de-duplicated, order-stable union of the static draft and
 *     pre-approval angle sets (`resolveGateAngles`, NOT the additive/tier
 *     pool) — standalone review's existing dedicated semantics; it gains no
 *     diff-tier or additive selection here.
 * An unrecognized operation throws (arg-identity error, not a config-layer
 * concern; callers validate `--gate` before ever reaching config load).
 * @param {import("../config/config.mts").DevLoopConfig} config
 * @param {"draft_gate"|"pre_approval_gate"|"review"|"spike"} operation
 * @returns {string[]}
 */
export function resolveOperationAnglePool(config: DevLoopConfig | undefined, operation: string): string[] {
  if (!REVIEW_OPERATIONS.includes(operation)) {
    throw new Error(`Unknown review operation: ${JSON.stringify(operation)} (expected one of ${REVIEW_OPERATIONS.join(", ")})`);
  }
  if (operation === "review") {
    return [...new Set([
      ...(resolveGateAngles(config, "draft") ?? []),
      ...(resolveGateAngles(config, "preApproval") ?? []),
    ])];
  }
  // REVIEW_OPERATIONS is checked above, and "review" returned.
  return resolveGateAngleContract(config, OPERATION_GATE_KEY[operation as keyof typeof OPERATION_GATE_KEY]).pool ?? [];
}

type ReviewOperation = "draft_gate" | "pre_approval_gate" | "review" | "spike";
type ReviewHarness = "claude" | "pi" | "codex";

interface OperationReviewerRoleResult {
  /** Fail-closed reviewer safety boundary: `configErrors.length === 0 && pool.includes(angle)`. */
  ok: boolean;
  operation: ReviewOperation;
  angle: string;
  harness: ReviewHarness;
  persona: string;
  prompt: string | null;
  /** Authoritative merged model tier (`resolveRoleModel(..., { kind: "angle" })`). */
  model: string | null;
  fallback: boolean;
  /** Diagnostic only; never a reviewer decision branch. */
  status: "config-error" | "non-member" | "fallback" | "prompt-missing" | "resolved";
  warnings: string[];
  configErrors: unknown[];
}

/**
 * Resolve one angle's reviewer role for a review operation, authorized
 * against `resolveOperationAnglePool`. This is the shared authority a CLI
 * (`gate resolve-role`), dispatch/planning, or defensive validation all call —
 * none of them may reimplement membership/union/additive/disabled/spike
 * classification locally.
 * @param {{ config: import("../config/config.mts").DevLoopConfig, errors?: Array<unknown> }} loadResult - the `{ config, errors }` shape `loadDevLoopConfig` returns.
 * @param {{ operation: "draft_gate"|"pre_approval_gate"|"review"|"spike", angle: string, harness: "claude"|"pi"|"codex" }} params
 * @returns {OperationReviewerRoleResult}
 */
export function resolveOperationReviewerRole(loadResult: { config?: DevLoopConfig; errors?: unknown[] } | null | undefined, { operation, angle, harness }: { operation: ReviewOperation; angle: string; harness: ReviewHarness }): OperationReviewerRoleResult {
  const config = loadResult?.config;
  const configErrors = Array.isArray(loadResult?.errors) ? loadResult.errors : [];
  const configErrorPresent = configErrors.length > 0;
  // An unrecognized operation is a closed-vocabulary argument failure, not a
  // config-layer concern; it must throw unconditionally, even when a config
  // error is also on record — never degraded to a misleading config-error
  // result below. Validate before the try so this throw is never swallowed.
  if (!REVIEW_OPERATIONS.includes(operation)) {
    throw new Error(`Unknown review operation: ${JSON.stringify(operation)} (expected one of ${REVIEW_OPERATIONS.join(", ")})`);
  }
  let pool: string[];
  try {
    pool = resolveOperationAnglePool(config, operation);
  } catch (error) {
    // A config that already failed merged schema validation (non-empty
    // `errors` from loadDevLoopConfig) can still reach here with a gate shape
    // resolveGateConfig itself rejects (e.g. an invalid
    // `gates.<gate>.blockCleanOnFindingSeverities`). That is a config-layer
    // failure the caller's own config-error fail-closed status already
    // covers, so degrade to an empty pool instead of an unhandled exception
    // reaching the reviewer boundary. With no config error on record, this is
    // a real schema-invalid gate shape a caller must see: rethrow.
    if (!configErrorPresent) throw error;
    pool = [];
  }
  const member = pool.includes(angle);
  const ok = !configErrorPresent && member;

  const role = resolveReviewerRole(config, angle);
  // "review" has no gate key; the lookup then gives undefined, as before.
  const model = resolveRoleModel(config, { role: angle, harness, kind: "angle", gate: OPERATION_GATE_KEY[operation as keyof typeof OPERATION_GATE_KEY] });

  const warnings = [];
  let status: OperationReviewerRoleResult["status"];
  if (configErrorPresent) {
    status = "config-error";
    warnings.push(
      `${configErrors.length} config-layer error(s); the resolved role may be a shipped default and must not be trusted.`,
    );
  } else if (!member) {
    status = "non-member";
    warnings.push(`angle '${angle}' is not a member of the '${operation}' operation's legal candidate pool.`);
  } else if (role.fallback) {
    status = "fallback";
    warnings.push(
      `angle '${angle}' is authorized for '${operation}' but has no dedicated persona/prompt entry; the default-reviewer persona is returned.`,
    );
  } else if (typeof role.prompt !== "string" || role.prompt.trim() === "") {
    status = "prompt-missing";
    warnings.push(
      `angle '${angle}' resolved persona '${role.persona}' but its focus prompt is null/empty; review with no angle-specific focus instruction.`,
    );
  } else {
    status = "resolved";
  }

  return {
    ok,
    operation,
    angle,
    harness,
    persona: role.persona,
    prompt: role.prompt,
    model,
    fallback: role.fallback,
    status,
    warnings,
    configErrors,
  };
}
