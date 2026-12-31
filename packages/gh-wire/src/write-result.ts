/** Every GitHub write reports exactly one of these results. */
export const WRITE_RESULTS = ["confirmed", "already satisfied", "rejected", "partial", "unknown"] as const;

export type WriteResult = (typeof WRITE_RESULTS)[number];

/** Why GitHub, or a check before the write, refused a write. A command compares this and no text. */
export type RejectReason = "not found" | "already exists" | "blocked by policy" | "conflict" | "invalid" | "not requestable";

export type Rejected = { result: "rejected"; reason: RejectReason; error: Error };
/** `applied` names the parts of an operation with several steps that GitHub confirmed before the lost answer. */
export type Unknown = { result: "unknown"; reason: "unknown"; error: Error; applied?: string[] };

export type WriteOutcome<T> =
  /** `readBack`: the answer of the write was lost, and a second read found the wanted state. */
  | { result: "confirmed"; data: T; readBack?: boolean }
  | { result: "already satisfied"; data: T }
  | Rejected
  /** `applied` landed and `missing` did not. `reason` says why GitHub refused the next part. */
  | { result: "partial"; applied: string[]; missing: string[]; reason: RejectReason; error: Error }
  | Unknown;

// The GraphQL error types that prove a refusal.
const REFUSAL_TYPES: Record<string, RejectReason> = { NOT_FOUND: "not found", FORBIDDEN: "blocked by policy", UNPROCESSABLE: "invalid", INSUFFICIENT_SCOPES: "blocked by policy" };
const STATUS_REASONS: Record<number, RejectReason> = { 401: "blocked by policy", 403: "blocked by policy", 404: "not found", 405: "blocked by policy", 409: "conflict", 451: "blocked by policy" };

const reasonOf = (reason: RejectReason, message: string): RejectReason => (reason === "invalid" && /already[ _]exists/iu.test(message) ? "already exists" : reason);

/** Whether the `data` of a GraphQL answer shows that a mutation field ran. */
export const holdsValue = (data: object | null | undefined) => Object.values(data ?? {}).some((value) => value !== null);

export const rejected = (reason: RejectReason, message: string): Rejected => ({ result: "rejected", reason, error: new Error(message) });

/**
 * Send one Octokit write and name its result. `send` passes `request` on, which turns the retry plugin off.
 * A refusal by GitHub is `rejected`. A server error, a lost connection or a GraphQL error that leaves the
 * write open is `unknown`. A write that was never sent, and `RATE_LIMITED`, throw. `isRead` marks a call
 * that runs no mutation, so the path and data of a GraphQL error do not matter.
 */
export async function sendWrite<T>(send: (request: { retries: 0 }) => Promise<T>, isRead = false): Promise<{ result: "confirmed"; data: T } | Rejected | Unknown> {
  try {
    return { result: "confirmed", data: await send({ retries: 0 }) };
  } catch (error: any) {
    if (error.code === "RATE_LIMITED") throw error;
    const unknown: Unknown = { result: "unknown", reason: "unknown", error };
    if (error.name === "GraphqlResponseError") {
      // A refusal has only listed types, at most on the mutation field itself, and no data. A deeper path
      // means the mutation ran and only its answer failed.
      const refused = error.errors.every((entry: any) => Object.hasOwn(REFUSAL_TYPES, entry.type) && (isRead || !(entry.path?.length > 1))) && (isRead || !holdsValue(error.data));
      return refused ? { result: "rejected", reason: reasonOf(REFUSAL_TYPES[error.errors[0].type]!, error.message), error } : unknown;
    }
    if (typeof error.status !== "number") throw error;
    if (error.status >= 500 || error.status === 408) return unknown;
    // REST names a duplicate in `errors`, which Octokit appends to the message.
    // A merge answers 405 for a protection rule and also when another merge moved the base branch during the call.
    const moved = error.status === 405 && /base branch was modified/iu.test(error.message);
    return { result: "rejected", reason: moved ? "conflict" : reasonOf(STATUS_REASONS[error.status] ?? "invalid", error.message), error };
  }
}

/** A read before a write. A refusal is `rejected` as for the write; every other failure throws. */
export async function sendRead<T>(read: () => Promise<T>): Promise<{ result: "confirmed"; data: T } | Rejected> {
  const outcome = await sendWrite(read, true);
  if (outcome.result === "unknown") throw outcome.error;
  return outcome;
}

/**
 * The data of a write that landed, or an error with `result` and `writeReason`. A partial write also has
 * `applied`, `missing` and `recovery`. `unconfirmed` marks a write that may have landed, and it has
 * `recovery` too, and `applied` when a part landed before. A message with a recovery ends with it.
 */
export function unwrapWrite<T>(outcome: WriteOutcome<T>, label: string, recovery: string): T {
  if (outcome.result === "confirmed" || outcome.result === "already satisfied") return outcome.data;
  const { result, reason } = outcome;
  const applied = outcome.result === "partial" || outcome.result === "unknown" ? outcome.applied : undefined;
  const missing = outcome.result === "partial" ? outcome.missing : undefined;
  const retry = result === "partial" || reason === "unknown";
  const sentence = (text: string, next: string) => `${text}${/[.!?]$/u.test(text) ? "" : "."} ${next}`;
  let { message } = outcome.error;
  if (missing) message = sentence(message, `Not applied: ${missing.join(", ")}`);
  if (retry) message = sentence(message, recovery);
  // Not `reason`: commands print that property for their own refusals.
  throw Object.assign(new Error(`${label}${applied ? ` after edits were applied: ${applied.join(", ")}` : ""}: ${message}`, { cause: outcome.error }), {
    result,
    writeReason: reason,
    ...(applied && { applied }),
    ...(missing && { missing }),
    ...(retry && { recovery }),
    ...(reason === "unknown" && { unconfirmed: true }),
  });
}
