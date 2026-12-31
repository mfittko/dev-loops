/**
 * The gate table: one row for each gate, and the closed words of a gate verdict. Pure.
 */

export type SettingsKey = "draft" | "preApproval";

export type GateRow = {
  /** The `gates.<key>` section of the gate; null: the gate has none, so a read of its own settings gets the built-in defaults. */
  readonly settingsKey: SettingsKey | null;
  /** The section whose angle catalog and pool order the gate dispatches. */
  readonly catalogKey: SettingsKey;
  /**
   * The section whose verdict policy (blocking severities, fix window, CI, round cap) the gate is judged by.
   * `upsert-checkpoint-verdict` applies no blocking severities and no round cap to a gate with `lifecycle: false`.
   */
  readonly policyKey: SettingsKey;
  /** true: the gate blocks a lifecycle transition. */
  readonly lifecycle: boolean;
};

export const GATES = Object.freeze({
  draft_gate: { settingsKey: "draft", catalogKey: "draft", policyKey: "draft", lifecycle: true },
  pre_approval_gate: { settingsKey: "preApproval", catalogKey: "preApproval", policyKey: "preApproval", lifecycle: true },
  review: { settingsKey: null, catalogKey: "draft", policyKey: "preApproval", lifecycle: false },
} as const satisfies Record<string, GateRow>);

export type GateName = keyof typeof GATES;
export type LifecycleGate = { [G in GateName]: (typeof GATES)[G]["lifecycle"] extends true ? G : never }[GateName];

export const GATE_NAMES: readonly GateName[] = Object.freeze(Object.keys(GATES) as GateName[]); // cast: `Object.keys` is typed as `string[]`.

/** The row of `gate`, or undefined for a value that names no gate. */
export function gateRow(gate: unknown): GateRow | undefined {
  return typeof gate === "string" && Object.hasOwn(GATES, gate) ? GATES[gate as GateName] : undefined; // cast: `hasOwn` does not narrow.
}

export function isLifecycleGate(gate: unknown): gate is LifecycleGate {
  return gateRow(gate)?.lifecycle === true;
}

export const LIFECYCLE_GATES: readonly LifecycleGate[] = Object.freeze(GATE_NAMES.filter(isLifecycleGate));

/** The settings sections of the lifecycle gates, in gate order. */
export const LIFECYCLE_SETTINGS_KEYS: readonly SettingsKey[] = Object.freeze(LIFECYCLE_GATES.map((gate) => GATES[gate].settingsKey));

/** The policy section of `gate`; a value that names no gate is judged as `preApproval`. */
export function gatePolicyKey(gate: unknown): SettingsKey {
  return gateRow(gate)?.policyKey ?? "preApproval";
}

export const GATE_VERDICTS = Object.freeze(["clean", "findings_present", "blocked"] as const);

export const EXECUTION_MODES = Object.freeze(["fanout_fanin", "inline_single_agent"] as const);
