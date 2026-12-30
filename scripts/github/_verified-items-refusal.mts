// The one typed refusal for a `verifiedItems` entry that is not a checklist label of the round's
// gate context (`verifiedItemLabels`). The CLI mains print `refusalPayload` as the stderr JSON.
export function verifiedItemsMismatchError(message: string, recovery: string, details?: Record<string, unknown>) {
  const refusalPayload = { ok: false, refusal: "verified_items_mismatch", error: message, recovery, ...details };
  return Object.assign(new Error(message), { recovery, refusalPayload });
}
