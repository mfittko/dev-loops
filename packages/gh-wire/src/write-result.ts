/** Every GitHub write reports exactly one of these results. */
export const WRITE_RESULTS = ["confirmed", "already satisfied", "rejected", "partial", "unknown"] as const;

export type WriteResult = (typeof WRITE_RESULTS)[number];

export type WriteOutcome<T> = { result: "confirmed"; data: T } | { result: "rejected" | "unknown"; error: Error };

// The GraphQL error types that prove a refusal.
const REFUSAL_TYPES = new Set(["NOT_FOUND", "FORBIDDEN", "UNPROCESSABLE", "INSUFFICIENT_SCOPES"]);

/** Whether the `data` of a GraphQL answer shows that a mutation field ran. */
export const holdsValue = (data: object | null | undefined) => Object.values(data ?? {}).some((value) => value !== null);

/**
 * Send one Octokit write and name its result. `send` passes `request` on, which turns the retry plugin off.
 * A refusal by GitHub is `rejected`. A server error, a lost connection or a GraphQL error that leaves the
 * write open is `unknown`. A write that was never sent, and `RATE_LIMITED`, throw.
 */
export async function sendWrite<T>(send: (request: { retries: 0 }) => Promise<T>): Promise<WriteOutcome<T>> {
  try {
    return { result: "confirmed", data: await send({ retries: 0 }) };
  } catch (error: any) {
    if (error.code === "RATE_LIMITED") throw error;
    if (error.name === "GraphqlResponseError") {
      // A refusal has only listed types, at most on the mutation field itself, and no data. A deeper path
      // means the mutation ran and only its answer failed.
      const refused = error.errors.every((entry: any) => REFUSAL_TYPES.has(entry.type) && !(entry.path?.length > 1)) && !holdsValue(error.data);
      return { result: refused ? "rejected" : "unknown", error };
    }
    if (typeof error.status !== "number") throw error;
    return { result: error.status < 500 && error.status !== 408 ? "rejected" : "unknown", error };
  }
}
