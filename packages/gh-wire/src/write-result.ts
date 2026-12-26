/** Every GitHub write reports exactly one of these results. */
export const WRITE_RESULTS = ["confirmed", "already satisfied", "rejected", "partial", "unknown"] as const;

export type WriteResult = (typeof WRITE_RESULTS)[number];
